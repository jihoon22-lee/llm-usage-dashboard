"""Service start, the daily check in its own process, and failure reporting."""

import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import urllib.error

from llm_usage import collect
from llm_usage.reconcile_job import ReconcileFailed, exit_text, run_reconcile
from llm_usage.store import Store
from llm_usage.util import error_kind
from llm_usage.verify import reconcile


class StartTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'usage.db'
        Store(self.path)

    def test_a_current_database_opens_while_another_process_holds_the_write_lock(self):
        writer = sqlite3.connect(self.path)
        self.addCleanup(writer.close)
        writer.execute('BEGIN IMMEDIATE')
        writer.execute("INSERT INTO state VALUES ('busy', '1')")
        # A start that needed the lock would fail after this short wait instead of 90 s.
        with patch.object(Store, 'INIT_TIMEOUT', 0.2):
            Store(self.path)
        writer.rollback()

    def test_an_old_rollup_version_is_rebuilt_at_start(self):
        from contextlib import closing

        with closing(sqlite3.connect(self.path)) as c, c:
            c.execute("UPDATE state SET data='3' WHERE key='rollup_version'")
        store = Store(self.path)
        with store.connect() as c:
            self.assertEqual(store.state(c, 'rollup_version'), 4)

    def test_the_collector_rebuilds_the_rollup_only_when_it_drifted(self):
        store = Store(self.path)
        with store.connect() as c:
            store.event(c, 'e1', 1000, 'OpenAI', 'codex', 'gpt-test', dict(uncached_input=5, output=1))
        settings = {'database': str(self.path), 'sources': [], 'homes': []}
        for drift in (False, True):
            if drift:
                with store.connect() as c:
                    c.execute('UPDATE usage_hourly SET output=output+1')
            with (
                self.subTest(drift=drift),
                patch.object(Store, 'rebuild_rollup', autospec=True, side_effect=Store.rebuild_rollup) as rebuild,
                # The start is over once the loop begins.
                patch('llm_usage.collect.collect_status', side_effect=StopIteration),
                patch('llm_usage.collect.faulthandler.enable'),
            ):
                with self.assertRaises(StopIteration):
                    collect.run(settings)
            self.assertEqual(rebuild.call_count, int(drift))
        self.assertTrue(store.rollup_matches())


class IsolatedCheckTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / 'usage.db')
        self.cfg = {'homes': [], 'sources': []}

    def test_the_child_returns_what_the_check_returns_in_process(self):
        with self.store.connect() as c:
            sid = self.store.codex_point(
                c,
                's',
                1000,
                'OpenAI',
                'codex',
                'gpt-test',
                dict(input_tokens=100, output_tokens=10),
                dict(input_tokens=100, output_tokens=10),
            )
            self.store.rebuild_codex(c, sid)
        expected = json.loads(json.dumps(reconcile(self.store.path, self.cfg)))
        self.assertEqual(run_reconcile(self.store.path, self.cfg, poll=0.2), expected)

    def test_an_error_in_the_check_is_named_without_its_message(self):
        missing = Path(self.tmp.name) / 'missing' / 'usage.db'
        with self.assertRaises(ReconcileFailed) as raised:
            run_reconcile(missing, self.cfg, poll=0.2)
        self.assertNotIn(str(missing), str(raised.exception))
        self.assertRegex(str(raised.exception), r'^[A-Za-z]+(Error|Exception)')

    def test_a_hung_child_is_stopped_while_the_parent_keeps_pinging(self):
        pings = []
        command = [sys.executable, '-c', 'import time; time.sleep(60)']
        started = time.monotonic()
        with self.assertRaises(ReconcileFailed) as raised:
            run_reconcile(
                self.store.path, self.cfg, timeout=0.35, poll=0.08, ping=lambda: pings.append(1), command=command
            )
        self.assertEqual(str(raised.exception), 'TimeoutError')
        self.assertLess(time.monotonic() - started, 15)
        self.assertGreaterEqual(len(pings), 3)

    def test_a_failing_keep_alive_does_not_stop_the_check(self):
        def ping():
            raise sqlite3.OperationalError('database is locked')

        command = [
            sys.executable,
            '-c',
            'import time, json, sys; sys.stdin.read(); time.sleep(0.2); print(json.dumps({"ok": 1}))',
        ]
        self.assertEqual(run_reconcile(self.store.path, self.cfg, poll=0.05, ping=ping, command=command), {'ok': 1})

    def test_a_child_that_dies_is_reported_by_how_it_ended(self):
        for code, text in (('import os; os.abort()', 'signal SIGABRT'), ('import sys; sys.exit(3)', 'exit 3')):
            with self.subTest(text=text), self.assertRaises(ReconcileFailed) as raised:
                run_reconcile(self.store.path, self.cfg, poll=0.2, command=[sys.executable, '-c', code])
            self.assertEqual(str(raised.exception), text)
        self.assertEqual(exit_text(-9), 'signal SIGKILL')

    def test_the_child_does_not_inherit_the_systemd_notification_socket(self):
        command = [
            sys.executable,
            '-c',
            'import json, os, sys; sys.stdin.read(); print(json.dumps({k: k in os.environ for k in ("NOTIFY_SOCKET", "WATCHDOG_USEC", "HOME")}))',
        ]
        with patch.dict(os.environ, {'NOTIFY_SOCKET': '/run/x', 'WATCHDOG_USEC': '1', 'HOME': '/tmp'}):
            seen = run_reconcile(self.store.path, self.cfg, poll=0.2, command=command)
        self.assertEqual(seen, {'NOTIFY_SOCKET': False, 'WATCHDOG_USEC': False, 'HOME': True})

    def test_the_loop_records_a_stopped_check(self):
        clock = [200000.0]
        checking = threading.Event()
        with self.store.connect() as c:
            self.store.save_state(c, 'normalized_version', 4)

        def fail_check(*args, **kwargs):
            checking.set()
            raise ReconcileFailed('TimeoutError')

        def sleep(_):
            # The backup shares the worker. Stop only once verification has
            # started, otherwise shutdown can legitimately cancel the queued job.
            self.assertTrue(checking.wait(5), 'verification did not start')
            raise StopIteration

        with (
            patch('llm_usage.collect.collect_status'),
            patch('llm_usage.collect.poll_limits'),
            patch('llm_usage.collect.poll_provider_status'),
            patch('llm_usage.collect.collect_local'),
            patch('llm_usage.collect.faulthandler.enable'),
            patch('llm_usage.backup.backup_now', return_value=dict(ts=clock[0], ok=True)),
            patch('llm_usage.reconcile_job.run_reconcile', side_effect=fail_check),
            patch('llm_usage.collect.time.time', side_effect=lambda: clock[0]),
            patch('llm_usage.collect.time.sleep', side_effect=sleep),
        ):
            with self.assertRaises(StopIteration):
                collect.run({'database': self.store.path})
        with self.store.connect() as c:
            verify = self.store.state(c, 'verify')
        self.assertEqual((verify['ok'], verify['error']), (False, 'TimeoutError'))

    def test_keep_alive_refreshes_the_heartbeat_and_keeps_its_status(self):
        with self.store.connect() as c:
            self.store.save_state(c, 'collector', dict(status='collecting', started=5, checked=5))
        with patch('llm_usage.collect.sd_notify') as notify:
            collect.keep_alive(self.store)
        notify.assert_called_once_with('WATCHDOG=1')
        with self.store.connect() as c:
            state = self.store.state(c, 'collector')
        self.assertEqual((state['status'], state['started']), ('collecting', 5))
        self.assertGreater(state['checked'], 5)

    def test_the_stack_dump_is_armed_only_under_the_systemd_watchdog(self):
        with patch('llm_usage.collect.faulthandler.dump_traceback_later') as arm:
            with patch.dict(os.environ, {'WATCHDOG_USEC': '1800000000'}):
                collect.arm_stack_dump()
            arm.assert_called_once_with(1200.0, exit=False)
            arm.reset_mock()
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop('WATCHDOG_USEC', None)
                collect.arm_stack_dump()
            arm.assert_not_called()


class FailureReportTests(unittest.TestCase):
    def test_error_kind_names_the_status_cause_or_errno_but_never_the_message(self):
        http = urllib.error.HTTPError('https://secret.example/x?token=1', 429, 'Too Many', {}, None)
        self.addCleanup(http.close)
        cases = [
            (http, 'HTTPError 429'),
            (urllib.error.URLError(TimeoutError('timed out')), 'URLError(TimeoutError)'),
            (urllib.error.URLError('unknown url type: secret'), 'URLError'),
            (PermissionError(13, 'denied', '/home/user/.claude/.credentials.json'), 'PermissionError(EACCES)'),
            (PermissionError('native authentication required'), 'PermissionError'),
            (ValueError('/home/user/private'), 'ValueError'),
        ]
        for exc, kind in cases:
            with self.subTest(kind=kind):
                self.assertEqual(error_kind(exc), kind)


class InterruptionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / 'usage.db')

    def rows(self, name):
        with self.store.connect() as c:
            return [
                tuple(r)
                for r in c.execute(
                    'SELECT checked,status FROM quota_interruptions WHERE source=? ORDER BY checked', (name,)
                )
            ]

    def test_a_source_that_stays_unavailable_is_marked_once(self):
        with self.store.connect() as c:
            for t in (100, 400, 700):
                self.store.source(c, 'antigravity-app', 'unavailable', 'not running', t)
        self.assertEqual(self.rows('antigravity-app'), [(100, 'unavailable')])

    def test_a_reading_in_between_lets_the_next_failure_break_the_interval_again(self):
        now = time.time()
        with self.store.connect() as c:
            self.store.source(c, 'antigravity-app', 'unavailable', 'x', now - 900)
            self.store.limit(c, 'antigravity', 'gemini-5h', 80, None, now - 600, 'antigravity-app')
            self.store.source(c, 'antigravity-app', 'ok', '', now - 600)
            self.store.source(c, 'antigravity-app', 'unavailable', 'x', now - 300)
            self.store.source(c, 'antigravity-app', 'unavailable', 'x', now - 200)
        self.assertEqual(self.rows('antigravity-app'), [(now - 900, 'unavailable'), (now - 300, 'unavailable')])

    def test_every_error_is_still_recorded(self):
        with self.store.connect() as c:
            for t in (100, 400):
                self.store.source(c, 'claude-oauth', 'error', 'HTTP 500', t)
            self.store.source(c, 'claude-oauth', 'unavailable', 'x', 700)
            self.store.source(c, 'claude-oauth', 'unavailable', 'x', 800)
        self.assertEqual(self.rows('claude-oauth'), [(100, 'error'), (400, 'error'), (700, 'unavailable')])


if __name__ == '__main__':
    unittest.main()
