"""An explicit model tier wins over the broader family's snapshot fallback."""

import unittest
from pathlib import Path
import tempfile
from llm_usage.pricing import BUILTIN, entry_key, rate_for, estimate, load_pricing


class PricingResolutionTests(unittest.TestCase):
    def test_exact_base_precedes_parent_snapshot(self):
        self.assertEqual(entry_key('gpt-5-mini (high)', BUILTIN), 'gpt-5-mini')
        self.assertAlmostEqual(
            estimate({'uncached_input': 1_000_000, 'output': 1_000_000}, rate_for('gpt-5-mini (high)', BUILTIN)), 2.25
        )

    def test_exact_override_dated_snapshot_and_unknown_tiers(self):
        special = dict(input=7, output=9)
        table = {**BUILTIN, 'gpt-5-mini (high)': special}
        self.assertIs(rate_for('gpt-5-mini (high)', table), special)
        self.assertEqual(entry_key('gpt-5-mini-2026-09-01 (high)', BUILTIN), 'gpt-5-mini')
        self.assertIsNone(rate_for('gpt-5-nano (high)', BUILTIN))
        history = [dict(since='2026-01-01', input=1, output=2), dict(since='2026-09-01', input=2, output=3)]
        self.assertEqual(
            rate_for('gpt-5-mini (high)', {'gpt-5': BUILTIN['gpt-5'], 'gpt-5-mini': history}, '2026-08-01')['input'], 1
        )

    def test_hidden_variants_block_inheritance_but_exact_child_overrides_still_work(self):
        with tempfile.TemporaryDirectory() as folder:
            variants = ('review-model (high)', 'review-model-2026-10-01', 'review-model-preview')
            cfg = {
                'pricing_file': str(Path(folder) / 'absent.json'),
                'pricing': {'review-model': dict(input=1, output=2), **dict.fromkeys(variants)},
            }
            table = load_pricing(cfg)
            for model in variants:
                with self.subTest(model=model):
                    self.assertIsNone(rate_for(model, table))
            hidden_parent = load_pricing(
                {**cfg, 'pricing': {'review-model': None, 'review-model (high)': dict(input=3, output=4)}}
            )
            self.assertIsNone(rate_for('review-model-preview', hidden_parent))
            self.assertEqual(rate_for('review-model (high)', hidden_parent)['input'], 3)

    def test_hidden_variant_invalidates_usage_and_finished_reports(self):
        from llm_usage.store import Store, stamp
        from llm_usage import reports, monthly

        with tempfile.TemporaryDirectory() as folder:
            store = Store(Path(folder) / 'usage.db')
            cfg = {
                'database': store.path,
                'pricing_file': str(Path(folder) / 'absent.json'),
                'pricing': {'review-model': dict(input=2, output=4)},
            }
            model = 'review-model (high)'
            now = stamp('2026-10-23T09:00:00Z')
            with store.connect() as c:
                for key, ts in [('month', '2026-09-15T01:00:00Z'), ('week', '2026-10-15T01:00:00Z')]:
                    store.event(c, key, stamp(ts), 'OpenAI', 'codex', model, {'uncached_input': 1_000_000})
            prices = {'codex': 20}
            before = load_pricing(cfg)
            self.assertEqual(store.usage(period='all', now=now, pricing=before)['cost']['period'], 4)
            reports.ensure_report(store, now, before)
            monthly.ensure_months(store, now, before, prices)
            hidden = load_pricing({**cfg, 'pricing': {**cfg['pricing'], model: None}})
            usage = store.usage(period='all', now=now, pricing=hidden)
            self.assertEqual(usage['totals']['uncached_input'], 2_000_000)
            self.assertIsNone(usage['cost']['period'])
            self.assertIsNone(usage['cost']['lifetime'])
            reports.ensure_report(store, now + 60, hidden)
            monthly.ensure_months(store, now + 60, hidden, prices)
            self.assertIsNone(reports.recent(store)[0]['totals']['cost'])
            self.assertIsNone(monthly.recent(store)[0]['subscriptions'][0]['value'])


class BuiltinTableTests(unittest.TestCase):
    """Standard API token rates used for comparison, independent of subscription limits."""

    def test_every_builtin_entry_is_a_usable_rate(self):
        from llm_usage.pricing import _valid

        for model, entry in BUILTIN.items():
            for rates in entry if isinstance(entry, list) else [entry]:
                with self.subTest(model=model):
                    self.assertTrue(_valid(rates))
                    self.assertLessEqual(rates.get('cached', 0), rates['input'])
                    self.assertGreaterEqual(
                        rates.get('cache_write_1h', rates.get('cache_write', 0)), rates.get('cache_write', 0)
                    )
            if isinstance(entry, list):
                # A formerly flat rate is the undated baseline before the first change.
                starts = [entry[0].get('since', ''), *(e['since'] for e in entry[1:])]
                self.assertEqual(starts, sorted(set(starts)), model)

    def test_current_models_resolve_to_their_own_rate(self):
        expected = {
            'claude-fable-5-2': (8, 0.2, 40, 10, 16),
            'claude-opus-5-6': (4, 0.2, 20, 5, 8),
            'claude-opus-5-6 (high)': (4, 0.2, 20, 5, 8),
            'claude-opus-5-6-high': (4, 0.2, 20, 5, 8),
            'claude-sonnet-5-6': (2, 0.1, 10, 2.5, 4),
            'claude-sonnet-5-6 (high)': (2, 0.1, 10, 2.5, 4),
            'claude-sonnet-5-6-high': (2, 0.1, 10, 2.5, 4),
            'claude-opus-5-5': (4, 0.2, 20, 5, 8),
            'claude-opus-5': (5, 0.5, 25, 6.25, 10),
            'claude-opus-4-7': (5, 0.5, 25, 6.25, 10),
            'claude-sonnet-5-5': (2, 0.1, 10, 2.5, 4),
            'claude-sonnet-5-5 (high)': (2, 0.1, 10, 2.5, 4),
            'claude-sonnet-5-5-high': (2, 0.1, 10, 2.5, 4),
            'claude-sonnet-5': (2, 0.2, 10, 2.5, 4),
            'claude-haiku-5-5': (0.1, 0.01, 0.5, 0.125, 0.2),
            'claude-haiku-4-5': (1, 0.1, 5, 1.25, 2),
            'claude-haiku-4-5-20251001': (1, 0.1, 5, 1.25, 2),
        }
        for model, (inp, cached, output, write, hour) in expected.items():
            with self.subTest(model=model):
                rate = rate_for(model, BUILTIN, '2026-11-10')
                self.assertEqual(
                    (rate['input'], rate['cached'], rate['output'], rate['cache_write'], rate['cache_write_1h']),
                    (inp, cached, output, write, hour),
                )
        for model, (inp, cached, output) in {
            'gpt-6-astra': (10, 1, 50),
            'gpt-6.1-sol': (2, 0.1, 10),
            'gpt-6.2-sol': (2, 0.1, 10),
            'gpt-6.2-astra': (8, 0.4, 40),
            'gpt-6-sol': (2, 0.2, 10),
            'gemini-4-neon': (3, 0.15, 15),
            'gemini-4-hydrogen-tiered-high': (1.5, 0.075, 7.5),
            'gemini-4-argon-trial': (2, 0.1, 10),
            'gemini-helium': (1.5, 0.075, 7.5),
            'gemini-helium-high': (1.5, 0.075, 7.5),
            'gemini-3.1-pro-low': (2, 0.2, 12),
            'gemini-3.8-flash-n': (0.75, 0.075, 3.75),
            'muse-spark-1.3': (1.25, 0.15, 4.25),
            'muse-spark-1.3-contributor-free': (0.1, 0.002, 0.2),
            'deepseek-v4.1-flash-free': (0.15, 0.003, 0.6),
            'deepseek-v4-flash': (0.15, 0.003, 0.6),
            'deepseek-flash': (0.15, 0.003, 0.6),
            'glm-5.3-flash-free': (0.15, 0.03, 0.5),
        }.items():
            with self.subTest(model=model):
                rate = rate_for(model, BUILTIN, '2026-11-10')
                self.assertEqual((rate['input'], rate['cached'], rate['output']), (inp, cached, output))

    def test_standard_rate_changes_preserve_earlier_usage(self):
        for model, before, after, old, new in (
            ('deepseek-v4-flash', '2026-09-09', '2026-09-10', (0.14, 0.0028, 0.28), (0.15, 0.003, 0.6)),
            ('gemini-4-argon-trial', '2026-11-30', '2026-12-01', (2, 0.1, 10), (4, 0.2, 20)),
            ('gemini-4-carbon-high', '2026-11-30', '2026-12-01', (2, 0.1, 10), (4, 0.2, 20)),
            # Requests are served and billed as Gemini 3.8 Flash from this day.
            ('gemini-2.5-pro', '2026-11-30', '2026-12-01', (1.25, 0.125, 10), (0.75, 0.075, 3.75)),
            ('gemini-2.5-pro', '2026-12-31', '2027-01-01', (0.75, 0.075, 3.75), (1.5, 0.15, 7.5)),
            ('gpt-5.6-sol (high)', '2026-12-11', '2026-12-12', (4, 0.4, 20), (5, 0.5, 30)),
        ):
            for day, expected in ((before, old), (after, new)):
                with self.subTest(model=model, day=day):
                    rate = rate_for(model, BUILTIN, day)
                    self.assertEqual((rate['input'], rate['cached'], rate['output']), expected)
        self.assertEqual(rate_for('gpt-5.6-sol', BUILTIN, '2026-12-12')['cache_write'], 6.25)

    def test_flash_promotion_ends_after_december(self):
        from llm_usage.pricing import upcoming_for

        for model in ('gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash-n'):
            with self.subTest(model=model):
                old = rate_for(model, BUILTIN, '2026-12-31')
                new = rate_for(model, BUILTIN, '2027-01-01')
                self.assertEqual(upcoming_for(model, BUILTIN, '2026-12-31'), new)
                self.assertEqual((old['input'], old['cached'], old['output']), (0.75, 0.075, 3.75))
                self.assertEqual((new['input'], new['cached'], new['output']), (1.5, 0.15, 7.5))

    def test_gemini_4_cache_writes_cost_more_from_january_12(self):
        tokens = dict(uncached_input=1_000_000, cached_input=1_000_000, output=1_000_000, cache_creation=1_000_000)
        for model, before, after in (
            ('gemini-4-neon', 3 + 0.15 + 15 + 3, 3 + 0.15 + 15 + 3.75),
            ('gemini-4-hydrogen-tiered-high', 1.5 + 0.075 + 7.5 + 1.5, 1.5 + 0.075 + 7.5 + 1.875),
            ('gemini-helium', 1.5 + 0.075 + 7.5 + 1.5, 1.5 + 0.075 + 7.5 + 1.875),
            ('gemini-4-carbon', 4 + 0.2 + 20 + 4, 4 + 0.2 + 20 + 5),
            ('gemini-4-argon-trial', 4 + 0.2 + 20 + 4, 4 + 0.2 + 20 + 5),
        ):
            with self.subTest(model=model):
                self.assertAlmostEqual(estimate(tokens, rate_for(model, BUILTIN, '2027-01-11')), before)
                self.assertAlmostEqual(estimate(tokens, rate_for(model, BUILTIN, '2027-01-12')), after)

    def test_astra_estimate_uses_standard_rates_even_for_large_totals(self):
        rate = rate_for('gpt-6.3-astra (high)', BUILTIN, '2026-12-12')
        tokens = dict(uncached_input=500_000, cached_input=1_000_000, output=100_000, cache_creation=50_000)
        self.assertAlmostEqual(estimate(tokens, rate), 4 + 0.4 + 4 + 0.5)
        self.assertIsNone(rate_for('gpt-6.4-astra', BUILTIN))

    def test_a_newer_version_never_inherits_an_older_rate(self):
        for model in (
            'claude-fable-5-3',
            'claude-opus-5-7',
            'claude-sonnet-5-7',
            'claude-haiku-5-6',
            'claude-haiku-4',
            'claude-opus-6',
            'gpt-6.3-sol',
            'gpt-6-terra',
            'glm-5.3-flashx',
            'gemini-4-argon-pro',
            'muse-spark-1.4',
            'swe-2 (max)',
            'swe-2-flash (medium)',
        ):
            with self.subTest(model=model):
                self.assertIsNone(rate_for(model, BUILTIN))

    def test_hour_cache_writes_use_the_hour_rate_when_the_model_has_one(self):
        from llm_usage.pricing import cache_estimated_tokens

        values = {'cache_creation': 3_000_000, 'cache_creation_5m': 1_000_000, 'cache_creation_1h': 2_000_000}
        rate = rate_for('claude-opus-5', BUILTIN)
        self.assertAlmostEqual(estimate(values, rate), 6.25 + 2 * 10)
        self.assertEqual(cache_estimated_tokens(values, rate), 0)

    def test_load_pricing_and_entry_key_are_thread_safe(self):
        from concurrent.futures import ThreadPoolExecutor

        with tempfile.TemporaryDirectory() as folder:
            pfile = Path(folder) / 'pricing.json'
            pfile.write_text('{"custom-model": {"input": 1, "output": 2}}')
            cfg = {'pricing_file': str(pfile), 'pricing': {}}

            def worker(idx):
                table = load_pricing(cfg)
                self.assertEqual(entry_key(f'gemini-4-neon-2026-11-{(idx % 9) + 10}', table), 'gemini-4-neon')
                self.assertEqual(entry_key('custom-model (high)', table), 'custom-model')

            with ThreadPoolExecutor(max_workers=8) as pool:
                list(pool.map(worker, range(64)))
