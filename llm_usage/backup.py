"""Daily online backup of the usage database and editable config files.

Runs inside the collector loop; writes go to the data directory which is the
service's only ReadWritePaths location. VACUUM INTO reads one consistent snapshot
and does not block WAL writers. A single relative link publishes the complete set.
"""

from typing import Any

from datetime import datetime
import fcntl
import gzip
import os
import re
import tempfile
import shutil
import sqlite3
import time
from contextlib import closing, suppress
from pathlib import Path

from .store import KST

KEEP_DAILY = 7
KEEP_WEEKLY = 4  # additionally retain Monday snapshots for this many weeks


class BackupCheckFailed(RuntimeError):
    pass


def error_text(exc: Any) -> Any:
    """What failed, as the status page may show it: the error's type and, for a file
    error, the system's reason. The message itself can carry paths and is left out."""
    if isinstance(exc, OSError) and exc.strerror:
        return f'{type(exc).__name__}: {exc.strerror}'
    return type(exc).__name__


def save_result(store: Any, c: Any, result: dict) -> dict:
    """A newer manual backup can finish before the daily result is collected."""
    c.execute('BEGIN IMMEDIATE')
    previous = store.state(c, 'backup') or {}
    if previous.get('ts', 0) > result['ts']:
        return previous
    store.save_state(c, 'backup', result)
    return result


def backup_now(database: Any) -> Any:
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


SIDECARS = ('pricing.json', 'local.json')


def _paths(backups: Path, stamp: str) -> list[Path]:
    return [backups / f'usage-{stamp}.db.gz', *(backups / f'{name}-{stamp}' for name in SIDECARS)]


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
    # Convert the old flat layout without ever detaching a current file.
    # A failed or interrupted conversion can safely be repeated.
    if any(p.is_file() and not p.is_symlink() for p in files):
        previous = _new_stage(backups, stamp)
        for path in files:
            if path.is_file():
                os.link(path.resolve(strict=True), previous / path.name)
        _sync(previous)
        _point(pointer, Path(previous.name))
        _sync(backups)
    for path in files:
        if path.exists() or (stage / path.name).exists():
            _point(path, Path(pointer.name) / path.name)
    _sync(backups)
    # All public names resolve through this one directory, including settings
    # absent from this generation. Nothing after the switch can undo it.
    _point(pointer, Path(stage.name))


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
        for path in _paths(stage, stamp):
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
        with tmp.open('rb') as raw, gzip.open(packed, 'wb') as out:
            shutil.copyfileobj(raw, out, 1024 * 1024)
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
        for path in _paths(backups, stamp):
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


def _prune(backups: Any) -> None:
    now = time.time()
    cutoff_daily = now - KEEP_DAILY * 86400
    cutoff_weekly = now - KEEP_WEEKLY * 7 * 86400
    for path in sorted(backups.glob('usage-*.db.gz')):
        try:
            day_str = path.stem.split('-', 1)[1].removesuffix('.db')
            day = datetime.strptime(day_str, '%Y%m%d').replace(tzinfo=KST)
        except (ValueError, IndexError):
            continue
        ts = day.timestamp()
        if ts > cutoff_daily or (ts > cutoff_weekly and day.weekday() == 0):
            continue
        for entry in _paths(backups, day_str):
            entry.unlink(missing_ok=True)
        (backups / f'.daily-{day_str}').unlink(missing_ok=True)
    _clean_generations(backups)
