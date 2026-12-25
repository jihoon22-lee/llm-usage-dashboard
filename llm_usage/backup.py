"""Daily online backup of the usage database and editable config files.

Runs inside the collector's DailyJobs worker (in an isolated child process so
VACUUM INTO page cache is immediately returned to the OS); writes go to the data
directory which is the service's only ReadWritePaths location. VACUUM INTO reads
one consistent snapshot and does not block WAL writers. Backups are compressed
with zstd (level 3: ~10x faster and smaller than gzip-9) while listing, pruning,
and recovery helpers continue to recognise legacy .db.gz files. A single relative
link publishes the complete set.
"""

from __future__ import annotations

from concurrent.futures import CancelledError
from contextlib import closing, suppress
from datetime import datetime
import fcntl
import gzip
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any

if sys.version_info >= (3, 14):
    from compression import zstd as _zstd
else:
    from backports import zstd as _zstd

from .store import KST

KEEP_DAILY = 7
KEEP_WEEKLY = 4  # additionally retain Monday snapshots for this many weeks
BACKUP_SUFFIX = '.db.zst'
LEGACY_SUFFIX = '.db.gz'
BACKUP_SUFFIXES = (BACKUP_SUFFIX, LEGACY_SUFFIX)
ZSTD_LEVEL = 3
BACKUP_TIMEOUT = 15 * 60
SYSTEMD_KEYS = ('NOTIFY_SOCKET', 'WATCHDOG_USEC', 'WATCHDOG_PID')


class BackupCheckFailed(RuntimeError):
    pass


def error_text(exc: BaseException) -> str:
    """What failed, as the status page may show it: the error's type and, for a file
    error, the system's reason. The message itself can carry paths and is left out."""
    if isinstance(exc, OSError) and exc.strerror:
        return f'{type(exc).__name__}: {exc.strerror}'
    return type(exc).__name__


def save_result(store: Any, c: sqlite3.Connection, result: dict[str, Any]) -> dict[str, Any]:
    """A newer manual backup can finish before the daily result is collected."""
    c.execute('BEGIN IMMEDIATE')
    previous = store.state(c, 'backup') or {}
    if previous.get('ts', 0) > result['ts']:
        return previous
    store.save_state(c, 'backup', result)
    return result


def backup_stamp(name: str) -> str | None:
    """Extract YYYYMMDD stamp from a usage-YYYYMMDD.db.(zst|gz) filename."""
    match = re.fullmatch(r'usage-(\d{8})\.db\.(?:zst|gz)', name)
    return match[1] if match else None


def list_backups(backups: Path) -> list[Path]:
    """Return existing daily/manual backup archives (.db.zst and legacy .db.gz), newest first."""
    if not backups.is_dir():
        return []
    found: dict[str, Path] = {}
    for suffix in (LEGACY_SUFFIX, BACKUP_SUFFIX):
        for entry in sorted(backups.glob(f'usage-*{suffix}')):
            if not entry.is_file():
                continue
            stamp = backup_stamp(entry.name)
            key = stamp or entry.name
            # Prefer .db.zst if both formats ever exist for the same day.
            if key not in found or suffix == BACKUP_SUFFIX:
                found[key] = entry
    return sorted(found.values(), key=lambda p: p.name, reverse=True)


def decompress_backup(src: Path, dst: Path) -> None:
    """Decompress either a .db.zst or legacy .db.gz backup archive to dst."""
    opener = _zstd.open if src.name.endswith('.zst') else gzip.open
    with opener(src, 'rb') as inp, dst.open('wb') as out:
        shutil.copyfileobj(inp, out, 1024 * 1024)


def _compress_file(src: Path, dst: Path) -> None:
    with src.open('rb') as raw, _zstd.open(dst, 'wb', level=ZSTD_LEVEL) as out:
        shutil.copyfileobj(raw, out, 1024 * 1024)


def backup_now(database: str | Path) -> dict[str, Any]:
    database = Path(database)
    backups = database.parent / 'backups'
    try:
        backups.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Both processes must hold the same inode through publication and cleanup.
        with (backups / '.backup.lock').open('a+b') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            return _daily_snapshot(database, backups)
    except OSError as exc:
        return dict(ts=time.time(), ok=False, error=error_text(exc))


_ORIGINAL_BACKUP_NOW = backup_now


SIDECARS = ('pricing.json', 'local.json')


def _paths(backups: Path, stamp: str) -> list[Path]:
    return [backups / f'usage-{stamp}{BACKUP_SUFFIX}', *(backups / f'{name}-{stamp}' for name in SIDECARS)]


def _legacy_db(backups: Path, stamp: str) -> Path:
    return backups / f'usage-{stamp}{LEGACY_SUFFIX}'


def _all_paths(backups: Path, stamp: str) -> list[Path]:
    return [*_paths(backups, stamp), _legacy_db(backups, stamp)]


def _sync(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _stage_settings(root: Path, stage: Path, stamp: str) -> None:
    # Same order as config.update_local. Keep the shared locks off the slow
    # VACUUM/compression path. Never archive an interrupted settings import.
    with (root / 'local.lock').open('a+b') as local, (root / 'pricing.lock').open('a+b') as pricing:
        fcntl.flock(local, fcntl.LOCK_SH)
        fcntl.flock(pricing, fcntl.LOCK_SH)
        if (root / '.restore-pending').exists():
            raise BackupCheckFailed('pending settings restore')
        for name in SIDECARS:
            try:
                data = (root / name).read_bytes()
            except FileNotFoundError:
                continue
            target = stage / f'{name}-{stamp}'
            target.write_bytes(data)
            target.chmod(0o600)
            _sync(target)


def _point(link: Path, relative: Path) -> None:
    tmp = link.with_name(f'.{link.name}.tmp')
    tmp.unlink(missing_ok=True)
    try:
        tmp.symlink_to(relative)
        os.replace(tmp, link)
    finally:
        tmp.unlink(missing_ok=True)


def _new_stage(backups: Path, stamp: str) -> Path:
    return Path(tempfile.mkdtemp(prefix=f'.snapshot-{stamp}-', dir=backups))


def _publish(backups: Path, stamp: str, stage: Path) -> None:
    pointer = backups / f'.daily-{stamp}'
    files = _paths(backups, stamp)
    all_files = _all_paths(backups, stamp)
    # Convert the old flat layout without ever detaching a current file.
    # A failed or interrupted conversion can safely be repeated.
    if any(p.is_file() and not p.is_symlink() for p in all_files):
        previous = _new_stage(backups, stamp)
        for path in all_files:
            if path.is_file():
                os.link(path.resolve(strict=True), previous / path.name)
        _sync(previous)
        _point(pointer, Path(previous.name))
        _sync(backups)
    for path in files:
        if path.exists() or (stage / path.name).exists():
            _point(path, Path(pointer.name) / path.name)
    legacy = _legacy_db(backups, stamp)
    if legacy.exists() or legacy.is_symlink():
        _point(legacy, Path(pointer.name) / legacy.name)
    _sync(backups)
    # All public names resolve through this one directory, including settings
    # absent from this generation. Nothing after the switch can undo it.
    _point(pointer, Path(stage.name))
    # After the atomic switch, any same-day legacy .db.gz symlink points to a
    # file absent from the new .db.zst generation; clean it up safely.
    if legacy.is_symlink() and not legacy.exists():
        legacy.unlink(missing_ok=True)


def _clean_generations(backups: Path) -> None:
    """Called only under .backup.lock. An interrupted publisher may have left a stage."""
    for stage in backups.glob('.snapshot-*-*'):
        match = re.fullmatch(r'\.snapshot-(\d{8})-[a-z0-9_]{8}', stage.name)
        if not match or stage.is_symlink() or not stage.is_dir():
            continue
        stamp = match[1]
        pointer = backups / f'.daily-{stamp}'
        if pointer.is_symlink() and pointer.readlink() == Path(stage.name):
            continue
        for path in _all_paths(stage, stamp):
            path.unlink(missing_ok=True)
        stage.rmdir()


def _daily_snapshot(database: Path, backups: Path) -> dict[str, Any]:
    stamp = datetime.now(KST).strftime('%Y%m%d')
    target = _paths(backups, stamp)[0]
    tmp = backups / f'usage-{stamp}.db.tmp'
    try:
        tmp.unlink(missing_ok=True)
        stage = _new_stage(backups, stamp)
        with closing(sqlite3.connect(database.resolve().as_uri() + '?mode=ro', uri=True)) as src:
            src.execute('VACUUM INTO ?', (str(tmp),))
        with closing(sqlite3.connect(tmp)) as dst:
            if dst.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
                raise BackupCheckFailed('quick_check failed')
        packed = stage / target.name
        _compress_file(tmp, packed)
        packed.chmod(0o600)
        _sync(packed)
        _stage_settings(database.parent, stage, stamp)
        _sync(stage)
        size = packed.stat().st_size
        _publish(backups, stamp, stage)
    except Exception as exc:
        with suppress(OSError):
            _clean_generations(backups)
        return dict(ts=time.time(), ok=False, error=error_text(exc))
    finally:
        with suppress(OSError):
            tmp.unlink(missing_ok=True)
        for path in _all_paths(backups, stamp):
            with suppress(OSError):
                if path.is_symlink() and not path.exists():
                    path.unlink()
    result = dict(ts=time.time(), file=target.name, size=size, ok=True)
    try:
        _sync(backups)
        _prune(backups)
    except OSError as exc:
        result['cleanup_error'] = error_text(exc)
    return result


def _prune(backups: Path) -> None:
    now = time.time()
    cutoff_daily = now - KEEP_DAILY * 86400
    cutoff_weekly = now - KEEP_WEEKLY * 7 * 86400
    seen_days: set[str] = set()
    for suffix in BACKUP_SUFFIXES:
        for path in sorted(backups.glob(f'usage-*{suffix}')):
            day_str = backup_stamp(path.name)
            if not day_str or day_str in seen_days:
                continue
            seen_days.add(day_str)
            try:
                day = datetime.strptime(day_str, '%Y%m%d').replace(tzinfo=KST)
            except ValueError:
                continue
            ts = day.timestamp()
            if ts > cutoff_daily or (ts > cutoff_weekly and day.weekday() == 0):
                continue
            for entry in _all_paths(backups, day_str):
                entry.unlink(missing_ok=True)
            (backups / f'.daily-{day_str}').unlink(missing_ok=True)
    _clean_generations(backups)


def run_backup(
    database: str | Path,
    *,
    timeout: float = BACKUP_TIMEOUT,
    poll: float = 0.5,
    cancel: threading.Event | None = None,
    command: list[str] | None = None,
) -> dict[str, Any]:
    """Run backup_now() in an isolated child process so VACUUM INTO page cache
    and compression buffers are released back to the OS as soon as it finishes."""
    if cancel is not None and cancel.is_set():
        raise CancelledError
    # Preserve monkeypatch compatibility in tests that patch backup.backup_now directly.
    if command is None and backup_now is not _ORIGINAL_BACKUP_NOW:
        return backup_now(database)
    payload = json.dumps(dict(database=str(database))).encode()
    process = subprocess.Popen(
        command or [sys.executable, '-m', 'llm_usage.backup'],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        cwd=Path(__file__).resolve().parents[1],
        env={k: v for k, v in os.environ.items() if k not in SYSTEMD_KEYS},
    )
    deadline = time.monotonic() + timeout
    data: bytes | None = payload
    out = b''
    try:
        while True:
            if cancel is not None and cancel.is_set():
                raise CancelledError
            try:
                timeout_left = max(0.0, deadline - time.monotonic())
                out, _ = process.communicate(data, timeout=min(timeout_left, poll))
                break
            except subprocess.TimeoutExpired:
                data = None
                if time.monotonic() >= deadline:
                    return dict(ts=time.time(), ok=False, error='TimeoutError')
    finally:
        if process.poll() is None:
            try:
                process.send_signal(signal.SIGTERM if (cancel is not None and cancel.is_set()) else signal.SIGABRT)
                process.wait(2 if (cancel is not None and cancel.is_set()) else 10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        for pipe in (process.stdin, process.stdout):
            if pipe is not None:
                pipe.close()
    try:
        decoded = json.loads(out or b'null')
    except ValueError:
        decoded = None
    if isinstance(decoded, dict) and 'ok' in decoded:
        return decoded
    return dict(ts=time.time(), ok=False, error=f'exit {process.returncode}' if process.returncode else 'ValueError')


def main() -> None:
    import faulthandler

    faulthandler.enable()
    try:
        req = json.load(sys.stdin)
        result = backup_now(req['database'])
    except Exception as exc:
        result = dict(ts=time.time(), ok=False, error=error_text(exc))
    json.dump(result, sys.stdout)
    sys.stdout.flush()


if __name__ == '__main__':
    main()
