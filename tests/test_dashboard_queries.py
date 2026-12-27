"""Availability, scoped details, and subscription value use different kinds of evidence."""

from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import overview, record_health, session_search, utilization
from llm_usage.store import Store

PRICES = {'known': dict(input=2, output=4, cached=1)}
NOW = datetime.fromisoformat('2026-12-12T12:00:00+09:00')
DAY = 86400


class UsageDetailTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name) / 'fixture.db')
        self.now = NOW.timestamp()

    def event(self, c, key, seconds, **options):
        self.store.event(
            c,
            key,
            self.now + seconds,
            'OpenAI',
            options.pop('route', 'codex'),
            options.pop('model', 'known'),
            options.pop('values', dict(output=5)),
            **options,
        )

    def test_availability_is_independent_of_quotas_and_empty_scans(self):
        with self.store.connect() as c:
            self.store.source(c, 'codex', 'ok', checked=self.now)
        self.assertEqual(overview.build(self.store, now=self.now)['records']['status'], 'new')
        with self.store.connect() as c:
            self.store.save_state(c, 'record_inputs', {'files': 'codex', 'other': 'claude-code'})
            self.store.save_state(c, 'last_local', self.now)
            self.store.source(c, 'files', 'ok', checked=self.now - 60)
            self.store.source(c, 'files', 'error', checked=self.now - 10)
            self.store.source(c, 'other', 'ok', checked=self.now - 55)
        data = self.store.usage(now=self.now, sections='core')
        self.assertEqual(record_health.status(data['sources'], self.now)['status'], 'partial')
        scoped = record_health.status(data['sources'], self.now, 'route:codex')
        self.assertEqual((scoped['status'], scoped['last_success']), ('error', self.now - 60))
        self.assertEqual(record_health.status(data['sources'], self.now, 'account:claude-code:test')['status'], 'ok')
        with self.store.connect() as c:
            self.store.save_state(c, 'collector', dict(status='collecting', checked=self.now))
        self.assertEqual(overview.build(self.store, now=self.now)['records']['status'], 'collecting')

    def test_refreshes_health_but_only_recalculates_when_data_moves(self):
        with self.store.connect() as c:
            self.store.save_state(c, 'last_local', self.now - 60)
            self.event(c, 'one', -1, session='a', project='first')
        with patch.object(self.store, '_usage_body', wraps=self.store._usage_body) as build:
            self.assertEqual(self.store.usage(now=self.now)['projects'][0]['project'], 'first')
            with self.store.connect() as c:
                self.store.save_state(c, 'last_local', self.now)
                self.store.source(c, 'local', 'ok', checked=self.now)
            current = self.store.usage(now=self.now)
            self.assertEqual(current['collected_at'], self.now)
            self.assertEqual(current['insights']['quality']['last_successes'][0]['last_success'], self.now)
            self.assertEqual(build.call_count, 1)
            with self.store.connect() as c:
                c.execute("UPDATE events SET project='after' WHERE id='one'")
            self.assertEqual(self.store.usage(now=self.now)['projects'][0]['project'], 'after')
            self.assertEqual(build.call_count, 2)
            with self.store.connect() as c:
                c.execute("DELETE FROM events")
                c.rollback()
            self.assertEqual(self.store.usage(now=self.now)['totals']['requests'], 1)
            self.assertEqual(build.call_count, 2)

    def test_efficiency_uses_direct_records_and_does_not_scan_sessions(self):
        with self.store.connect() as c:
            self.event(c, 'earlier', -DAY * 3)
            self.event(c, 'prev', -DAY - 10, values=dict(uncached_input=10), project='old', agent_kind='main')
            self.event(
                c,
                'today',
                -10,
                values=dict(uncached_input=5, cached_input=10, cache_creation=5, output=6, reasoning=3),
                project='new',
                agent_kind='sub',
            )
        with patch('llm_usage.store_ops.sessions_and_projects', side_effect=AssertionError):
            data = self.store.usage(period='today', sections='efficiency', now=self.now, project_aliases={'old': 'new'})
        self.assertNotIn('sessions', data)
        comparison = data['insights']['comparison']
        self.assertEqual(comparison['projects'], [dict(label='new', current=26, previous=10, delta=16)])
        self.assertEqual(sum(r['delta'] for r in comparison['agents']), 16)
        self.assertEqual((comparison['cache_rate'], comparison['previous_cache_rate']), (50, 0))

    def test_project_totals_cache_rates_and_midnight_price_change(self):
        pricing = {
            'known': [
                dict(input=1, output=2, cache_write_1h=4),
                dict(since='2026-12-12', input=3, output=5, cache_write_1h=6),
            ]
        }
        with self.store.connect() as c:
            for offset in (-43201, -43200):
                self.event(
                    c,
                    str(offset),
                    offset,
                    project='one',
                    session='s',
                    values=dict(
                        uncached_input=1_000_000,
                        output=1_000_000,
                        reasoning=200_000,
                        cache_creation=10_000,
                        cache_creation_1h=10_000,
                    ),
                )

        def read():
            return self.store.usage('7d', pricing=pricing, now=self.now, project_aliases={'one': 'a'})

        for data in [read(), read()]:
            self.assertAlmostEqual(data['cost']['period'], 11.10)
            self.assertAlmostEqual(sum(h['cost'] for h in data['heatmap']), 11.10)
            self.assertAlmostEqual(data['projects'][0]['cost'], 11.10)
            self.assertAlmostEqual(data['project_month']['projects']['a']['cost'], 11.10)
        self.assertEqual(len(self.store._project_cache), 1)
        pricing['known'][1]['input'] = 7
        self.assertAlmostEqual(read()['project_month']['projects']['a']['cost'], 15.10)
        with self.store.connect() as c:
            self.event(c, 'new', -1, project='one', session='s', values={'output': 1_000_000})
        self.assertAlmostEqual(read()['project_month']['projects']['a']['cost'], 20.10)

    def test_search_includes_sessions_beyond_top_100_and_partial_days(self):
        with self.store.connect() as c:
            for i in range(105):
                self.event(
                    c,
                    'e' + str(i),
                    -200 + i,
                    session=f's-{i:03}',
                    project='hidden' if i == 0 else 'other',
                    values=dict(output=i + 1),
                    agent_kind='sub' if i == 0 else 'main',
                )
            self.event(c, 'outside', -DAY, session='s-000', values=dict(output=999))
        options = dict(start='2026-12-12T00:00:00+09:00', end_exclusive='2026-12-13T00:00:00+09:00')

        def search(**changes):
            return session_search.page(self.store, {**options, **changes}, PRICES, {'hidden': 'renamed'})

        page = search(page='3')
        self.assertEqual((page['matched'], page['total'], len(page['items'])), (105, 105, 5))
        self.assertEqual(page['items'][-1]['session'], 's-000')
        for query in ('HiDDeN', 'ReNamed', 's-000'):
            data = search(q=query, kind='sub')
            self.assertEqual(data['matched'], 1)
            self.assertEqual(data['items'][0]['project'], 'renamed')
        self.assertEqual(search(q='openai')['matched'], 105)
        self.assertEqual(search(scope='project:renamed')['total'], 1)
        self.assertEqual(search(sort='cost', dir='asc')['items'][0]['cost'], 0.000004)
        self.assertEqual(search(sort='last_ts')['items'][0]['session'], 's-104')
        self.assertEqual(search(start='2026-12-12T11:58:00+09:00')['matched'], 25)
        self.assertEqual(search(q='never')['items'], [])
        extra = dict(
            session='s-000',
            project='hidden',
            route='codex',
            source='sample',
            start=self.now - 100,
            end=self.now,
            tokens=999,
            parts=None,
        )
        with patch('llm_usage.session_search.supplements', return_value=([extra], [])):
            recovered = search()['items'][0]
            self.assertEqual((recovered['session'], recovered['total_tokens']), ('s-000', 1000))
        for bad in [dict(start='2026-01-01'), dict(sort='name'), dict(page='0'), dict(scope='bad'), dict(kind='bad')]:
            with self.assertRaises(ValueError):
                search(**bad)

    def test_session_cost_sort_distinguishes_free_and_unpriced(self):
        with self.store.connect() as c:
            self.event(c, 'one', -1, session='free', model='free')
            self.event(c, 'two', -2, session='unpriced', model='unknown')
            self.event(c, 'three', -3, session='paid')
        pricing = {**PRICES, 'free': dict(input=0, output=0)}
        options = dict(start='2026-12-12T00:00:00+09:00', end_exclusive='2026-12-13T00:00:00+09:00', sort='cost')
        for direction, order in [('asc', ['unpriced', 'free', 'paid']), ('desc', ['paid', 'free', 'unpriced'])]:
            data = session_search.page(self.store, {**options, 'dir': direction}, pricing, {})
            self.assertEqual([item['session'] for item in data['items']], order)
            self.assertEqual(data['items'][1]['cost'], 0)

    def test_subscription_history_missing_prices_and_observation_gaps(self):
        with self.store.connect() as c:
            self.event(c, 'old', -DAY * 10)
            self.event(c, 'before', -DAY, project='previous')
            self.event(c, 'today', -3, project='new')
            self.event(c, 'other', -1, route='another', model='unknown')
            self.store.limit(c, 'codex', 'weekly', 50, self.now - 200, self.now - 350, 'codex')
            self.store.limit(c, 'codex', 'weekly', 100, self.now + 600, self.now - 100, 'codex')
            self.store.save_state(c, 'history_cutoff', self.now - 3 * DAY)
        config = dict(
            subscription_prices={'codex': 30.44, 'other': 20, 'ended': 10},
            ended_subscriptions={'ended': 1},
            project_aliases={'previous': 'new'},
        )

        def value(days):
            out = utilization.build(self.store, days, PRICES, config, NOW)
            self.assertEqual(out['quota_from'], self.now - 3 * DAY)
            return {row['route']: row for row in out['rows']}

        items = value(7)
        self.assertNotIn('ended', items)
        row = items['codex']
        self.assertEqual(row['active_days'], 2)
        self.assertEqual(row['projects'], [dict(name='new', tokens=10)])
        self.assertAlmostEqual(row['period_fee'], 6.5)
        self.assertAlmostEqual(row['ratio'], 0.00004 / 6.5)
        self.assertEqual(row['windows'][0]['before_reset']['avg'], 50)
        self.assertLess(row['windows'][0]['observed_hours'], 1)
        self.assertIsNone(items['other']['active_days'])
        self.assertIsNone(items['another']['period_cost'])
        self.assertEqual(items['another']['unpriced_tokens'], 5)
        self.assertIsNone(value(30)['codex']['ratio'])
        with self.store.connect() as c:
            self.event(c, 'gap', -2, model='unknown')
        self.assertIsNone(value(7)['codex']['ratio'])
        with self.assertRaises(ValueError):
            value(12)
