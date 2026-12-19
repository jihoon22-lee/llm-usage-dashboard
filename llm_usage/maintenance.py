"""Schedule one backup or reconciliation at a time without holding up collection."""

from concurrent.futures import CancelledError, Future, ThreadPoolExecutor, wait
import threading
import time
from typing import Any

from .backup import error_text, save_result
from .collect_sources import prune_stale_file_state
from .reconcile_job import ReconcileFailed
from .util import LOGGER, log_exception
from .verify import VERIFY_FORMAT, failed


def _verify(store: Any, settings: dict, cancel: threading.Event) -> dict:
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
    def __init__(self, store: Any, settings: dict, due: Any) -> None:
        self.store = store
        self.settings = settings
        self.due = due
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='daily')
        self.cancel = threading.Event()
        self.pending: dict[str, Future] = {}
        self.last: dict[str, dict] = {}

    def __enter__(self) -> 'DailyJobs':
        return self

    def __exit__(self, *args: Any) -> None:
        self.cancel.set()
        self.pool.shutdown(wait=True, cancel_futures=True)
        self._finish(self.settings)

    def _run(self, name: str) -> dict:
        if self.cancel.is_set():
            raise CancelledError
        try:
            if name == 'backup':
                from .backup import backup_now

                return backup_now(self.settings['database'])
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
            outcome = dict(ts=time.time(), ok=False, error=error)
            if name == 'verify':
                outcome['format'] = VERIFY_FORMAT
            return outcome

    def _finish(self, current_settings: dict) -> None:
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
            with self.store.connect() as c:
                if name == 'backup':
                    outcome = save_result(self.store, c, outcome)
                    c.execute('PRAGMA optimize')
                else:
                    self.store.save_state(c, name, outcome)
            self.last[name] = outcome
            if name == 'backup' and not self.cancel.is_set():
                prune_stale_file_state(self.store, current_settings)

    def tick(self, now: float, current_settings: dict) -> None:
        if not self.last:
            with self.store.connect() as c:
                self.last = {name: self.store.state(c, name, {}) or {} for name in ('backup', 'verify')}
            if self.last['verify'].get('format') != VERIFY_FORMAT:
                self.last['verify'] = {}
        self._finish(current_settings)
        launched = []
        for name, previous in self.last.items():
            if name not in self.pending and self.due(previous.get('ts', 0), previous.get('ok', True), now):
                self.pending[name] = self.pool.submit(self._run, name)
                launched.append(self.pending[name])
        if launched:
            # Pick up immediate failures before sleeping. Slow jobs are polled
            # on subsequent iterations without waiting again.
            wait(launched, timeout=0.025)
            self._finish(current_settings)
