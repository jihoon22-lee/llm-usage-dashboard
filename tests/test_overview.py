"""개요 (/api/overview): each figure equals the usage tab's for the same span, and the facts
describe recorded use only (no forecast, expected pace or advice)."""

import json
from pathlib import Path
import socket
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from llm_usage import overview
from llm_usage.insights import token_total
from llm_usage.reconciliation import RESIDUAL
from llm_usage.store import Store, stamp
from llm_usage.webapp import create_app

NOW = stamp('2026-11-05T03:00:00Z')  # Thursday 11-05 12:00 KST
PRICING = {
    'gpt-test': dict(input=1, cached=0.1, output=10, cache_write=1),
    'claude-x': dict(input=3, cached=0.3, output=15, cache_write=3),
}
SPAN = dict(group='route', pricing=PRICING, sections='core', now=NOW)


def keys(value):
    if isinstance(value, dict):
        for k, v in value.items():
            yield k
            yield from keys(v)
    elif isinstance(value, list):
        for v in value:
            yield from keys(v)


class OverviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / 'usage.db')
        with self.store.connect() as c:
            for day in range(40):
                ts = NOW - day * 86400 - 3600
                self.store.event(
                    c,
                    f'c{day}',
                    ts,
                    'OpenAI',
                    'codex',
                    'gpt-test',
                    dict(uncached_input=1000 * (day + 1), output=100),
                    project='alpha',
                )
                self.store.event(
                    c,
                    f'a{day}',
                    ts - 1800,
                    'Anthropic',
                    'claude-code',
                    'claude-x',
                    dict(cached_input=5000, output=50),
                    project='beta' if day % 2 else None,
                )
            # One day far above the others (10-26).
            self.store.event(
                c,
                'peak',
                NOW - 10 * 86400,
                'OpenAI',
                'codex',
                'gpt-test',
                dict(uncached_input=2_000_000),
                project='alpha',
            )
            # A Codex account day above this PC's records: its residual counts in totals, on no model or project.
            self.store.account_tokens(c, 'codex', [dict(startDate='2026-10-30', tokens=9_000_000)], NOW)

    def build(self, **kw):
        return overview.build(self.store, NOW, pricing=PRICING, **kw)

    def test_reader_keeps_one_snapshot_while_collection_commits_between_cards(self):
        before = self.build(subscriptions={'codex': 20})
        normal = self.store.usage
        calls = []

        def collect_between_cards(**kwargs):
            result = normal(**kwargs)
            calls.append(kwargs['period'])
            if len(calls) == 1:
                with self.store.connect() as writer:
                    self.store.event(
                        writer, 'new', NOW - 1, 'OpenAI', 'codex', 'gpt-test', {'output': 777}, project='new'
                    )
                    self.store.save_state(writer, 'last_local', NOW)
            return result

        with patch.object(self.store, 'usage', side_effect=collect_between_cards):
            during = self.build(subscriptions={'codex': 20})
        self.assertEqual(len(calls), 4)
        self.assertEqual(during, before)
        after = self.build(subscriptions={'codex': 20})
        self.assertEqual(after['collected_at'], NOW)
        for name in ('today', 'week', 'recent'):
            self.assertEqual(after[name]['tokens'], before[name]['tokens'] + 777)
        self.assertNotEqual(after['current_month'], before['current_month'])

    def test_only_read_relevant_cloud_scopes_and_keep_baselines_on_month_boundary(self):
        from llm_usage import reconciliation

        now = stamp('2026-12-31T03:00:00Z')
        day = 86400
        with self.store.connect() as c:
            for scope, offset, tokens in (
                ('old', -70, 11),
                ('cross', -60, 40),
                ('cross', -2, 80),
                ('cross', -1, 135),
                ('month', -30, 25),
            ):
                reconciliation.snapshot(
                    self.store,
                    c,
                    source='claude-cloud',
                    scope_id=scope,
                    route='claude-code',
                    provider='Anthropic',
                    model='claude-x',
                    project='sync',
                    start=now - 90 * day if scope != 'month' else now - 30 * day - 3600,
                    end=now + offset * day,
                    tokens=tokens,
                    session=scope,
                )

        def build():
            return overview.build(self.store, now=now, pricing=PRICING, subscriptions={'claude-code': 20})

        with (
            reconciliation.held(),
            patch.object(reconciliation, '_linked_batch', wraps=reconciliation._linked_batch) as linked,
        ):
            view = build()
            self.assertEqual(set(linked.call_args.args[1]), {'cross', 'month'})
            all_entries = self.store.usage(period='all', now=now, scope='route:claude-code')
        self.assertEqual(all_entries['reconciliation']['supplemental_tokens'], 171)
        for period, item in [('today', 'today'), ('30d', 'recent')]:
            actual = self.store.usage(period=period, now=now, pricing=PRICING, sections='core')
            self.assertEqual(view[item]['tokens'], token_total(actual['totals']))
        self.assertEqual(view['recent']['tokens'], 55)
        self.assertEqual(view['current_month']['subscriptions'][0]['tokens'], 80)
        self.assertEqual(view, build())

    def test_repeated_overview_reads_only_live_status_and_the_two_elapsed_comparisons(self):
        with (
            patch.object(self.store, 'connect', wraps=self.store.connect) as conn,
            patch.object(self.store, '_prior', wraps=self.store._prior) as prior,
        ):
            self.build(subscriptions={'codex': 20})
            self.assertEqual(conn.call_count, 1)
            self.assertEqual(prior.call_count, 2)

    def test_overview_and_reports_skip_unused_dashboard_queries_without_hiding_unavailable_sources(self):
        from llm_usage.reports import this_week

        with self.store.connect() as c:
            self.store.source(c, 'devin-records', 'unavailable', 'missing', NOW - 60)
        prices = {'codex': 20, 'devin': 10}
        expected = self.build(subscriptions=prices)
        weekly = this_week(self.store, NOW, PRICING)
        with (
            patch.object(self.store, 'project_month', wraps=self.store.project_month) as project,
            patch.object(self.store, 'account_gap', wraps=self.store.account_gap) as gap,
            patch('llm_usage.signals.usage_spike', return_value=None) as spike,
        ):
            data = self.build(subscriptions=prices)
            self.assertEqual(data, expected)
            self.assertEqual(this_week(self.store, NOW, PRICING), weekly)
            self.assertFalse(next(f for f in data['facts'] if f['kind'] == 'idle_subscription')['collected'])
            for operation in (project, gap, spike):
                operation.assert_not_called()
            # The public API still receives every live field on a cache hit.
            result = self.store.usage(period='30d', **SPAN)
            self.assertTrue(
                {'project_month', 'account_gap', 'spike', 'claude_accounts', 'antigravity_accounts'} <= result.keys()
            )
            for operation in (project, gap, spike):
                operation.assert_called_once()

    def test_periods_equal_the_usage_cards(self):
        data = self.build()
        today = self.store.usage(period='today', **SPAN)
        week = self.store.usage(period='custom', start='2026-11-02', end='2026-11-08', **SPAN)
        last30 = self.store.usage(period='30d', **SPAN)
        self.assertEqual(data['today']['tokens'], token_total(today['totals']))
        self.assertEqual(data['today']['prior']['tokens'], token_total(today['prior']))
        self.assertEqual(data['week']['tokens'], token_total(week['totals']))
        self.assertEqual(data['week']['prior']['tokens'], token_total(week['prior']))
        self.assertEqual(data['week']['prior']['current_tokens'], week['prior']['current_tokens'])
        self.assertEqual(data['recent']['tokens'], token_total(last30['totals']))
        self.assertGreater(last30['reconciliation']['residual_tokens'], 0)
        # The bars and the part no single day holds make up the 30-day total.
        recent = data['recent']
        self.assertEqual(sum(s['tokens'] for s in recent['services']) + recent['unallocated_tokens'], recent['tokens'])
        self.assertEqual((len(recent['days']), recent['days'][-1], recent['active_days']), (30, '2026-11-05', 30))
        # Hours and days not reached yet are absent, not zero: 13:00–23:00 KST and Friday to Sunday.
        self.assertEqual((len(data['today']['points']), data['today']['points'].count(None)), (24, 11))
        self.assertEqual(data['week']['points'][4:], [None, None, None])
        self.assertTrue(all(v is not None for v in data['week']['points'][:4]))

    def test_ranked_rows_equal_their_drill_scope(self):
        data = self.build()
        self.assertTrue(data['models'] and data['projects'])
        for row in data['models']:
            scoped = self.store.usage(period='30d', scope='model:' + row['name'], **SPAN)
            self.assertEqual(row['tokens'], token_total(scoped['totals']), row)
        for row in data['projects']:
            scoped = self.store.usage(period='30d', scope='project:' + row['name'], **SPAN)
            self.assertEqual(row['tokens'], token_total(scoped['totals']), row)
        names = [r['name'] for r in data['models'] + data['projects']]
        self.assertNotIn(RESIDUAL, names)
        # Records without a project are listed as the usage tab names them.
        self.assertIn('미분류', [r['name'] for r in data['projects']])
        self.assertEqual(data['models'][0]['route'], 'codex')
        self.assertTrue(all(0 < r['share'] <= 100 for r in data['models'] + data['projects']))

    def test_ranks_carry_the_cost_the_usage_tab_shows(self):
        data = self.build()
        period = self.store.usage(period='30d', **SPAN)
        total = period['cost']['period']
        self.assertAlmostEqual(data['recent']['cost'], total)
        for row in data['models']:
            scoped = self.store.usage(period='30d', scope='model:' + row['name'], **SPAN)
            self.assertAlmostEqual(row['cost'], scoped['cost']['period'], msg=row)
            self.assertAlmostEqual(row['cost_share'], row['cost'] / total * 100)
        self.assertAlmostEqual(sum(r['cost'] for r in data['projects']), total)
        # The token-type split of the same period adds up to its estimate.
        self.assertAlmostEqual(sum(period['cost']['by_type'].values()), total, places=3)
        self.assertEqual(set(period['cost']['by_type']), {'uncached_input', 'cached_input', 'output', 'cache_creation'})

    def test_unpriced_use_has_no_cost_instead_of_zero(self):
        with self.store.connect() as c:
            self.store.event(
                c,
                'new',
                NOW - 7200,
                'Other',
                'codex',
                'model-without-rate',
                dict(uncached_input=50_000_000),
                project='gamma',
            )
        data = self.build()
        row = next(r for r in data['models'] if r['name'] == 'model-without-rate')
        self.assertIsNone(row['cost'])
        self.assertIsNone(row['cost_share'])
        project = next(r for r in data['projects'] if r['name'] == 'gamma')
        self.assertIsNone(project['cost'])
        self.assertIsNone(self.store.usage(period='30d', group='route', sections='core', now=NOW)['cost']['by_type'])

    def test_cost_fact_names_the_model_whose_cost_outweighs_its_tokens(self):
        # Output-heavy use: few tokens, most of the cost.
        with self.store.connect() as c:
            self.store.event(
                c, 'dear', NOW - 7200, 'Anthropic', 'claude-code', 'claude-x', dict(output=400_000), project='beta'
            )
        data = self.build()
        fact = next(f for f in data['facts'] if f['kind'] == 'cost_share')
        self.assertEqual(fact['model'], 'claude-x')
        self.assertGreaterEqual(fact['cost_share'] - fact['token_share'], overview.COST_SHARE_GAP)
        row = next(r for r in data['models'] if r['name'] == 'claude-x')
        self.assertAlmostEqual(fact['cost_share'], row['cost_share'])
        self.assertAlmostEqual(fact['token_share'], row['share'])
        self.assertEqual(overview._cost_facts({'m': 10}, {}, 10, None), [])
        self.assertEqual(overview._cost_facts({'a': 50, 'b': 50}, {'a': 5.0, 'b': 5.0}, 100, 10.0), [])

    def test_facts_are_observations_without_forecasts(self):
        with self.store.connect() as c:
            self.store.save_state(
                c,
                'report:2026-10-26',
                dict(
                    week='2026-10-26',
                    start='2026-10-26',
                    end='2026-11-01',
                    totals=dict(tokens=1000),
                    routes=[
                        dict(route='codex', tokens=600, change_pct=150.0),
                        dict(route='claude-code', tokens=400, change_pct=-5.0),
                    ],
                    exhausted=[dict(route='codex', bucket='codex · 10080분', count=2, display_name='주간')],
                    quota_use=[dict(route='codex', bucket='codex · 10080분', zero_hours=12.5, streak=3)],
                ),
            )
            self.store.save_state(
                c,
                'month:2026-10',
                dict(
                    month='2026-10',
                    partial=False,
                    subscriptions=[
                        dict(route='codex', monthly_usd=200, value=900, ratio=4.5, tokens=10),
                        dict(route='claude-code', monthly_usd=100, value=40, ratio=0.4, tokens=5),
                    ],
                ),
            )
        data = self.build(subscriptions={'codex': 200, 'claude-code': 100, 'devin': 20})
        facts = {f['kind']: f for f in data['facts']}
        self.assertEqual([f['kind'] for f in data['facts']][:3], ['exhausted', 'zero_hours', 'service_change'])
        self.assertEqual(
            (facts['exhausted']['count'], facts['exhausted']['streak'], facts['exhausted']['display_name']),
            (2, 3, '주간'),
        )
        self.assertEqual(facts['zero_hours']['hours'], 12.5)
        # A small service's change (claude-code −5%) is not named.
        self.assertEqual((facts['service_change']['route'], facts['service_change']['change_pct']), ('codex', 150.0))
        self.assertEqual(
            (facts['idle_subscription']['route'], facts['idle_subscription']['collected']), ('devin', True)
        )
        self.assertEqual(
            (facts['value_below_price']['route'], facts['value_below_price']['ratio']), ('claude-code', 0.4)
        )
        self.assertEqual(facts['peak_day']['day'], '2026-10-26')
        self.assertGreaterEqual(facts['peak_day']['ratio'], overview.PEAK_DAY_RATIO)
        self.assertLessEqual(len(data['facts']), overview.FACTS)
        month = data['month']
        self.assertEqual((month['month'], month['price'], month['value']), ('2026-10', 300, 940))
        self.assertAlmostEqual(month['ratio'], 940 / 300)
        cur = data['current_month']
        self.assertIsNotNone(cur)
        self.assertEqual(cur['month'], '2026-11')
        self.assertEqual(cur['price'], 320)
        self.assertTrue(cur['partial'])
        forbidden = {'forecast', 'projection', 'projected', 'expected', 'pace', 'baseline', 'month_end'}
        self.assertFalse(forbidden & set(keys(data)), forbidden & set(keys(data)))
        json.dumps(data)

    def test_an_empty_store_has_nothing_to_say(self):
        with tempfile.TemporaryDirectory() as folder:
            data = overview.build(Store(Path(folder) / 'usage.db'), NOW, pricing=PRICING)
        self.assertEqual((data['today']['tokens'], data['week']['tokens'], data['recent']['tokens']), (0, 0, 0))
        self.assertEqual(
            (data['recent']['services'], data['models'], data['projects'], data['month'], data['facts']),
            ([], [], [], None, []),
        )
        self.assertEqual(data['recent']['active_days'], 0)

    def test_a_priced_service_without_a_record_source_is_not_called_unused(self):
        with self.store.connect() as c:
            self.store.source(c, 'devin-records', 'unavailable', 'sessions.db 없음', NOW - 60)
        data = self.build(subscriptions={'devin': 20})
        idle = next(f for f in data['facts'] if f['kind'] == 'idle_subscription')
        self.assertEqual((idle['route'], idle['collected']), ('devin', False))


class OverviewWebTests(unittest.TestCase):
    def test_overview_api_answers_the_tab(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app = create_app(
                dict(
                    database=str(root / 'usage.db'),
                    origin='https://pc.example',
                    secret_key='t',
                    allowed_logins=['owner'],
                    config_file=str(root / 'config.json'),
                    subscription_prices={'codex': 20},
                )
            )
            env = {'REMOTE_ADDR': '', 'gunicorn.socket': SimpleNamespace(family=socket.AF_UNIX)}
            response = app.test_client().get(
                '/api/overview',
                base_url='https://pc.example',
                headers={'Tailscale-User-Login': 'owner'},
                environ_overrides=env,
            )
            self.assertEqual(response.status_code, 200)
            data = response.get_json()
            self.assertLessEqual({'today', 'week', 'recent', 'models', 'projects', 'month', 'facts'}, set(data))
            self.assertEqual([f['kind'] for f in data['facts']], ['idle_subscription'])

    def test_current_month_keeps_ended_subscription_until_the_next_kst_month(self):
        now = stamp('2026-12-15T12:00:00+09:00')
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = Store(root / 'usage.db')
            with store.connect() as c:
                store.event(
                    c,
                    'cur-codex',
                    now - 120,
                    'OpenAI',
                    'codex',
                    'gpt-test',
                    dict(uncached_input=1_000_000),
                )
                store.event(
                    c,
                    'cur-claude',
                    now - 120,
                    'Anthropic',
                    'claude-code',
                    'claude-x',
                    dict(uncached_input=1_000_000),
                )
            app = create_app(
                dict(
                    database=str(root / 'usage.db'),
                    origin='https://pc.example',
                    secret_key='t',
                    allowed_logins=['owner'],
                    config_file=str(root / 'config.json'),
                    pricing=PRICING,
                    subscription_prices={'codex': 100, 'claude-code': 80, 'devin': 20},
                    ended_subscriptions={
                        'claude-code': {'since': now - 60},
                        'devin': {'since': stamp('2026-11-30T23:59:59+09:00')},
                    },
                )
            )
            env = {'REMOTE_ADDR': '', 'gunicorn.socket': SimpleNamespace(family=socket.AF_UNIX)}
            headers = {'Tailscale-User-Login': 'owner'}
            client = app.test_client()

            def get(path, at):
                with patch('time.time', return_value=at):
                    response = client.get(path, base_url='https://pc.example', headers=headers, environ_overrides=env)
                self.assertEqual(response.status_code, 200)
                return response.get_json()

            for path in ('/api/overview', '/api/reports'):
                with self.subTest(path=path):
                    december = get(path, now)
                    current = december['current_month']
                    routes = {s['route']: s for s in current['subscriptions']}
                    self.assertEqual(set(routes), {'codex', 'claude-code'})
                    self.assertEqual(routes['claude-code']['monthly_usd'], 80)
                    self.assertAlmostEqual(routes['claude-code']['value'], 3.0)
                    self.assertEqual(current['price'], 180)
                    january = get(path, stamp('2027-01-01T00:01:00+09:00'))['current_month']
                    self.assertEqual(january['month'], '2027-01')
                    self.assertEqual([s['route'] for s in january['subscriptions']], ['codex'])
                    self.assertEqual(january['price'], 100)
                    if path == '/api/overview':
                        idle = {f['route'] for f in december['facts'] if f['kind'] == 'idle_subscription'}
                        self.assertFalse({'claude-code', 'devin'} & idle)


if __name__ == '__main__':
    unittest.main()
