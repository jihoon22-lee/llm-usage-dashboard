"""The filter option lists span the whole history, so the rolling hour reads them from the rollup."""

from contextlib import contextmanager
from pathlib import Path
import random
import tempfile
import unittest

from llm_usage.store import Store, stamp

NOW = stamp('2026-10-03T03:30:00Z')
KINDS = ('route', 'provider', 'model', 'project', 'account')


class ScopeOptionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'usage.db'
        self.store = Store(self.path)
        self.direct = Store(self.path, rollup=False)
        self.n = 0

    def add(self, ts, route='codex', provider='OpenAI', model='m1', requests=1, **kw):
        self.n += 1
        with self.store.connect() as c:
            self.store.event(c, f'e{self.n}', ts, provider, route, model, {'output': 5}, requests=requests, **kw)

    def options(self, store, **kw):
        return store.usage(period='1h', now=NOW, **kw)['scope_options']

    def assertSame(self, **kw):
        a, b = self.options(self.store, **kw), self.options(self.direct, **kw)
        self.assertEqual(a, b)
        return a

    def test_empty_database(self):
        self.assertSame()

    def test_empty_last_hour(self):
        for i in range(30):
            self.add(NOW - 86400 - i * 60, model=f'm{i % 4}', project=f'p{i % 3}')
        got = self.assertSame()
        self.assertTrue(got['model'])

    def test_inside_and_outside_last_hour(self):
        for i in range(60):
            self.add(
                NOW - i * 120, model=f'm{i % 5}', project=(None, '', 'p1', 'p2')[i % 4], route=('codex', 'devin')[i % 2]
            )
        for i in range(60):
            self.add(NOW - 3 * 86400 - i * 777, model=f'old{i % 7}', project=f'old{i % 3}', provider='Anthropic')
        got = self.assertSame()
        self.assertIn('old3', got['model'])
        self.assertIn('미분류', got['project'])

    def test_ties_on_count_break_by_value(self):
        for name in ('zeta', 'alpha', 'mid', 'beta'):
            self.add(NOW - 10, model=name, requests=3)
            self.add(NOW - 7200, model=name, requests=2)
        got = self.assertSame()
        self.assertEqual(got['model'], ['alpha', 'beta', 'mid', 'zeta'])

    def test_more_than_fifty_values_are_cut_alike(self):
        rng = random.Random(3)
        for i in range(80):
            for _ in range(rng.choice([1, 2, 2, 3])):
                self.add(NOW - rng.uniform(0, 5 * 86400), model=f'model-{i:02d}', project=f'proj-{i:02d}')
            self.add(
                NOW - rng.uniform(0, 5 * 86400),
                route='claude-code',
                provider='Anthropic',
                model='c1',
                account=f'claude-code:{i:012d}',
            )
        got = self.assertSame()
        self.assertEqual(len(got['model']), 50)
        self.assertEqual(len(got['project']), 50)
        # The cut is 50 account-or-route labels; the route label 'codex' is then dropped.
        self.assertEqual(len(got['account']), 49)

    def test_null_and_empty_values(self):
        self.add(NOW - 5, project=None)
        self.add(NOW - 5, project='')
        self.add(NOW - 5, project='p1', route='claude-code', provider='Anthropic', account=None)
        self.add(NOW - 5, project='p1', route='claude-code', provider='Anthropic', account='claude-code:aaaaaaaaaaaa')
        self.add(NOW - 5, project='p1', route='claude-code', provider='Anthropic', account='claude-code:bbbbbbbbbbbb')
        got = self.assertSame()
        self.assertIn('미분류', got['project'])
        self.assertIn('claude-code', got['account'])

    def test_updates_and_deletes_keep_the_rollup_equal(self):
        for i in range(10):
            self.add(NOW - i * 500, model=f'm{i % 3}', project='p1')
        with self.store.connect() as c:
            c.execute("UPDATE events SET model='moved' WHERE id IN ('e1','e2')")
            c.execute("DELETE FROM events WHERE id IN ('e3','e4','e5')")
        self.assertSame()

    def test_recent_hour_does_not_scan_events_for_options(self):
        for i in range(40):
            self.add(NOW - i * 600, model=f'm{i % 4}')
        seen = []
        real = Store.connect

        @contextmanager
        def traced(store, *a, **k):
            with real(store, *a, **k) as conn:
                conn.set_trace_callback(seen.append)
                yield conn

        Store.connect = traced
        try:
            self.options(self.store)
        finally:
            Store.connect = real
        option_sql = [s for s in seen if ' AS v,' in s]
        self.assertEqual(len(option_sql), len(KINDS))
        self.assertTrue(all('FROM usage_hourly' in s and 'FROM events' not in s for s in option_sql), option_sql)
        with self.store.connect() as c:
            plan = ' '.join(str(r[3]) for r in c.execute('EXPLAIN QUERY PLAN ' + option_sql[0]))
        self.assertNotIn('events', plan)


if __name__ == '__main__':
    unittest.main()
