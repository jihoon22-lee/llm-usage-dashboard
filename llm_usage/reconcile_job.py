"""The collector's daily source reconciliation, run in a process of its own.

The check reads every record file again and holds a few hundred MB while it runs. In a
child process that memory is returned to the system when it ends, a read that hangs (a
Windows home behind the WSL file bridge) can be stopped, and the collector keeps
answering the systemd watchdog and writing its heartbeat in the meantime.

`python -m llm_usage.reconcile_job` reads {"database": ..., "settings": {...}} on stdin
and writes the result as JSON on stdout. The settings travel on stdin because they hold
secrets that must not appear in a process list.
"""

from typing import Any

from concurrent.futures import CancelledError
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

# Far above a normal run (a few minutes); a stopped check is retried an hour later.
TIMEOUT = 20 * 60
# How often the waiting collector answers the watchdog and refreshes its heartbeat.
POLL_SECONDS = 30
# Only the collector itself speaks to systemd.
SYSTEMD_KEYS = ('NOTIFY_SOCKET', 'WATCHDOG_USEC', 'WATCHDOG_PID')


class ReconcileFailed(RuntimeError):
    """The check ended without a result. str() is what the status page shows: the
    check's own error type, a timeout, or how the process ended; never a path or message."""


def run_reconcile(
    database: Any,
    settings: Any,
    *,
    timeout: Any = TIMEOUT,
    ping: Any = None,
    poll: Any = POLL_SECONDS,
    command: Any = None,
    cancel: Any = None,
) -> Any:
    """reconcile(database, settings) in a child process; returns its result.

    ping() is called about every `poll` seconds while the child runs. A child still
    running after `timeout` seconds is stopped with SIGABRT first, so that its
    faulthandler prints where it was."""
    if cancel is not None and cancel.is_set():
        raise CancelledError
    payload = json.dumps(dict(database=str(database), settings=settings), default=str).encode()
    process = subprocess.Popen(
        command or [sys.executable, '-m', 'llm_usage.reconcile_job'],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        # The package this collector runs from, not another release or checkout.
        cwd=Path(__file__).resolve().parents[1],
        env={k: v for k, v in os.environ.items() if k not in SYSTEMD_KEYS},
    )
    deadline = time.monotonic() + timeout
    data: bytes | None = payload
    try:
        while True:
            if cancel is not None and cancel.is_set():
                raise CancelledError
            try:
                timeout_left = max(0, deadline - time.monotonic())
                out, _ = process.communicate(data, timeout=min(timeout_left, poll))
                break
            except subprocess.TimeoutExpired:
                data = None  # sent once; a retry keeps reading what the child writes
                if time.monotonic() >= deadline:
                    raise ReconcileFailed('TimeoutError') from None
                if ping:
                    try:
                        ping()
                    except Exception as exc:  # a missed heartbeat must not stop the check
                        from .util import log_exception

                        log_exception('reconcile keep-alive', exc)
    finally:
        stop(process, cancelled=cancel is not None and cancel.is_set())
    if process.returncode:
        reported = _decode(out)
        if isinstance(reported, dict) and isinstance(reported.get('error'), str):
            raise ReconcileFailed(reported['error'][:200])
        raise ReconcileFailed(exit_text(process.returncode))
    result = _decode(out)
    if not isinstance(result, dict):
        raise ReconcileFailed('ValueError')
    return result


def stop(process: Any, *, cancelled: bool = False) -> None:
    """End a child that is still running (SIGABRT, then SIGKILL) and close its pipes."""
    if process.poll() is None:
        try:
            process.send_signal(signal.SIGTERM if cancelled else signal.SIGABRT)
            process.wait(2 if cancelled else 10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    for pipe in (process.stdin, process.stdout):
        if pipe is not None:
            pipe.close()


def exit_text(code: Any) -> Any:
    if code < 0:
        try:
            return 'signal ' + signal.Signals(-code).name
        except ValueError:
            return f'signal {-code}'
    return f'exit {code}'


def _decode(out: Any) -> Any:
    try:
        return json.loads(out or b'null')
    except ValueError:
        return None


def main() -> None:
    import faulthandler

    # SIGABRT from the parent (a hang) or a crash prints every thread's stack to stderr,
    # which the service shares with the collector.
    faulthandler.enable()
    try:
        request = json.load(sys.stdin)
        from .verify import reconcile

        result = reconcile(request['database'], request['settings'])
    except Exception as exc:
        from .backup import error_text
        from .util import log_exception

        log_exception('daily reconcile', exc)
        json.dump(dict(error=error_text(exc)), sys.stdout)
        sys.stdout.flush()
        sys.exit(1)
    json.dump(result, sys.stdout)
    sys.stdout.flush()


if __name__ == '__main__':
    main()
