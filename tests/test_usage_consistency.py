"""User-visible totals must agree across filters, comparisons and price simulations."""

from pathlib import Path
import tempfile
import unittest

from llm_usage import reconciliation as rec
from llm_usage.simulator import simulate, validate_substitutions
from llm_usage.store import Store, stamp
from llm_usage.webapp import MODEL_RE
from test_pr3_new_capabilities import _make_app, _client_helpers

NOW = stamp('2026-12-19T12:00:00+09:00')
DAY = 86400
PRICES = {'m': dict(input=10, output=10), 'other': dict(input=20, output=20)}


class UsageConsistencyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')

    def event(self, c, key, amount, ts=NOW - 30, model='m', project='raw'):
        self.store.event(
            c,
            key,
            ts,
            'Anthropic',
            'claude-code',
            model,
            dict(output=amount),
            project=project,
            session=key,
            account='claude-code',
        )
        rec.link(c, 'scope:' + key, key, 'local')

    def snapshot(self, c, key, amount, ts=NOW - 30):
        rec.snapshot(
            self.store,
            c,
            source='claude-cloud',
            scope_id='scope:' + key,
            route='claude-code',
            provider='Anthropic',
            model='m',
            session=key,
            project='raw',
            start=ts - 5,
            end=ts + 5,
            tokens=amount,
            parts=dict(uncached_input=0, cached_input=0, output=amount, cache_creation=0),
        )

    def test_compare_previous_only_model_and_cumulative_supplement(self):
        with self.store.connect() as c:
            self.event(c, 'first', 20, NOW - 3 * DAY)
            self.snapshot(c, 'first', 30, NOW - 3 * DAY)
            self.event(c, 'second', 120, NOW - 2 * DAY, model='other')
            self.event(c, 'current', 1, NOW - DAY)
            self.event(c, 'last', 2, NOW - 15)
        args = dict(
            period='custom',
            start='2026-12-18',
            end='2026-12-19',
            now=NOW,
            group='model',
            compare='previous',
            pricing=PRICES,
        )
        for cumulative in [False, True, True]:
            data = self.store.usage(**args, cumulative=cumulative)
            self.assertEqual(set(data['labels']), {'m', 'other'})
            series = data['compare']['series']
            for i, values in enumerate((series[0]['values'], series[1]['values'])):
                self.assertEqual(sum(rec.total(row) for row in values.values()), (30, 150 if cumulative else 120)[i])
            self.assertEqual(sum(v.get('requests', 0) for v in series[-1]['values'].values()), 2 if cumulative else 1)
            self.assertAlmostEqual(
                sum(v.get('cost', 0) for v in series[-1]['values'].values()), 0.0026 if cumulative else 0.0024
            )

    def test_unpriced_totals_include_missing_rates_and_supplements_once(self):
        with self.store.connect() as c:
            self.event(c, 'one', 50, NOW - DAY)
            self.snapshot(c, 'one', 100, NOW - DAY)
            self.event(c, 'two', 30, NOW)
            self.snapshot(c, 'two', 50, NOW)
            self.event(c, 'unknown', 250, NOW, model='no-price')
        for pricing, expected in ((PRICES, 320), ({}, 400)):
            data = self.store.usage(period='7d', now=NOW, pricing=pricing, cumulative=True, group='model')
            self.assertEqual(data['totals']['unpriced'], expected)
            self.assertEqual(sum(r['unpriced'] for r in data['rows']), expected)
            last = data['series'][-1]['values']
            self.assertEqual(sum(r['unpriced'] for r in last.values()), expected)
            self.assertEqual(last['m']['recorded_tokens'], 80)
            self.assertEqual(last['m']['supplemental_tokens'], 70)
            self.assertEqual(last['m']['output'], 150)
            self.assertEqual(last['m']['total_tokens'], 150)
            evidence = data['evidence']
            self.assertEqual(evidence['recorded_tokens'], 330)
            self.assertEqual(sum(evidence['unpriced_records'].values()) + 70, expected)

    def test_evidence_separates_missing_price_reasons_and_preserves_the_raw_cache_rate(self):
        with self.store.connect() as c:
            for name, tokens in [('unknown', 2), ('codex-auto-review', 3), ('no-price', 5), ('hidden', 7)]:
                self.event(c, name, tokens, model=name)
            self.store.event(
                c,
                'test-only-session-id',
                NOW - 30,
                'Anthropic',
                'claude-code',
                'm',
                dict(uncached_input=20, cached_input=30, cache_creation=10, output=5, reasoning=2),
                session='test-only-session-id',
                project='private-name',
            )
            rec.link(c, 'test-only-key', 'test-only-session-id', 'local')
            rec.snapshot(
                self.store,
                c,
                source='claude-cloud',
                scope_id='test-only-key',
                route='claude-code',
                provider='Anthropic',
                model='m',
                session='test-only-session-id',
                project='private-name',
                start=NOW - 60,
                end=NOW,
                tokens=105,
                parts=dict(uncached_input=20, cached_input=70, cache_creation=10, output=5),
            )
        prices = {'m': dict(input=0, output=0), 'hidden': None}
        for section in ('core', 'all', 'all'):
            data = self.store.usage(period='today', now=NOW, pricing=prices, sections=section)
            self.assertEqual(
                data['evidence'],
                dict(
                    recorded_tokens=82,
                    cached_input=30,
                    cache_denominator=60,
                    unpriced_records=dict(hidden=7, unknown_model=2, no_public_price=3, missing_rate=5),
                ),
            )
            self.assertEqual(data['totals']['cached_input'], 70)
            self.assertEqual(data['totals']['unpriced'], 57)
            self.assertEqual(data['cost']['period'], 0)
            if section == 'all':
                self.assertEqual(data['insights']['cache']['rate'], 50)
        self.assertNotIn('evidence', self.store.usage(period='today', now=NOW, pricing=prices, sections='insights'))
        filtered = self.store.usage(period='today', now=NOW, pricing=prices, scope='model:hidden')
        self.assertEqual(filtered['evidence']['recorded_tokens'], 7)
        self.assertEqual(sum(filtered['evidence']['unpriced_records'].values()), 7)

    def test_scope_preserves_supplemented_sessions_and_conflicts(self):
        with self.store.connect() as c:
            for i in range(100):
                self.event(c, str(i), 5000)
            self.event(c, 'last', 1000)
            self.snapshot(c, 'last', 10000)
            self.snapshot(c, '0', 100)
        for scope in ('project:unified', 'account:claude-code', None):
            data = self.store.usage(
                period='today', now=NOW, scope=scope, project_aliases={'raw': 'unified'}, pricing=PRICES
            )
            top = data['sessions'][0]
            self.assertEqual(
                (top['session'], top['requests'], top['project'], top['cost'], rec.total(top)),
                ('last', 1, 'unified', 0.01, 10000),
            )
            self.assertEqual(data['sessions_total'], 101)
            self.assertEqual(len(data['reconciliation']['conflicts']), 1)
        old = self.store.usage(period='today', now=NOW, scope='project:raw', project_aliases={'raw': 'unified'})
        self.assertFalse(old.get('reconciliation', {}).get('conflicts'))

    def test_cross_project_session_and_unassigned_requests_are_counted_in_one_pass(self):
        with self.store.connect() as c:
            for i, (project, session) in enumerate([('a', 'shared'), ('b', 'shared'), (None, 'shared'), ('b', None)]):
                self.store.event(
                    c,
                    f'event{i}',
                    NOW - 10 + i,
                    'Anthropic',
                    'claude-code',
                    'm',
                    dict(output=(i + 1) * 100000),
                    project=project,
                    session=session,
                    agent_kind='main' if i else 'sub',
                    account='claude-code',
                )
        aliases = {'a': 'merged', 'b': 'merged'}
        data = self.store.usage(period='7d', pricing=PRICES, now=NOW, project_aliases=aliases)
        self.assertEqual(data['sessions_total'], 1)
        self.assertEqual(data['sessionless_requests'], 1)
        session = data['sessions'][0]
        self.assertEqual((session['project'], session['requests'], session['cost']), ('merged', 3, 6.0))
        self.assertEqual((session['first_ts'], session['last_ts']), (NOW - 10, NOW - 8))
        projects = {item['project']: item for item in data['projects']}
        self.assertEqual((projects['merged']['sessions'], projects['merged']['requests']), (1, 3))
        self.assertEqual((projects['merged']['cost'], projects['미분류']['cost']), (7.0, 3.0))
        self.assertEqual(projects['merged']['last_ts'], NOW - 7)
        with self.store.connect() as c:
            recovered = self.store.session_rows(c, NOW - 100, NOW, PRICES, ids=['shared'], project_aliases=aliases)
        self.assertEqual(recovered['shared'], session)

    def test_compare_clock_and_monthly_value_advance_on_cache_hit(self):
        with self.store.connect() as c:
            self.event(c, 'a', 30, NOW - 7 * DAY + 100)
            self.event(c, 'b', 1_000_000)
        opts = dict(
            period='7d',
            compare='previous',
            pricing=PRICES,
            subscriptions={'claude-code': 40},
            price_history={'claude-code': [{'until': NOW - DAY, 'usd': 10}]},
        )
        earlier = self.store.usage(**opts, now=NOW)
        later = self.store.usage(**opts, now=NOW + 250)
        fresh = Store(self.store.path).usage(**opts, now=NOW + 250)
        self.assertEqual(len(self.store._usage_cache), 1)
        self.assertEqual(later, fresh)
        self.assertEqual(earlier['compare']['elapsed']['output'], 0)
        self.assertEqual(later['compare']['elapsed']['output'], 30)
        self.assertEqual(later['insights']['comparison']['previous'], 30)
        self.assertNotEqual(later['subscriptions'][0]['effective_usd'], earlier['subscriptions'][0]['effective_usd'])

    def test_rate_change_uses_half_open_boundaries_inside_an_hour(self):
        cut = NOW - 1200
        with self.store.connect() as c:
            self.event(c, 'before', 10, cut - 0.01)
            self.event(c, 'after', 25, cut)
        for rollup in (False, True):
            data = Store(self.store.path, rollup=rollup).usage(
                period='today',
                now=NOW,
                pricing=PRICES,
                subscriptions={'claude-code': 20},
                price_history={'claude-code': [{'until': cut, 'usd': 10}]},
            )
            spans = data['subscriptions'][0]['price_segments']
            self.assertEqual([p['tokens'] for p in spans], [10, 25])
            self.assertAlmostEqual(sum(p['cost'] for p in spans), data['cost']['period'])

    def test_simulator_rejects_invalid_scopes_and_cuts(self):
        app, _ = _make_app(self.root)
        _, post = _client_helpers(app)
        for scope in (0, 1, False, {}, [], 'invalid', 'project:'):
            self.assertEqual(post('/api/simulate', {'scope': scope}).status_code, 400)
        for cutoff in (True, 'no', -1, 1e12):
            self.assertEqual(post('/api/simulate', {'period': '1h', 'as_of': cutoff}).status_code, 400)
        self.assertEqual(post('/api/simulate', {'period': 'today', 'as_of': 10}).status_code, 400)
        rules = [dict(from_model='m', to_model='other', ratio=r) for r in (0.5, 0.50001)]
        self.assertEqual(post('/api/simulate', {'substitutions': rules}).status_code, 400)

    def test_simulator_uses_scoped_first_day_and_hour_cutoff(self):
        with self.store.connect() as c:
            self.event(c, 'old', 1_000_000, NOW - 100 * DAY, project='old')
            self.event(c, 'b', 1_000_000)
            self.event(c, 'later', 5, NOW + 2)
        args = dict(
            scope='project:unified',
            project_aliases={'raw': 'unified'},
            pricing=PRICES,
            subscriptions={'claude-code': 20},
            now=NOW + 500,
        )
        for period, extra in [('all', {}), ('1h', {'as_of': NOW})]:
            u = self.store.usage(**args, period=period, **extra)
            sim = simulate(self.store, **args, period=period, **extra)
            self.assertEqual((u['start'], u['end_exclusive']), (sim['start'], sim['end_exclusive']))
            self.assertAlmostEqual(u['cost']['period'], sim['baseline_api_period'], places=4)
            if period == 'all':
                self.assertAlmostEqual(u['subscriptions'][0]['monthly_equiv'], sim['baseline_api_monthly'], places=2)
            else:
                self.assertEqual(sim['total_tokens'], 1_000_000)

    def test_simulator_coalesces_rules_and_rounds_only_once(self):
        with self.store.connect() as c:
            for i in range(6):
                self.event(c, str(i), 1, NOW - 10 - i * DAY)
        for ratios, expected in [([0.25, 0.5], 4), ([0.5], 3)]:
            rules = validate_substitutions([dict(from_model='m', to_model='other', ratio=r) for r in ratios], MODEL_RE)
            result = simulate(self.store, period='7d', now=NOW, substitutions=rules, pricing=PRICES)
            self.assertEqual(len(result['breakdown']), 1)
            self.assertAlmostEqual(result['breakdown'][0]['ratio'], sum(ratios))
            self.assertEqual(result['breakdown'][0]['shifted_tokens'], expected)

    def test_unknown_end_is_preserved_through_save_and_restore(self):
        app, _ = _make_app(self.root)
        get, post = _client_helpers(app)
        for info in ({}, {'since': None}, {'since': 1.0}):
            bundle = get('/api/config/export').json
            bundle['settings']['ended_subscriptions'] = {'codex': info}
            self.assertEqual(post('/api/config/import', bundle).status_code, 200)
            for _ in range(2):
                self.assertEqual(get('/api/config/export').json['settings']['ended_subscriptions'], {'codex': info})
                self.assertEqual(get('/api/overview').json['current_month']['price'], 200)
                self.assertEqual(
                    post(
                        '/api/config/subscription-prices',
                        {'prices': bundle['settings']['subscription_prices'], 'ended': ['codex']},
                    ).status_code,
                    200,
                )
