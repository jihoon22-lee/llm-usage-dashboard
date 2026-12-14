"""The `agy usage --json` fallback: when it runs, what it stores and how it fails.

The answers are synthetic. They follow the shape of one real default-account answer of
agy 1.5.28/1.5.29 (weekly windows at 0 with a reset, 5-hour windows `disabled` at 1
without one); a mid-range value was not observed."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from llm_usage import antigravity_accounts as agy_accounts, limits
from llm_usage.providers import antigravity as provider
from llm_usage.providers.antigravity import (
    AGY_CLI_BINARY_STATE,
    AGY_CLI_IDLE,
    AGY_CLI_QUIET,
    AgyCliFailed,
    AgyCliUnsupported,
    agy_cli_limits,
    agy_cli_version,
    agy_zerosub_limits,
    poll_antigravity_cli,
    read_agy_cli,
)
from llm_usage.providers.http import status_limits
from llm_usage.store import Store

EMAIL = 'primary@example.com'
BASE = ('gemini-weekly', 'gemini-5h', '3p-weekly', '3p-5h')


def _future_iso(offset_seconds):
    return datetime.fromtimestamp(time.time() + offset_seconds, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def answer(**changes):
    """An answer like the real one: both weekly windows exhausted, 5-hour ones not applied."""
    buckets = {
        'gemini-weekly': dict(window='weekly', remaining_fraction=0, reset_time=_future_iso(2 * 86400)),
        'gemini-5h': dict(window='5h', remaining_fraction=1, disabled=True),
        '3p-weekly': dict(window='weekly', remaining_fraction=0, reset_time=_future_iso(3 * 86400)),
        '3p-5h': dict(window='5h', remaining_fraction=1, disabled=True),
    }
    buckets.update(changes)
    groups = [
        dict(name=name, buckets=[dict(id=key, **row) for key, row in buckets.items() if key.startswith(prefix)])
        for name, prefix in (('Gemini models', 'gemini'), ('Claude and GPT models', '3p'))
    ]
    extra = [dict(id=key, **row) for key, row in buckets.items() if not key.startswith(('gemini', '3p'))]
    if extra:
        groups.append(dict(name='other', buckets=extra))
    return dict(
        conversation_id='c-1',
        status='SUCCESS',
        response='PRIVATE TEXT ' + EMAIL,
        num_turns=0,
        usage=dict(total_tokens=0),
        command=dict(name='usage', data=dict(description='d', groups=groups)),
    )


def write_oauth(home, email=EMAIL, token=True):
    path = Path(home) / '.gemini/antigravity-cli/antigravity-oauth-token'
    path.parent.mkdir(parents=True, exist_ok=True)
    body = {'access_token': 'ya29.SECRET_TOKEN', 'expiry': '2099-01-01T00:00:00Z'} if token else {}
    path.write_text(json.dumps({'auth_method': 'consumer', 'id_token_email': email, 'token': body}))
    return path


def script(path, body):
    path.write_text('#!/bin/sh\n' + body + '\n')
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return str(path)


class AgyCliCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / 'home'
        self.auth = write_oauth(self.home)
        self.store = Store(self.root / 'usage.db')
        self.binary = script(self.root / 'agy', 'exit 9')
        self.settings = {'antigravity_auth': str(self.auth), 'antigravity_binary': self.binary}
        self.key = agy_accounts.account_key(EMAIL)
        self.now = time.time()
        for target, value in (
            ('llm_usage.providers.antigravity.Path.home', self.home),
            ('llm_usage.limits.agy_cli_version', (1, 5, 29)),
        ):
            patcher = patch(target, return_value=value)
            setattr(self, 'version' if 'version' in target else 'home_patch', patcher.start())
            self.addCleanup(patcher.stop)
        reader = patch('llm_usage.limits.read_agy_cli', return_value=answer())
        self.read = reader.start()
        self.addCleanup(reader.stop)

    def tearDown(self):
        agy_accounts._identities.clear()
        self.tmp.cleanup()

    def poll(self, now=None, **settings):
        return poll_antigravity_cli(self.store, dict(self.settings, **settings), now=now or self.now)

    def source(self, name='antigravity-cli'):
        with self.store.connect() as c:
            row = c.execute('SELECT status,detail FROM sources WHERE name=?', (name,)).fetchone()
        return tuple(row) if row else None

    def rows(self):
        with self.store.connect() as c:
            return {
                r['bucket']: dict(r) for r in c.execute("SELECT * FROM limits WHERE route='antigravity'").fetchall()
            }

    def status_line(self, checked, remaining=0.4):
        quota = {bucket: dict(remaining_fraction=remaining, reset_time=checked + 3600) for bucket in BASE}
        with self.store.connect() as c:
            status_limits(self.store, c, 'antigravity', dict(quota=quota), checked)

    def quota(self, now=None):
        return [r for r in self.store.limits(now=now)['limits'] if r['route'] == 'antigravity']

    def allow_next_run(self):
        with self.store.connect() as c:
            state = self.store.state(c, 'antigravity_cli_poll', {})
            self.store.save_state(c, 'antigravity_cli_poll', dict(state, next_attempt=0))


class PollTests(AgyCliCase):
    def test_reads_every_window_when_no_other_path_is_current(self):
        self.assertTrue(self.poll())
        self.read.assert_called_once()
        self.assertEqual(self.read.call_args.args[0], self.binary)
        rows = self.rows()
        self.assertEqual(set(rows), set(BASE))
        self.assertEqual(rows['gemini-weekly']['remaining'], 0)
        self.assertGreater(rows['gemini-weekly']['resets'], 1_700_000_000)
        # The provider's value for a window it is not applying, with no reset made up.
        self.assertEqual(rows['3p-5h']['remaining'], 100)
        self.assertIsNone(rows['3p-5h']['resets'])
        self.assertEqual({r['source'] for r in rows.values()}, {'antigravity-cli'})
        self.assertEqual(self.source()[0], 'ok')

        by_bucket = {r['bucket']: r for r in self.quota()}
        self.assertEqual(by_bucket['gemini-weekly']['status'], 'fresh')
        self.assertTrue(by_bucket['gemini-weekly']['identity_verified'])
        self.assertEqual(by_bucket['gemini-5h']['blocked_by']['bucket'], 'gemini-weekly')
        self.assertTrue(by_bucket['gemini-5h']['scope']['provider_disabled'])
        self.assertNotIn('provider_disabled', by_bucket['gemini-weekly']['scope'])

    def test_nothing_private_is_stored(self):
        self.poll()
        with self.store.connect() as c:
            dump = ' '.join(
                str(tuple(r))
                for table in ('sources', 'state', 'limits', 'limit_history', 'quota_context', 'resource_accounts')
                for r in c.execute(f'SELECT * FROM {table}')
            )
        for secret in (EMAIL, 'SECRET_TOKEN', 'PRIVATE TEXT', 'c-1'):
            self.assertNotIn(secret, dump)

    def test_waits_while_another_path_is_current(self):
        self.status_line(self.now - 60)
        self.assertFalse(self.poll())
        self.read.assert_not_called()
        self.version.assert_not_called()
        # A path that never ran leaves no row behind.
        self.assertIsNone(self.source())

    def test_runs_when_one_base_window_was_left_unread(self):
        self.status_line(self.now - 60)
        with self.store.connect() as c:
            c.execute("UPDATE limits SET checked=? WHERE bucket='3p-weekly'", (self.now - 400,))
        self.assertTrue(self.poll())
        self.read.assert_called_once()

    def cache_weekly_only(self, checked, remaining=0.0):
        """What the Paseo cache holds while the weekly windows are exhausted: no 5-hour rows."""
        with self.store.connect() as c:
            for bucket in ('gemini-weekly', '3p-weekly'):
                self.store.limit(c, 'antigravity', bucket, remaining, checked + 86400, checked, 'antigravity-zerosub')

    def test_a_5_hour_window_under_an_exhausted_weekly_one_is_not_asked_for(self):
        # Seen in production: every cycle ran the CLI only to read "not applied" again.
        self.status_line(self.now - 3000)
        self.cache_weekly_only(self.now - 60)
        self.assertFalse(self.poll())
        self.read.assert_not_called()

    def test_a_5_hour_window_is_asked_for_once_its_weekly_window_is_usable(self):
        self.status_line(self.now - 3000)
        self.cache_weekly_only(self.now - 60, remaining=12.0)
        self.assertTrue(self.poll())
        self.read.assert_called_once()

    def test_an_exhausted_weekly_value_that_is_old_or_past_its_reset_excuses_nothing(self):
        self.status_line(self.now - 3000)
        self.cache_weekly_only(self.now - 400)
        self.assertTrue(self.poll())
        self.assertEqual(self.read.call_count, 1)
        self.allow_next_run()
        with self.store.connect() as c:
            c.execute(
                "UPDATE limits SET checked=?,resets=?,remaining=0 WHERE bucket LIKE '%weekly'",
                (self.now + 400, self.now + 300),
            )
            c.execute("UPDATE limits SET checked=? WHERE bucket LIKE '%5h'", (self.now - 3000,))
        self.poll(now=self.now + 460)
        self.assertEqual(self.read.call_count, 2)

    def test_own_current_values_and_cooldown_stop_a_second_run(self):
        self.poll()
        self.poll()
        self.assertEqual(self.read.call_count, 1)
        self.assertEqual(self.source()[0], 'ok')
        # Old enough to ask again, but inside the cooldown that manual refreshes share.
        self.poll(now=self.now + 400)
        self.assertEqual(self.read.call_count, 1)
        self.allow_next_run()
        self.poll(now=self.now + 400)
        self.assertEqual(self.read.call_count, 2)

    def test_failure_is_an_error_until_another_path_takes_over(self):
        self.read.side_effect = AgyCliFailed('no usable output')
        self.assertFalse(self.poll())
        self.assertEqual(self.source(), ('error', '계정 한도 조회 실패 (AgyCliFailed)'))
        self.assertEqual(self.rows(), {})
        with self.store.connect() as c:
            state = self.store.state(c, 'antigravity_cli_poll')
            marks = c.execute("SELECT status FROM quota_interruptions WHERE source='antigravity-cli'").fetchall()
        self.assertEqual(state['failures'], 1)
        self.assertFalse(state['auth_blocked'])
        self.assertEqual([tuple(m) for m in marks], [('error',)])
        # Backing off: the next cycle does not start the CLI again.
        self.poll()
        self.assertEqual(self.read.call_count, 1)
        # The status line is back. The error is not left standing as a failing source.
        self.status_line(time.time())
        self.poll(now=time.time())
        self.assertEqual(self.source(), ('unavailable', AGY_CLI_IDLE))
        self.assertEqual(self.read.call_count, 1)

    def test_a_login_that_never_answered_goes_quiet(self):
        self.read.side_effect = AgyCliFailed('no usable output')
        for expected in ('error', 'error', 'unavailable'):
            self.poll()
            self.assertEqual(self.source()[0], expected)
            self.allow_next_run()
        self.assertEqual(self.source()[1], AGY_CLI_QUIET)
        self.assertEqual(self.read.call_count, 3)
        with self.store.connect() as c:
            self.store.save_state(
                c, 'antigravity_cli_poll', dict(self.store.state(c, 'antigravity_cli_poll'), next_attempt=1)
            )
            # What the third failure scheduled: hours, not minutes.
        self.poll()
        self.assertEqual(self.read.call_count, 4)
        with self.store.connect() as c:
            self.assertGreater(self.store.state(c, 'antigravity_cli_poll')['next_attempt'], time.time() + 20000)
        self.poll()
        self.assertEqual(self.read.call_count, 4)
        self.assertEqual(self.source()[0], 'unavailable')
        # A new login is asked at once, and an answer makes it a normal source again.
        self.read.side_effect = None
        write_oauth(self.home)
        os.utime(self.auth, ns=(5, 5))
        agy_accounts._identities.clear()
        self.poll()
        self.assertEqual(self.read.call_count, 5)
        self.assertEqual(self.source()[0], 'ok')

    def test_a_path_that_answered_before_keeps_reporting_its_failures(self):
        self.poll()
        self.read.side_effect = AgyCliFailed('no usable output')
        for _ in range(4):
            self.allow_next_run()
            self.poll(now=self.now + 400)
            self.assertEqual(self.source()[0], 'error')
        self.assertEqual(self.read.call_count, 5)
        with self.store.connect() as c:
            self.assertLess(self.store.state(c, 'antigravity_cli_poll')['next_attempt'], time.time() + 700)

    def test_timeout_is_an_error_without_values(self):
        self.read.side_effect = subprocess.TimeoutExpired('agy', 45)
        self.poll()
        self.assertEqual(self.source(), ('error', '계정 한도 조회 실패 (TimeoutExpired)'))
        self.assertEqual(self.rows(), {})

    def test_version_below_the_verified_one_is_never_run(self):
        self.version.return_value = (1, 5, 27)
        self.poll()
        self.poll()
        self.read.assert_not_called()
        self.version.assert_called_once()
        status, detail = self.source()
        self.assertEqual(status, 'unavailable')
        self.assertIn('1.5.28', detail)
        self.assertIn('1.5.27', detail)

    def test_unreadable_version_is_not_run_and_is_asked_again_later(self):
        self.version.return_value = None
        self.poll()
        self.poll()
        self.read.assert_not_called()
        self.version.assert_called_once()
        self.assertEqual(self.source()[0], 'unavailable')
        self.assertIn('확인 불가', self.source()[1])
        # One slow start must not switch the path off until agy is reinstalled.
        self.version.return_value = (1, 5, 29)
        with self.store.connect() as c:
            state = self.store.state(c, AGY_CLI_BINARY_STATE)
            self.store.save_state(c, AGY_CLI_BINARY_STATE, dict(state, asked=time.time() - 3700))
        self.poll()
        self.assertEqual(self.version.call_count, 2)
        self.read.assert_called_once()
        self.assertEqual(self.source()[0], 'ok')

    def test_a_new_build_is_asked_for_its_version_again(self):
        self.version.return_value = (1, 5, 27)
        self.poll()
        script(Path(self.binary), 'exit 10 # a different build')
        os.utime(self.binary, ns=(1, 1))
        self.version.return_value = (1, 5, 29)
        self.poll()
        self.assertEqual(self.version.call_count, 2)
        self.read.assert_called_once()
        self.assertEqual(self.source()[0], 'ok')

    def test_an_answer_that_is_not_usage_stops_this_build(self):
        self.read.side_effect = AgyCliUnsupported('not a usage answer')
        self.poll()
        self.assertEqual(self.source()[0], 'error')
        with self.store.connect() as c:
            self.assertFalse(self.store.state(c, AGY_CLI_BINARY_STATE)['supported'])
        self.allow_next_run()
        self.poll()
        self.assertEqual(self.read.call_count, 1)
        self.assertEqual(self.source()[0], 'unavailable')
        self.assertIn('usage 조회에 답하지 않아', self.source()[1])
        # Unlike an unread version, this is not asked again while the build is the same.
        with self.store.connect() as c:
            state = self.store.state(c, AGY_CLI_BINARY_STATE)
            self.store.save_state(c, AGY_CLI_BINARY_STATE, dict(state, asked=time.time() - 3700))
        self.poll()
        self.assertEqual(self.read.call_count, 1)
        self.version.assert_called_once()

    def test_login_changed_during_the_run_discards_the_answer(self):
        def other_login(*args, **kwargs):
            write_oauth(self.home, 'other@example.com')
            return answer()

        self.read.side_effect = other_login
        self.poll()
        self.assertEqual(self.source(), ('error', '계정 한도 조회 실패 (AgyCliFailed)'))
        self.assertEqual(self.rows(), {})

    def test_an_earlier_accounts_row_does_not_keep_its_error_after_a_login_change(self):
        self.read.side_effect = AgyCliFailed('no usable output')
        self.poll()
        self.assertEqual(self.source()[0], 'error')
        self.read.side_effect = None
        write_oauth(self.home, 'other@example.com')
        agy_accounts._identities.clear()
        self.assertTrue(self.poll())
        self.assertEqual(self.source(), ('unavailable', '이 홈의 로그인이 다른 계정으로 바뀌어 대기 중'))
        other = 'antigravity-cli:' + agy_accounts.account_key('other@example.com')[:12]
        self.assertEqual(self.source(other)[0], 'ok')

    def test_a_login_file_that_does_not_name_the_account_is_not_run(self):
        # As when only Paseo's state names the default home's account.
        contexts = [
            dict(route='antigravity', key='f' * 64, homes=[dict(kind='default', auth_file=self.auth, has_token=True)])
        ]
        self.assertFalse(poll_antigravity_cli(self.store, self.settings, contexts=contexts, now=self.now))
        self.read.assert_not_called()
        self.version.assert_not_called()
        self.assertIsNone(self.source())

    def test_quiet_text_returns_when_the_windows_are_old_again(self):
        self.read.side_effect = AgyCliFailed('no usable output')
        for _ in range(3):
            self.poll()
            self.allow_next_run()
        with self.store.connect() as c:
            state = self.store.state(c, 'antigravity_cli_poll')
            self.store.save_state(c, 'antigravity_cli_poll', dict(state, next_attempt=time.time() + 20000))
        self.status_line(time.time())
        self.poll(now=time.time())
        self.assertEqual(self.source(), ('unavailable', AGY_CLI_IDLE))
        self.poll(now=time.time() + 900)
        self.assertEqual(self.source(), ('unavailable', AGY_CLI_QUIET))
        self.assertEqual(self.read.call_count, 3)

    def test_never_runs_for_another_home_a_missing_login_or_when_turned_off(self):
        self.poll(antigravity_cli_quota=False)
        with patch('llm_usage.providers.antigravity.Path.home', return_value=self.root / 'elsewhere'):
            self.poll()
        write_oauth(self.home, token=False)
        agy_accounts._identities.clear()
        self.poll()
        self.read.assert_not_called()
        self.version.assert_not_called()
        self.assertIsNone(self.source())

    def test_missing_binary_is_quiet(self):
        with patch('llm_usage.limits.shutil.which', return_value=None):
            self.poll(antigravity_binary=None)
            self.read.assert_not_called()
            self.assertIsNone(self.source())
            # A row from an earlier run says why it stopped.
            with self.store.connect() as c:
                self.store.source(c, 'antigravity-cli', 'ok', 'earlier', self.now - 900)
            self.poll(antigravity_binary=None)
        self.assertEqual(self.source(), ('unavailable', 'agy 실행 파일을 찾지 못했습니다.'))

    def test_binary_is_found_on_the_path_without_a_setting(self):
        with patch('llm_usage.limits.shutil.which', return_value=self.binary) as which:
            self.poll(antigravity_binary=None)
        which.assert_called_once_with('agy')
        self.read.assert_called_once()

    def test_an_unexpected_failure_never_raises(self):
        with patch('llm_usage.providers.antigravity._poll_antigravity_cli', side_effect=RuntimeError('x')):
            self.assertFalse(self.poll())


class ParseTests(AgyCliCase):
    def store_answer(self, data, checked=None):
        with self.store.connect() as c:
            return agy_cli_limits(self.store, c, 'antigravity', data, checked or self.now, account_key=self.key)

    def test_missing_or_invalid_values_are_skipped_never_zero(self):
        data = answer(
            **{
                'gemini-weekly': dict(window='weekly', reset_time='2026-12-13T02:12:51Z'),
                '3p-weekly': dict(window='weekly', remaining_fraction=1.2),
                '3p-5h': dict(window='5h', remaining_fraction='0.5'),
                'BAD ID': dict(remaining_fraction=0.5),
            }
        )
        data['command']['data']['groups'][0]['buckets'].append('not a bucket')
        self.assertEqual(self.store_answer(data), (1, 5))
        self.assertEqual(set(self.rows()), {'gemini-5h'})

    def test_mid_range_value_and_reset_are_kept_as_given(self):
        data = answer(**{'gemini-5h': dict(window='5h', remaining_fraction=0.37, reset_time='2026-12-11T12:00:00Z')})
        self.store_answer(data)
        row = self.rows()['gemini-5h']
        self.assertAlmostEqual(row['remaining'], 37.0)
        self.assertEqual(row['resets'], datetime(2026, 12, 11, 12, tzinfo=timezone.utc).timestamp())

    def test_unparsed_reset_is_marked_and_an_unused_window_keeps_zero(self):
        data = answer(
            **{
                'gemini-weekly': dict(window='weekly', remaining_fraction=0.5, reset_time='next tuesday'),
                '3p-weekly': dict(window='weekly', remaining_fraction=1, reset_time='1970-01-01T00:00:00Z'),
            }
        )
        self.assertEqual(self.store_answer(data), (4, 0))
        rows = self.rows()
        self.assertIsNone(rows['gemini-weekly']['resets'])
        self.assertEqual(rows['3p-weekly']['resets'], 0.0)
        scopes = {r['bucket']: r['scope'] for r in self.quota()}
        self.assertTrue(scopes['gemini-weekly']['reset_unparsed'])
        self.assertNotIn('reset_unparsed', scopes['3p-weekly'])

    def test_answers_without_buckets_store_nothing(self):
        for data in ({}, [], dict(command=None), dict(command=dict(name='usage', data=dict(groups='x')))):
            self.assertEqual(self.store_answer(data), (0, 0))
        self.assertEqual(self.rows(), {})

    def test_an_answer_without_usable_buckets_is_unavailable(self):
        self.read.return_value = dict(command=dict(name='usage', data=dict(groups=[])), num_turns=0)
        self.poll()
        self.assertEqual(self.source(), ('unavailable', '계정 응답에 해석 가능한 한도 필드가 없습니다.'))

    def test_skipped_buckets_are_counted_in_the_detail(self):
        self.read.return_value = answer(**{'3p-5h': dict(window='5h')})
        self.poll()
        self.assertEqual(self.source()[0], 'ok')
        self.assertIn('해석 불가 버킷 1개(미반영)', self.source()[1])

    def test_a_pool_window_only_another_path_reported_is_left_alone(self):
        with self.store.connect() as c:
            self.store.limit(c, 'antigravity', 'gemini-argon-wtu-weekly', 80, None, self.now - 900, 'antigravity')
        self.store_answer(answer())
        self.assertIn('gemini-argon-wtu-weekly', self.rows())


class AccountTests(AgyCliCase):
    def setUp(self):
        super().setUp()
        # As in a collector cycle: the accounts are discovered before any path stores a value.
        agy_accounts.accounts(self.store, self.settings)

    def epoch(self):
        with self.store.connect() as c:
            row = c.execute("SELECT epoch,account_key FROM resource_accounts WHERE route='antigravity'").fetchone()
        return tuple(row)

    def cache(self, checked, used=10):
        entry = dict(
            fetchedAt=checked,
            windows=[
                dict(id=window, usedPercent=used, resetsAt=checked + 3600)
                for window in (
                    'agy-gemini-models-5-hour',
                    'agy-gemini-models-weekly',
                    'agy-claude-and-gpt-models-5-hour',
                    'agy-claude-and-gpt-models-weekly',
                )
            ],
        )
        with self.store.connect() as c:
            agy_zerosub_limits(self.store, c, 'antigravity', entry, time.time(), account_key=self.key)

    def test_status_line_cli_and_cache_share_one_account_period(self):
        self.cache(self.now - 900)
        first = self.epoch()
        self.status_line(self.now - 600)
        self.assertTrue(self.poll())
        self.assertEqual(self.epoch(), first)
        self.cache(time.time() + 1)
        self.assertEqual(self.epoch(), first)
        self.assertIsNotNone(first[1])
        rows = self.quota(now=time.time() + 2)
        self.assertEqual({r['source'] for r in rows}, {'antigravity-zerosub'})
        self.assertFalse(any(r['previous_account'] or r['retired'] for r in rows))
        with self.store.connect() as c:
            sources = {
                r[0] for r in c.execute("SELECT DISTINCT source FROM limit_history WHERE bucket='gemini-weekly'")
            }
        self.assertEqual(sources, {'antigravity-zerosub', 'antigravity', 'antigravity-cli'})

    def test_a_cache_failure_after_the_answer_does_not_take_it_back(self):
        self.poll()
        with self.store.connect() as c:
            self.store.source(c, 'antigravity-zerosub', 'error', 'Paseo zerosub 한도 조회 오류', time.time() + 5)
        rows = self.quota(now=time.time() + 6)
        self.assertEqual({r['status'] for r in rows}, {'fresh'})

    def test_a_cache_failure_still_marks_another_paths_value(self):
        self.status_line(self.now)
        with self.store.connect() as c:
            self.store.source(c, 'antigravity', 'ok', '', self.now)
            self.store.source(c, 'antigravity-zerosub', 'error', 'Paseo zerosub 한도 조회 오류', self.now + 5)
        rows = self.quota(now=self.now + 6)
        self.assertEqual({r['status'] for r in rows}, {'error'})

    def test_its_own_failure_marks_its_values(self):
        self.poll()
        with self.store.connect() as c:
            self.store.source(c, 'antigravity-cli', 'error', '계정 한도 조회 실패 (AgyCliFailed)', time.time() + 5)
        rows = self.quota(now=time.time() + 6)
        self.assertEqual({r['status'] for r in rows}, {'error'})


class WiringTests(AgyCliCase):
    def test_poll_limits_asks_after_the_cache_and_skips_an_ended_subscription(self):
        order = []
        with (
            patch('llm_usage.limits.poll_antigravity_zerosub', side_effect=lambda *a, **k: order.append('cache')),
            patch('llm_usage.limits.poll_antigravity_cli', side_effect=lambda *a, **k: order.append('cli')),
            patch('llm_usage.limits.poll_antigravity_app'),
        ):
            limits.poll_limits(self.store, self.settings, include_slow=False, targets=['antigravity'])
            self.assertEqual(order, ['cache', 'cli'])
            with self.store.connect() as c:
                self.store.source(c, 'antigravity-cli', 'ok', 'earlier', self.now)
            ended = dict(self.settings, ended_subscriptions={'antigravity': True})
            limits.poll_limits(self.store, ended, include_slow=False, targets=['antigravity'])
            self.assertEqual(order, ['cache', 'cli'])
        self.assertEqual(self.source()[0], 'ended')
        # Nothing afterwards turns the ended mark into a waiting one.
        self.poll(ended_subscriptions={'antigravity': True})
        self.read.assert_not_called()
        self.assertEqual(self.source()[0], 'ended')


class CommandTests(unittest.TestCase):
    """The real subprocess path, against shell scripts standing in for agy."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def agy(self, body):
        return script(self.root / 'agy', body)

    def test_reads_the_answer_with_updates_off_and_stderr_dropped(self):
        payload = json.dumps(answer())
        binary = self.agy(
            f'[ "$1 $2" = "usage --json" ] || exit 3\n'
            f'[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = "true" ] || exit 4\n'
            f'echo "{EMAIL} noisy log" >&2\n'
            f"cat <<'EOF'\n{payload}\nEOF"
        )
        data = read_agy_cli(binary, cwd=str(self.root))
        self.assertEqual(data['command']['name'], 'usage')

    def test_failures_carry_no_output(self):
        for body in ('echo "Error: Please sign in" >&2; exit 1', 'exit 0', 'echo not-json', 'echo "[1]"; exit 2'):
            with self.subTest(body=body), self.assertRaises(AgyCliFailed) as caught:
                read_agy_cli(self.agy(body))
            self.assertNotIsInstance(caught.exception, AgyCliUnsupported)
            self.assertNotIn('sign in', str(caught.exception))

    def test_a_missing_binary_is_not_a_login_problem(self):
        with self.assertRaises(AgyCliFailed):
            read_agy_cli(str(self.root / 'absent'))

    def test_only_a_model_turn_stops_the_build(self):
        def run(data):
            return read_agy_cli(self.agy(f"cat <<'EOF'\n{json.dumps(data)}\nEOF"))

        for turn in (dict(answer(), num_turns=1), dict(status='SUCCESS', response='usage?', num_turns=2)):
            with self.subTest(turn=turn), self.assertRaises(AgyCliUnsupported):
                run(turn)
        # An error object or another command is a failure to retry, not a reason to stop for good.
        no_command = dict(status='ERROR', num_turns=0)
        other = dict(answer(), command=dict(name='help', data={}))
        for data in (no_command, other, [1]):
            with self.subTest(data=data), self.assertRaises(AgyCliFailed) as caught:
                run(data)
            self.assertNotIsInstance(caught.exception, AgyCliUnsupported)

    def test_an_overstaying_run_is_killed_with_its_helpers(self):
        marker = self.root / 'helper.pid'
        binary = self.agy(f'sleep 30 &\necho $! > {marker}\nsleep 30')
        started = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            read_agy_cli(binary, timeout=0.25)
        self.assertLess(time.monotonic() - started, 10)
        self.assertTrue(self.gone(int(marker.read_text())), 'helper process survived the timeout')

    def alive(self, pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        # A killed child of this test process stays as a zombie until it is reaped elsewhere.
        try:
            return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0] != 'Z'
        except OSError:
            return False

    def gone(self, pid):
        for _ in range(100):
            if not self.alive(pid):
                return True
            time.sleep(0.02)
        return False

    def test_a_helper_that_left_the_group_cannot_hold_the_collector(self):
        marker = self.root / 'helper.pid'
        binary = self.agy(f'setsid sleep 20 &\necho $! > {marker}\nsleep 30')
        started = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            read_agy_cli(binary, timeout=0.25)
        self.assertLess(time.monotonic() - started, 5)
        os.kill(int(marker.read_text()), 9)

    def test_a_helper_holding_stdout_does_not_delay_the_answer(self):
        marker = self.root / 'helper.pid'
        payload = json.dumps(answer())
        binary = self.agy(f"sleep 20 &\necho $! > {marker}\ncat <<'EOF'\n{payload}\nEOF")
        started = time.monotonic()
        data = read_agy_cli(binary, timeout=10)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(data['command']['name'], 'usage')
        # Nothing of the run's own group is left behind after a normal exit either.
        self.assertTrue(self.gone(int(marker.read_text())))

    def test_version_is_parsed_or_missing(self):
        self.assertEqual(agy_cli_version(self.agy('echo 1.5.29')), (1, 5, 29))
        self.assertEqual(agy_cli_version(self.agy('echo "agy version 2.0.1 (abc)"')), (2, 0, 1))
        self.assertIsNone(agy_cli_version(self.agy('echo unknown')))
        self.assertIsNone(agy_cli_version(self.agy('echo 1.5.29; exit 1')))
        self.assertIsNone(agy_cli_version(str(self.root / 'absent')))

    def test_module_names_the_oldest_version_read(self):
        self.assertEqual(provider.AGY_CLI_MIN_VERSION, (1, 5, 28))


if __name__ == '__main__':
    unittest.main()
