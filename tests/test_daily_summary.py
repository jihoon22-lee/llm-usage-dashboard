"""The opt-in daily summary notification: content, schedule, once per day, privacy."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import collect, daily, notify
from llm_usage.store import Store, stamp

NOW = stamp('2026-12-11T01:00:00Z')  # Friday 10:00 KST; the summarized day is 2026-12-10 KST
DAY_START = stamp('2026-12-09T15:00:00Z')  # 2026-12-10 00:00 KST
DAY_END = stamp('2026-12-10T15:00:00Z')  # 2026-12-11 00:00 KST
PRICING = {'gpt-test': dict(input=1, cached=0.1, output=10, cache_write=1)}
ON = {'ntfy_url': 'https://ntfy.example/secret-topic', 'events': {'daily': True}}
ACCOUNT = 'abcdef123456'
SECRETS = ('secret-topic', 'person@example.com', 'sess-private', ACCOUNT, 'detail-private', 'raw-project-dir')


class DailySummaryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'usage.db'
        self.store = Store(self.path)
        clock = patch('llm_usage.store.time.time', return_value=NOW)
        clock.start()
        self.addCleanup(clock.stop)
        self.sent = []
        sender = patch(
            'llm_usage.notify.send', side_effect=lambda cfg, title, body, timeout=10: self.record(title, body)
        )
        sender.start()
        self.addCleanup(sender.stop)

    def record(self, title, body):
        self.sent.append((title, body))
        return {}

    def collected(self, at=NOW - 60):
        with self.store.connect() as c:
            self.store.save_state(c, 'last_local', at)

    def usage_day(self):
        with self.store.connect() as c:
            self.store.event(
                c,
                'a',
                DAY_START + 3 * 3600,
                'OpenAI',
                'codex',
                'gpt-test',
                dict(uncached_input=2_000_000),
                session='sess-private',
                project='raw-project-dir',
                account='person@example.com',
            )
            self.store.event(
                c,
                'b',
                DAY_START + 5 * 3600,
                'Anthropic',
                'claude-code',
                'claude-x',
                dict(output=500_000),
                project='beta',
            )
            # One second either side of the KST day.
            self.store.event(c, 'before', DAY_START - 1, 'OpenAI', 'codex', 'gpt-test', dict(output=7_000_000))
            self.store.event(c, 'after', DAY_END, 'OpenAI', 'codex', 'gpt-test', dict(output=9_000_000))
            for minutes, remaining in ((0, 30), (5, 0), (10, 0)):
                self.store.limit(
                    c, 'codex', 'five_hour', remaining, DAY_START + 9 * 3600, DAY_START + 3600 + minutes * 60, 'codex'
                )
            self.store.source(c, 'claude-oauth:' + ACCOUNT, 'error', 'detail-private person@example.com', NOW - 120)
            self.store.source(c, notify.SOURCE, 'error', 'ntfy HTTP 500', NOW - 120)
        self.collected()

    def build(self, now=NOW, **kw):
        return daily.build(self.store, daily.target_day(now), now, PRICING, **kw)

    def test_a_day_with_usage_lists_recorded_facts_in_kst_bounds(self):
        self.usage_day()
        title, body = self.build(project_aliases={'raw-project-dir': 'Alpha'})
        self.assertEqual(title, '일일 요약 2026-12-10')
        lines = body.split('\n')
        self.assertEqual(lines[0], '2.5M 토큰 · 2회')  # the events just outside the day are not counted
        self.assertEqual(lines[1], '공개 단가 환산 $2.00 · 단가 반영률 80.0% (나머지 미산정)')
        self.assertIn('서비스 Codex 2.0M · Claude 500.0K', lines)
        self.assertIn('모델 gpt-test 2.0M · claude-x 500.0K', lines)
        self.assertIn('프로젝트 Alpha 2.0M · beta 500.0K', lines)
        self.assertIn('한도 소진 1회 · Codex 5시간 1회', lines)
        self.assertIn('현재 수집 실패 claude-oauth', lines)
        for word in ('예상', '추천', '권장', '대비'):
            self.assertNotIn(word, body)

    def test_the_codex_account_residual_is_not_a_model_project_or_extra_total(self):
        from llm_usage.reconciliation import RESIDUAL, RESIDUAL_LABEL

        self.usage_day()
        with self.store.connect() as c:
            days = (('2026-12-09', 20_000_000), ('2026-12-10', 30_000_000))
            self.store.account_tokens(c, 'codex', [dict(startDate=d, tokens=n) for d, n in days], NOW)
        _, body = self.build()
        self.assertNotIn(RESIDUAL, body)
        self.assertNotIn(RESIDUAL_LABEL, body)
        # The account days cross the KST day: its total stays the recorded requests.
        self.assertEqual(body.split('\n')[0], '2.5M 토큰 · 2회')

    def test_private_values_never_appear(self):
        self.usage_day()
        _, body = self.build(project_aliases={'raw-project-dir': 'Alpha'})
        for secret in SECRETS:
            self.assertNotIn(secret, body)
        # A named account reads by its dashboard name, still without its key.
        _, body = self.build(project_aliases={'raw-project-dir': 'Alpha'}, names={'claude-code:' + ACCOUNT: 'Max 5x'})
        self.assertIn('현재 수집 실패 claude-oauth · Max 5x', body)
        self.assertNotIn(ACCOUNT, body)

    def test_unknown_pricing_is_not_zero_and_cents_are_kept(self):
        with self.store.connect() as c:
            self.store.event(c, 'u', DAY_START + 60, 'Anthropic', 'claude-code', 'claude-x', dict(output=1000))
        self.collected()
        _, body = self.build()
        self.assertIn('공개 단가 환산 미산정 (단가 없는 모델)', body)
        self.assertNotIn('$0', body)
        with self.store.connect() as c:
            self.store.event(c, 'p', DAY_START + 120, 'OpenAI', 'codex', 'gpt-test', dict(uncached_input=300_000))
        _, body = self.build()
        self.assertIn('공개 단가 환산 $0.30 · 단가 반영률', body)

    def test_no_usage_with_working_collection(self):
        with self.store.connect() as c:
            self.store.event(c, 'old', DAY_START - 86400, 'OpenAI', 'codex', 'gpt-test', dict(output=10))
        self.collected()
        _, body = self.build()
        self.assertEqual(body, '기록된 사용 없음')

    def test_no_usage_while_collection_fails_is_not_zero_use(self):
        with self.store.connect() as c:
            self.store.event(c, 'old', DAY_START - 86400, 'OpenAI', 'codex', 'gpt-test', dict(output=10))
            self.store.source(c, 'codex', 'error', 'x', NOW - 60)
        self.collected()
        _, body = self.build()
        self.assertEqual(
            body.split('\n'),
            ['기록된 사용 없음 · 수집이 온전하지 않아 사용이 없었는지 확인되지 않습니다', '현재 수집 실패 codex'],
        )
        # Local records not read since before the day ended: the same, and when they were read.
        with self.store.connect() as c:
            self.store.source(c, 'codex', 'ok', 'x', NOW)
        self.collected(DAY_START + 3600)
        _, body = self.build()
        self.assertTrue(body.startswith('기록된 사용 없음 · 수집이 온전하지 않아'))
        self.assertIn('로컬 기록 마지막 수집 12-10 01:00 KST (이 날 이후 미수집)', body)
        self.assertNotIn('0 토큰', body)

    def test_a_day_before_the_records_and_an_empty_database(self):
        self.collected()
        self.assertEqual(self.build()[1], '아직 수집된 사용 기록이 없습니다')
        with self.store.connect() as c:
            self.store.event(c, 'later', DAY_END + 60, 'OpenAI', 'codex', 'gpt-test', dict(output=10))
        self.assertEqual(self.build()[1], '기록 시작 전의 날입니다')

    def test_day_boundaries_follow_kst(self):
        self.assertIsNone(daily.target_day(stamp('2026-12-10T23:59:59Z')))  # 08:59:59 KST
        self.assertEqual(daily.target_day(stamp('2026-12-11T00:00:00Z')).timestamp(), DAY_START)  # 09:00 KST
        # 23:59 KST still summarizes the day before; 00:00 UTC on the 11th is already the 11th in KST.
        self.assertEqual(daily.target_day(stamp('2026-12-11T14:59:00Z')).timestamp(), DAY_START)
        self.assertIsNone(daily.target_day(stamp('2026-12-11T15:00:00Z')))  # 00:00 KST on the 12th

    def test_sent_once_per_day_across_a_restart(self):
        self.usage_day()
        self.assertIsNone(daily.ensure_daily(self.store, ON, stamp('2026-12-10T23:59:00Z'), PRICING))  # 08:59 KST
        self.assertEqual(self.sent, [])
        message = daily.ensure_daily(self.store, ON, NOW, PRICING)
        self.assertEqual(message[0], '일일 요약 2026-12-10')
        self.assertEqual([t for t, _ in self.sent], ['일일 요약 2026-12-10'])
        restarted = Store(self.path)
        self.assertIsNone(daily.ensure_daily(restarted, ON, NOW + 300, PRICING))
        self.assertIsNone(daily.ensure_daily(restarted, ON, NOW + 12 * 3600, PRICING))
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(notify.recent_log(restarted)[0]['kind'], 'daily')
        # The next morning sends the next day.
        daily.ensure_daily(restarted, ON, NOW + 86400, PRICING)
        self.assertEqual([t for t, _ in self.sent][-1], '일일 요약 2026-12-11')

    def test_after_days_stopped_only_the_most_recent_day_is_sent(self):
        with self.store.connect() as c:
            self.store.save_state(c, daily.STATE_KEY, '2026-12-05')
        self.collected()
        daily.ensure_daily(self.store, ON, NOW, PRICING)
        self.assertEqual([t for t, _ in self.sent], ['일일 요약 2026-12-10'])

    def test_off_by_default_disabled_or_unconfigured_queues_nothing_and_closes_the_day(self):
        self.assertFalse(notify.masked({})['events']['daily'])
        self.assertEqual(notify.EVENTS['daily'], '일일 요약')
        for cfg in ({'ntfy_url': ON['ntfy_url']}, {'events': {'daily': True}}):
            with self.subTest(cfg=cfg), patch('llm_usage.daily.build') as build:
                with self.store.connect() as c:
                    c.execute('DELETE FROM state WHERE key=?', (daily.STATE_KEY,))
                self.assertIsNone(daily.ensure_daily(self.store, cfg, NOW, PRICING))
                build.assert_not_called()
                with self.store.connect() as c:
                    self.assertEqual(self.store.state(c, daily.STATE_KEY), '2026-12-10')
                    self.assertEqual(self.store.state(c, notify.OUTBOX_KEY, []), [])
        # Turned on at 15:00 KST the same day: that day was closed, the next morning sends.
        self.assertIsNone(daily.ensure_daily(self.store, ON, NOW + 5 * 3600, PRICING))
        self.assertEqual(self.sent, [])
        self.collected(NOW + 86400)
        daily.ensure_daily(self.store, ON, NOW + 86400, PRICING)
        self.assertEqual([t for t, _ in self.sent], ['일일 요약 2026-12-11'])

    def test_a_failed_build_leaves_the_day_open(self):
        with patch('llm_usage.daily.build', side_effect=RuntimeError('boom')), self.assertRaises(RuntimeError):
            daily.ensure_daily(self.store, ON, NOW, PRICING)
        with self.store.connect() as c:
            self.assertIsNone(self.store.state(c, daily.STATE_KEY))
        self.collected()
        daily.ensure_daily(self.store, ON, NOW + 300, PRICING)
        self.assertEqual(len(self.sent), 1)

    def test_held_through_quiet_hours_it_is_sent_whole_not_in_a_digest(self):
        quiet = {**ON, 'quiet': [9, 12]}  # NOW is 10:00 KST
        self.collected()
        daily.ensure_daily(self.store, quiet, NOW, PRICING)
        notify.deliver(self.store, quiet, [('low', f'한도 {i}', '잔여 적음') for i in range(4)], NOW + 60)
        self.assertEqual(self.sent, [])
        notify.deliver(self.store, quiet, [], NOW + 3 * 3600)  # 13:00 KST
        titles = [t for t, _ in self.sent]
        self.assertEqual(sorted(titles), ['방해 금지 동안 알림 4건', '일일 요약 2026-12-10'])
        digest = dict(self.sent)['방해 금지 동안 알림 4건']
        self.assertNotIn('일일 요약', digest)

    def test_a_held_summary_expires_after_twenty_hours(self):
        quiet = {**ON, 'quiet': [9, 12]}
        self.collected()
        for later, expected in ((19 * 3600, 1), (21 * 3600, 0)):
            with self.subTest(later=later):
                self.sent.clear()
                with self.store.connect() as c:
                    self.store.save_state(c, notify.OUTBOX_KEY, [])
                    c.execute('DELETE FROM state WHERE key=?', (daily.STATE_KEY,))
                daily.ensure_daily(self.store, quiet, NOW, PRICING)
                notify.deliver(self.store, ON, [], NOW + later)
                self.assertEqual(len(self.sent), expected)
        self.assertEqual(notify.recent_log(self.store)[0]['status'], 'expired')

    def test_a_failure_in_the_collector_loop_is_logged_without_its_message_and_collection_goes_on(self):
        with self.store.connect() as c:
            self.store.save_state(c, 'normalized_version', 4)

        def sleep(_):
            raise StopIteration

        with (
            patch('llm_usage.collect.collect_status'),
            patch('llm_usage.collect.poll_limits'),
            patch('llm_usage.collect.poll_provider_status'),
            patch('llm_usage.collect.collect_local'),
            patch('llm_usage.collect.faulthandler.enable'),
            patch('llm_usage.collect.due', return_value=False),  # no backup or daily check here
            patch('llm_usage.reports.ensure_report', return_value=None),
            patch('llm_usage.monthly.ensure_months'),
            patch('llm_usage.daily.ensure_daily', side_effect=RuntimeError('detail-private')) as ensure,
            patch('llm_usage.collect.time.time', return_value=NOW),
            patch('llm_usage.collect.time.sleep', side_effect=sleep),
            self.assertLogs('llm_usage', level='WARNING') as logs,
        ):
            # The loop reached its sleep: the failure did not stop it.
            with self.assertRaises(StopIteration):
                collect.run({'database': str(self.path)})
        ensure.assert_called_once()
        # (store, notify settings, now, pricing, project aliases, account names); none set here.
        _, settings, now, pricing, aliases, names = ensure.call_args.args
        self.assertEqual((settings, now, aliases, names), (None, NOW, None, {}))
        self.assertIsInstance(pricing, dict)
        self.assertTrue(any('daily summary failed: RuntimeError at' in line for line in logs.output))
        self.assertFalse(any('detail-private' in line for line in logs.output))
        with self.store.connect() as c:
            row = c.execute('SELECT status,detail FROM sources WHERE name=?', (notify.SOURCE,)).fetchone()
        self.assertEqual(tuple(row), ('error', '일일 요약 생성 실패 (RuntimeError)'))


if __name__ == '__main__':
    unittest.main()
