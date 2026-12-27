"""Schedule one backup or reconciliation at a time without holding up collection."""

from __future__ import annotations

from concurrent.futures import CancelledError, Future, ThreadPoolExecutor, wait
import threading
import time
from typing import Any

from .backup import error_text, run_backup, save_result
from .collect_sources import prune_stale_file_state
from .db.migrations import storage_compaction_pending
from .reconcile_job import ReconcileFailed
from .util import LOGGER, log_exception
from .verify import VERIFY_FORMAT, failed


def _verify(store: Any, settings: dict[str, Any], cancel: threading.Event) -> dict[str, Any]:
    from .reconcile_job import run_reconcile

    result = run_reconcile(settings['database'], settings, cancel=cancel, poll=0.5)
    sections = {
        section: {k: v for k, v in counts.items() if k != 'mismatch_samples'} for section, counts in result.items()
    }
    # rollup_matches opens its own read transaction. Only the main loop may
    # rebuild the rollup or publish a result.
    matches = store.rollup_matches()
    return dict(
        ts=time.time(),
        format=VERIFY_FORMAT,
        ok=not failed(result) and matches,
        rollup=dict(matches=matches),
        **sections,
    )


class DailyJobs:
    def __init__(self, store: Any, settings: dict[str, Any], due: Any) -> None:
        self.store = store
        self.settings = settings
        self.due = due
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='daily')
        self.cancel = threading.Event()
        self.pending: dict[str, Future[dict[str, Any]]] = {}
        self.last: dict[str, dict[str, Any]] = {}
        self._backup_request_id: int = 0
        self._compact_done: bool = False

    def __enter__(self) -> DailyJobs:
        return self

    def __exit__(self, *args: Any) -> None:
        self.cancel.set()
        self.pool.shutdown(wait=True, cancel_futures=True)
        self._finish(self.settings)

    def _run(self, name: str) -> dict[str, Any]:
        if self.cancel.is_set():
            raise CancelledError
        try:
            if name == 'backup':
                return run_backup(self.settings['database'], cancel=self.cancel)
            if name == 'compact':
                return self.store.compact_storage()
            return _verify(self.store, self.settings, self.cancel)
        except CancelledError:
            raise
        except Exception as exc:
            if isinstance(exc, ReconcileFailed):
                LOGGER.warning('daily reconcile failed: %s', exc)
                error = str(exc)
            else:
                log_exception('daily ' + name, exc)
                error = error_text(exc)
            outcome: dict[str, Any] = dict(ts=time.time(), ok=False, error=error)
            if name == 'verify':
                outcome['format'] = VERIFY_FORMAT
            return outcome

    def _finish(self, current_settings: dict[str, Any]) -> None:
        for name, task in list(self.pending.items()):
            if not task.done():
                continue
            del self.pending[name]
            try:
                outcome = task.result()
            except CancelledError:
                continue
            if (outcome.get('rollup') or {}).get('matches') is False:
                try:
                    self.store.rebuild_rollup()
                except Exception as exc:
                    log_exception('daily rollup rebuild', exc)
                    outcome['error'] = error_text(exc)
            if name == 'compact':
                if outcome.get('ok', True):
                    self._compact_done = True
                continue
            with self.store.connect() as c:
                if name == 'backup':
                    outcome = save_result(self.store, c, outcome)
                    if self._backup_request_id:
                        done_id = self.store.state(c, 'backup_completed_id', 0) or 0
                        if self._backup_request_id > done_id:
                            self.store.save_state(c, 'backup_completed_id', self._backup_request_id)
                        self.store.save_state(c, 'manual_backup_at', time.time())
                        self._backup_request_id = 0
                    c.execute('PRAGMA optimize')
                else:
                    self.store.save_state(c, name, outcome)
            self.last[name] = outcome
            if name == 'backup' and not self.cancel.is_set():
                prune_stale_file_state(self.store, current_settings)

    def tick(self, now: float, current_settings: dict[str, Any]) -> None:
        # Publish completed requests before deciding which IDs are still pending.
        self._finish(current_settings)
        manual_backup_id = 0
        compact_needed = False
        with self.store.connect() as c:
            if not self.last:
                self.last = {name: self.store.state(c, name, {}) or {} for name in ('backup', 'verify')}
                if self.last['verify'].get('format') != VERIFY_FORMAT:
                    self.last['verify'] = {}
            req_id = self.store.state(c, 'backup_request_id', 0) or 0
            done_id = self.store.state(c, 'backup_completed_id', 0) or 0
            if req_id > done_id:
                manual_backup_id = req_id
            if not self._compact_done and 'compact' not in self.pending:
                compact_needed = storage_compaction_pending(c)
                if not compact_needed:
                    self._compact_done = True
        launched = []
        if manual_backup_id and 'backup' not in self.pending:
            self._backup_request_id = manual_backup_id
            self.pending['backup'] = self.pool.submit(self._run, 'backup')
            launched.append(self.pending['backup'])
        if compact_needed and 'compact' not in self.pending:
            self.pending['compact'] = self.pool.submit(self._run, 'compact')
            launched.append(self.pending['compact'])
        for name, previous in self.last.items():
            if name not in self.pending and self.due(previous.get('ts', 0), previous.get('ok', True), now):
                self.pending[name] = self.pool.submit(self._run, name)
                launched.append(self.pending[name])
        if launched:
            # Pick up immediate failures before sleeping. Slow jobs are polled
            # on subsequent iterations without waiting again.
            wait(launched, timeout=0.025)
            self._finish(current_settings)
