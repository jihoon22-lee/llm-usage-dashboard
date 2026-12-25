"""The hourly rollup must answer exactly what the events table answers."""

from pathlib import Path
import random
import shutil
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import reconciliation
from llm_usage.aliases import project_filter
from llm_usage.db.schema import time_segments, window_sums
from llm_usage.store import TOKENS, METRICS, Store, stamp

NOW = stamp('2026-10-03T03:30:00Z')
PRICING = {
    'm1': dict(input=1, cached=0.1, output=10, cache_write=1),
    'm2': [dict(since='2026-09-20', input=2, output=4), dict(since='2026-09-28', input=3, output=6)],
}


def fresh_rollup(c):
    return sorted(
        (
            tuple(r)
            for r in c.execute(
                'SELECT CAST(ts/3600 AS INTEGER)*3600,provider,route,model,project,agent_kind,'
                + ','.join(f'SUM({k})' for k in METRICS)
                + ',SUM(requests),account,effort FROM events GROUP BY 1,2,3,4,5,6,account,effort'
            )
        ),
        key=repr,
    )


class RollupTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._seed_tmp = tempfile.TemporaryDirectory()
        cls._seed_path = Path(cls._seed_tmp.name) / 'seed.db'
        store = Store(cls._seed_path)
        rng = random.Random(7)
        with store.connect() as c:
            for i in range(1500):
                ts = NOW - rng.uniform(0, 40 * 86400)
                route = rng.choice(['codex', 'claude-code', 'devin', 'antigravity'])
                store.event(
                    c,
                    f'e{i}',
                    ts,
                    rng.choice(['OpenAI', 'Anthropic']),
                    route,
                    rng.choice(['m1', 'm2', 'm3']),
                    {k: rng.randint(0, 5000) for k in TOKENS},
                    session=rng.choice([None, 's1', 's2', 's3']),
                    project=rng.choice([None, 'p1', 'p2']),
                    agent_kind=rng.choice([None, 'main', 'sub']),
                    account=rng.choice([None, 'claude-code', 'claude-code:0123456789ab'])
                    if route == 'claude-code'
                    else None,
                )
            # Streaming maxima (update), attribution backfill (update), removals (delete).
            for i in range(0, 1500, 7):
                store.event(c, f'e{i}', 0, 'OpenAI', 'codex', 'm1', {k: 9000 for k in TOKENS})
            c.execute("UPDATE events SET project='p9',session='s9' WHERE project IS NULL AND id LIKE 'e1%'")
            c.execute("DELETE FROM events WHERE id LIKE 'e2%'")
            # Account attribution moves events between accounts (update).
            c.execute(
                "UPDATE events SET account='claude-code:unknown' WHERE route='claude-code' AND account IS NULL AND id LIKE 'e4%'"
            )
            c.execute(
                "UPDATE events SET account=NULL WHERE route='claude-code' AND account='claude-code' AND id LIKE 'e5%'"
            )
            # Antigravity merges replace whole rows.
            c.execute(
                "INSERT OR REPLACE INTO events (id,ts,provider,route,model,uncached_input,cached_input,output,cache_creation,reasoning) "
                "SELECT id,ts+7200,provider,'antigravity',model,1,2,3,4,0 FROM events WHERE id LIKE 'e3%'"
            )
        with store.connect() as c:
            c.execute('PRAGMA wal_checkpoint(TRUNCATE)')

    @classmethod
    def tearDownClass(cls):
        cls._seed_tmp.cleanup()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'usage.db'
        shutil.copy2(self._seed_path, self.path)
        self.store = Store(self.path)

    def test_triggers_keep_the_rollup_equal_to_a_fresh_aggregation(self):
        with self.store.connect() as c:
            stored = sorted((tuple(r) for r in c.execute('SELECT * FROM usage_hourly')), key=repr)
            self.assertEqual(stored, fresh_rollup(c))
        # A store reopened later neither rebuilds nor double counts.
        again = Store(self.path)
        with again.connect() as c:
            self.assertEqual(sorted((tuple(r) for r in c.execute('SELECT * FROM usage_hourly')), key=repr), stored)

    def test_drift_from_untriggered_writes_is_detected_and_rebuilt(self):
        self.assertTrue(self.store.rollup_matches())
        with self.store.connect() as c:
            c.execute('PRAGMA recursive_triggers=OFF')  # what an older process did
            c.execute(
                "INSERT OR REPLACE INTO events (id,ts,provider,route,model,uncached_input,cached_input,output,cache_creation,reasoning) "
                "SELECT id,ts,provider,route,model,1,1,1,1,0 FROM events WHERE id='e5'"
            )
        self.assertFalse(self.store.rollup_matches())
        self.store.rebuild_rollup()
        self.assertTrue(self.store.rollup_matches())

    def test_window_sums_keep_both_half_open_edges_and_account_filters(self):
        hour = NOW - NOW % 3600
        lo, hi = hour - 30.25, hour + 3600 + 11.75
        self.assertEqual(
            time_segments(lo, hi),
            [
                ('usage_hourly', hour, hour + 3600),
                ('events', lo, hour),
                ('events', hour + 3600, hi),
            ],
        )
        with self.store.connect() as c:
            for i, ts in enumerate((lo - 0.01, lo, hour, hour + 3600, hi - 0.01, hi)):
                self.store.event(c, f'edge{i}', ts, 'OpenAI', 'codex', 'edge', dict(output=10, reasoning=2))
            for start, end in ((lo, hi), (hour, hi), (lo, hour + 3600), (hour, hour + 3600), (lo, lo + 1)):
                for where, args in [('route=?', ('codex',)), ('account=?', ('claude-code',)), ('model=?', ('edge',))]:
                    self.assertEqual(
                        window_sums(c, start, end, where, args), window_sums(c, start, end, where, args, 'events')
                    )
            raw = reconciliation._raw(c, dict(route='codex', model='edge'), lo, hi)
            self.assertEqual((raw['output'], raw['reasoning']), (40, 8))

    def test_origin_priority_and_scope_are_identical_for_large_and_small_queries(self):
        with self.store.connect() as c:
            for i, sources in enumerate(
                (
                    [],
                    ['local'],
                    ['aside'],
                    ['aside', 'telemetry'],
                    ['aside', 'telemetry', 'claude-cloud:a', 'claude-cloud:b'],
                )
            ):
                key = f'origin{i}'
                self.store.event(
                    c,
                    key,
                    NOW - 1,
                    'Anthropic',
                    'claude-code',
                    'special',
                    dict(output=i + 1),
                    project='old' if i < 3 else 'new',
                    account='claude-code:second',
                )
                for source in sources:
                    reconciliation.link(c, 'session', key, source)
            aliases = {'old': 'new'}
            for scope in (
                None,
                'project:new',
                'project:old',
                'project:미분류',
                'provider:Anthropic',
                'route:codex',
                'model:special',
                'account:claude-code:second',
            ):
                small = reconciliation._query_origin_tokens(c, NOW - 3600, NOW, scope, aliases)
                recorded = dict(requests=100, total_tokens=sum(small.values()))
                with patch.object(reconciliation, 'ORIGIN_JOIN_THRESHOLD', 1):
                    large = reconciliation._query_origin_tokens(c, NOW - 3600, NOW, scope, aliases, recorded)
                self.assertEqual(small, large, scope)
                if scope == 'model:special':
                    self.assertEqual(large, dict(local=3, aside=3, telemetry=4, cloud=5))

    def test_named_project_uses_the_index_and_unclassified_keeps_nulls(self):
        with self.store.connect() as c:
            clause, args = project_filter('p2', {'p1': 'p2'})
            plan = c.execute(
                f'EXPLAIN QUERY PLAN SELECT session FROM events WHERE {clause} AND ts>=?', (*args, NOW - 100)
            ).fetchall()
            self.assertIn('events_project_ts', ' '.join(row[3] for row in plan))
            clause, args = project_filter('미분류', {'p1': '미분류'})
            actual = c.execute('SELECT COUNT(*) FROM events WHERE ' + clause, args).fetchone()[0]
            expected = c.execute("SELECT COUNT(*) FROM events WHERE project IS NULL OR project='p1'").fetchone()[0]
            self.assertGreater(actual, 0)
            self.assertEqual(actual, expected)
            self.assertEqual(project_filter('p1', {'p1': 'p2'}), ('1=0', ()))

    def test_usage_answers_match_the_events_table(self):
        direct = Store(self.path, rollup=False)
        cases = [
            dict(period=p, granularity=g, group=grp, cumulative=cum, compare=cmp, scope=sc)
            for p, g in (('7d', 'day'), ('30d', 'hour'), ('all', 'week'), ('all', 'month'), ('today', 'hour'))
            for grp, cum, cmp, sc in (
                ('provider', False, None, None),
                ('model', True, 'previous', None),
                ('project', False, 'week', 'route:codex'),
                ('agent', False, 'month', 'project:p1'),
                ('route', True, None, 'model:m2'),
            )
        ]
        cases.append(dict(period='custom', start='2026-09-01', end='2026-09-30', granularity='day', group='route'))
        for case in cases:
            for sections in ('core', 'insights'):
                a = self.store.usage(now=NOW, pricing=PRICING, subscriptions={'codex': 20}, sections=sections, **case)
                b = direct.usage(now=NOW, pricing=PRICING, subscriptions={'codex': 20}, sections=sections, **case)
                for data in (a, b):
                    for source in data['sources']:
                        source.pop('checked', None)
                self.assertEqual(a, b, (case, sections))
        with self.store.connect() as c:
            self.assertEqual(self.store.project_month(c, NOW, PRICING), direct.project_month(c, NOW, PRICING))
            self.assertEqual(
                self.store.project_detail('p1', NOW, PRICING),
                direct.project_detail('p1', NOW, PRICING),
            )
            self.assertEqual(
                self.store.usage(period='7d', now=NOW, pricing=PRICING, sections='calendar')['calendar'],
                direct.usage(period='7d', now=NOW, pricing=PRICING, sections='all')['calendar'],
            )
            self.assertEqual(
                c.execute('SELECT COALESCE(SUM(row_count), 0) FROM session_daily').fetchone()[0],
                c.execute('SELECT COUNT(*) FROM events').fetchone()[0],
            )
            self.assertEqual(
                self.store.session_detail('s1', PRICING),
                direct.session_detail('s1', PRICING),
            )


if __name__ == '__main__':
    unittest.main()


class ConcurrentMigrationTests(unittest.TestCase):
    def test_a_column_added_by_the_other_process_is_harmless(self):
        """The web and the collector open the store together after a deploy."""
        import sqlite3
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'usage.db'
            from contextlib import closing

            with closing(sqlite3.connect(path)) as c, c:
                c.execute(
                    'CREATE TABLE events (id TEXT PRIMARY KEY, ts REAL NOT NULL, provider TEXT NOT NULL, route TEXT NOT NULL, model TEXT NOT NULL, '
                    'uncached_input INTEGER NOT NULL, cached_input INTEGER NOT NULL, output INTEGER NOT NULL, cache_creation INTEGER NOT NULL, '
                    'reasoning INTEGER NOT NULL, session TEXT, project TEXT, agent_kind TEXT)'
                )

            class Racing(sqlite3.Connection):
                def execute(self, sql, *args):
                    # The other process wins the race between the column check and ALTER.
                    if sql.startswith('ALTER TABLE events ADD COLUMN account'):
                        super().execute(sql, *args)
                        raise sqlite3.OperationalError('duplicate column name: account')
                    return super().execute(sql, *args)

            real = sqlite3.connect
            with patch.object(sqlite3, 'connect', lambda *a, **k: real(*a, factory=Racing, **k)):
                store = Store(path)
            with store.connect() as c:
                self.assertIn('account', {r['name'] for r in c.execute('PRAGMA table_info(events)')})
            Store(path)  # reopening is a no-op
