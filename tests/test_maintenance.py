"""The collector owns writes and remains responsive during daily maintenance."""

from concurrent.futures import CancelledError, ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from llm_usage import collect, reconcile_job
from llm_usage.maintenance import DailyJobs
from llm_usage.store import Store
from llm_usage.verify import VERIFY_FORMAT, reconcile


def measure_loop(store, duration):
    """Advance only the simulated collector clock. Hold the verification worker open."""
    clock = [200_000.0]
    origin = clock[0]
    cfg = dict(database=store.path, sources=[], homes=[])
    verified = reconcile(store.path, cfg)
    with store.connect() as c:
        store.save_state(c, 'backup', dict(ts=origin, ok=True))
        store.save_state(c, 'normalized_version', 4)
    started = threading.Event()
    release = threading.Event()
    status = []
    local = []
    watchdog = []

    def checking(*args, **kwargs):
        started.set()
        if not release.wait(20):
            raise TimeoutError
        return verified

    def record_local(*args):
        local.append(clock[0])
        return clock[0]

    def tick(seconds):
        if not started.wait(3):
            raise AssertionError('verification did not start')
        if clock[0] == origin:
            with store.connect() as c:
                store.save_state(c, 'refresh_requested', origin + 1)
                store.save_state(c, 'refresh_request_id', 1)
                store.save_state(c, 'refresh_targets', ['local'])
        if clock[0] - origin >= duration:
            release.set()
            raise StopIteration
        clock[0] += seconds

    with (
        patch('llm_usage.collect.time.time', side_effect=lambda: clock[0]),
        patch('llm_usage.collect.time.sleep', side_effect=tick),
        patch('llm_usage.collect.sd_notify', side_effect=lambda _: watchdog.append(threading.get_ident())),
        patch('llm_usage.collect.collect_status', side_effect=lambda *_: status.append(clock[0])),
        patch('llm_usage.collect._run_local_pass', side_effect=record_local),
        patch('llm_usage.collect._run_limits_pass', return_value=(False, True)),
        patch('llm_usage.claude_attribution.refresh'),
        patch('llm_usage.reconcile_job.run_reconcile', side_effect=checking) as verify,
    ):
        try:
            collect.run(cfg)
        except StopIteration:
            pass
        finally:
            release.set()
    with store.connect() as c:
        return dict(
            simulated_reconciliation_seconds=duration,
            status_poll_gap=max(b - a for a, b in zip(status, status[1:])),
            time_to_local=local[1] - (origin + 1),
            completed=store.state(c, 'refresh_completed_id'),
            checks=verify.call_count,
            verified=store.state(c, 'verify')['ok'],
            main_watchdog_only=set(watchdog) == {threading.get_ident()},
        )


class MaintenanceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / 'usage.db')
        self.cfg = dict(database=self.store.path, sources=[], homes=[])

    def test_manual_and_status_poll_continue_during_a_ten_minute_check(self):
        stats = measure_loop(self.store, 600)
        self.assertLessEqual(stats['status_poll_gap'], 5)
        self.assertLessEqual(stats['time_to_local'], 10)
        self.assertEqual((stats['completed'], stats['checks']), (1, 1))
        self.assertTrue(stats['verified'])
        self.assertTrue(stats['main_watchdog_only'])

    def test_same_jobs_do_not_overlap_and_old_backup_does_not_replace_a_newer_result(self):
        release = threading.Event()
        started = threading.Event()
        old = dict(ts=200001, ok=True, file='old')
        newer = dict(ts=200002, ok=True, file='new')
        checked = reconcile(self.store.path, self.cfg)

        def backup(path):
            started.set()
            if not release.wait(5):
                raise TimeoutError
            return old

        with (
            patch('llm_usage.backup.backup_now', side_effect=backup) as backup_call,
            patch('llm_usage.reconcile_job.run_reconcile', return_value=checked) as verify,
            DailyJobs(self.store, self.cfg, collect.due) as jobs,
        ):
            try:
                jobs.tick(200000, self.cfg)
                self.assertTrue(started.wait(3))
                jobs.tick(200001, self.cfg)
                with self.store.connect() as c:
                    self.store.save_state(c, 'backup', newer)
                verify.assert_not_called()
            finally:
                release.set()
            jobs.pending['verify'].result(timeout=5)
            jobs.tick(200003, self.cfg)
            self.assertFalse(jobs.pending)
            verify.assert_called_once()
            backup_call.assert_called_once()
        with self.store.connect() as c:
            self.assertEqual(self.store.state(c, 'backup'), newer)

    def test_rollup_repair_and_outcome_publication_are_owned_by_the_main_loop(self):
        verified = reconcile(self.store.path, self.cfg)
        verified['codex']['mismatch_samples'] = ['private']
        threads = []

        def rebuild():
            threads.append(threading.get_ident())
            raise RuntimeError('private')

        with (
            patch.object(self.store, 'rollup_matches', return_value=False),
            patch.object(self.store, 'rebuild_rollup', side_effect=rebuild),
            patch('llm_usage.reconcile_job.run_reconcile', return_value=verified),
            patch('llm_usage.backup.backup_now', return_value=dict(ts=200000, ok=True)),
            DailyJobs(self.store, self.cfg, collect.due) as jobs,
        ):
            jobs.tick(200000, self.cfg)
            if 'verify' in jobs.pending:
                jobs.pending['verify'].result(timeout=5)
                jobs.tick(200001, self.cfg)
        self.assertEqual(threads, [threading.get_ident()])
        with self.store.connect() as c:
            outcome = self.store.state(c, 'verify')
        self.assertFalse(outcome['ok'])
        self.assertEqual(outcome['format'], VERIFY_FORMAT)
        self.assertEqual(outcome['error'], 'RuntimeError')
        self.assertNotIn('private', str(outcome))

    def test_cancel_reaps_child_and_closes_pipes(self):
        cancel = threading.Event()
        started = threading.Event()
        children = []
        popen = subprocess.Popen

        def spawn(*args, **kwargs):
            children.append(popen(*args, **kwargs))
            started.set()
            return children[-1]

        with ThreadPoolExecutor(1) as pool, patch('subprocess.Popen', side_effect=spawn):
            check = pool.submit(
                reconcile_job.run_reconcile,
                self.store.path,
                self.cfg,
                cancel=cancel,
                poll=0.05,
                command=[sys.executable, '-c', 'import time;time.sleep(60)'],
            )
            self.assertTrue(started.wait(3))
            cancel.set()
            with self.assertRaises(CancelledError):
                check.result(timeout=5)
            with self.assertRaises(CancelledError):
                reconcile_job.run_reconcile(self.store.path, self.cfg, cancel=cancel)
        self.assertEqual(len(children), 1)
        self.assertIsNotNone(children[0].poll())
        self.assertTrue(children[0].stdin.closed and children[0].stdout.closed)

    def test_cancel_does_not_publish_a_failure_or_drop_the_last_completed_result(self):
        started = threading.Event()

        def check(*args, cancel, **kwargs):
            started.set()
            if not cancel.wait(5):
                raise TimeoutError
            raise CancelledError

        old = dict(ts=1, ok=True, format=VERIFY_FORMAT)
        with self.store.connect() as c:
            self.store.save_state(c, 'verify', old)
            self.store.save_state(c, 'backup', dict(ts=200000, ok=True))
        with (
            patch('llm_usage.reconcile_job.run_reconcile', side_effect=check),
            DailyJobs(self.store, self.cfg, collect.due) as jobs,
        ):
            jobs.tick(200000, self.cfg)
            self.assertTrue(started.wait(3))
        with self.store.connect() as c:
            self.assertEqual(self.store.state(c, 'verify'), old)

    def test_completed_manual_backup_is_not_scheduled_again_from_an_old_request_id(self):
        release = threading.Event()

        def backup(*args, **kwargs):
            if not release.wait(5):
                raise TimeoutError
            return dict(ts=200001, ok=True)

        with self.store.connect() as c:
            self.store.save_state(c, 'backup_request_id', 1)
        with (
            patch('llm_usage.maintenance.run_backup', side_effect=backup) as run,
            patch('llm_usage.maintenance.prune_stale_file_state'),
            DailyJobs(self.store, self.cfg, lambda *_: False) as jobs,
        ):
            try:
                jobs.tick(200000, self.cfg)
                self.assertIn('backup', jobs.pending)
            finally:
                release.set()
            jobs.pending['backup'].result(timeout=5)
            jobs.tick(200001, self.cfg)
            self.assertNotIn('backup', jobs.pending)
            jobs.tick(200002, self.cfg)
            run.assert_called_once()
            with self.store.connect() as c:
                self.assertEqual(self.store.state(c, 'backup_completed_id'), 1)

    def test_manual_backup_queues_async_202_when_collector_holds_lock_and_daily_jobs_completes_it(self):
        import fcntl
        import os

        from llm_usage.diagnostics import system_diagnostics, trigger_manual_backup

        lock_path = Path(self.store.path).parent / 'collector.lock'
        # Hold collector.lock from a child process so flock reports another process owns it.
        holder = subprocess.Popen(
            [
                sys.executable,
                '-c',
                'import fcntl, sys, time; f=open(sys.argv[1],"a+b"); fcntl.flock(f, fcntl.LOCK_EX); '
                'print("ready", flush=True); sys.stdin.read()',
                str(lock_path),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), 'ready')
            res, wait_s = trigger_manual_backup(self.store)
            self.assertEqual(wait_s, 0)
            self.assertTrue(res['accepted'])
            req_id = res['request_id']
            self.assertEqual(req_id, 1)
            # Duplicate call while pending coalesces onto the same request ID.
            res2, wait_s2 = trigger_manual_backup(self.store)
            self.assertEqual((wait_s2, res2['request_id']), (0, req_id))
            # DailyJobs picks up the manual backup request and runs it in an isolated child process.
            with DailyJobs(self.store, self.cfg, lambda *_: False) as jobs:
                jobs.tick(200000, self.cfg)
                self.assertIn('backup', jobs.pending)
                jobs.pending['backup'].result(timeout=30)
                jobs.tick(200001, self.cfg)
            diag = system_diagnostics(self.store)
            self.assertEqual(diag['backups']['completed_id'], req_id)
            self.assertTrue(diag['backups']['latest']['ok'])
            self.assertTrue(diag['backups']['latest']['file'].endswith('.db.zst'))
        finally:
            holder.stdin.close()
            holder.terminate()
            holder.wait(timeout=5)
            holder.stdout.close()
            os.unlink(lock_path)
            _ = fcntl
