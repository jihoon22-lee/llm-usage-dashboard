"""Coalesce manual refreshes even when a log import owns the SQLite writer."""

from collections.abc import Iterator
from contextlib import contextmanager
import fcntl
import json
import math
import os
from pathlib import Path
import sqlite3
import time
from typing import Any, NamedTuple

from .config import atomic_json
from .util import LOGGER

AVAILABLE_REFRESH_TARGETS = (
    'all',
    'local',
    'claude-code',
    'codex',
    'antigravity',
    'devin',
    'opencode-go',
)


def validate_refresh_targets(raw: Any) -> list[str] | None:
    """Validate optional refresh targets list; returns normalized list or None (= all)."""
    if raw is None:
        return None
    if not isinstance(raw, list) or not raw or len(raw) > len(AVAILABLE_REFRESH_TARGETS):
        raise ValueError('갱신 대상 목록을 확인하세요.')
    valid = set(AVAILABLE_REFRESH_TARGETS)
    cleaned: list[str] = []
    for item in raw:
        if not isinstance(item, str) or item not in valid:
            raise ValueError('알 수 없는 갱신 대상입니다.')
        if item not in cleaned:
            cleaned.append(item)
    if 'all' in cleaned:
        return None
    return cleaned


class Request(NamedTuple):
    request_id: int
    requested: float
    targets: list[str] | None


def _inbox(store: Any) -> Path:
    return Path(str(store.path) + '.refresh.json')


@contextmanager
def _serial(store: Any) -> Iterator[None]:
    # Use a stable inode across atomic replacements and independent web workers.
    fd = os.open(str(store.path) + '.refresh.lock', os.O_CREAT | os.O_RDWR, 0o600)
    try:
        until = time.monotonic() + 0.5
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= until:
                    raise
                time.sleep(0.01)
        yield
    finally:
        os.close(fd)


def _database(store: Any) -> list[int]:
    info = Path(store.path).stat()
    return [info.st_dev, info.st_ino]


def latest(store: Any, c: sqlite3.Connection, *, strict: bool = False) -> Request:
    current = Request(
        store.state(c, 'refresh_request_id', 0),
        store.state(c, 'refresh_requested', 0),
        store.state(c, 'refresh_targets'),
    )
    try:
        raw = json.loads(_inbox(store).read_text())
        if not isinstance(raw, dict) or raw.get('database') != _database(store):
            return current
        seq, ts = raw['request_id'], raw['requested']
        if (
            type(seq) is not int
            or not current.request_id < seq < 2**53
            or type(ts) not in (int, float)
            or not math.isfinite(ts)
            or ts <= 0
        ):
            return current
        return Request(seq, ts, validate_refresh_targets(raw['targets']))
    except (FileNotFoundError, KeyError, ValueError, OverflowError):
        return current
    except OSError:
        if strict:
            raise
        return current


def _choose(store: Any, c: sqlite3.Connection, prev: Request, targets: list[str] | None) -> Request:
    pending = prev.request_id > store.state(c, 'refresh_completed_id', 0)
    prior = prev.targets if pending else store.state(c, 'refresh_completed_targets', [])
    covered = prior is None or (targets is not None and set(targets).issubset(prior))
    now = time.time()
    if prev.request_id and covered and (pending or now - prev.requested < 10):
        return prev._replace(targets=prior)
    if pending and targets is not None and prior is not None:
        targets = list(dict.fromkeys([*prior, *targets]))
    return Request(prev.request_id + 1, now, targets)


def _begin(c: sqlite3.Connection) -> bool:
    # A WAL reader can still see the last committed request during collection.
    c.execute('PRAGMA busy_timeout=100')
    try:
        c.execute('BEGIN IMMEDIATE')
        return True
    except sqlite3.OperationalError as exc:
        if getattr(exc, 'sqlite_errorcode', 0) & 255 not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise
        c.execute('BEGIN')
        return False


def _record(store: Any, c: sqlite3.Connection, req: Request) -> None:
    if req.request_id > store.state(c, 'refresh_request_id', 0):
        store.save_state(c, 'refresh_requested', req.requested)
        store.save_state(c, 'refresh_targets', req.targets)
        store.save_state(c, 'refresh_request_id', req.request_id)


def _retire(store: Any) -> None:
    # If cleanup is interrupted the already committed ID makes replay a no-op.
    try:
        _inbox(store).unlink(missing_ok=True)
    except OSError:
        LOGGER.warning('refresh request cleanup deferred')


def enqueue(store: Any, targets: list[str] | None) -> Request:
    with _serial(store):
        with store.connect() as c:
            writable = _begin(c)
            prev = latest(store, c, strict=True)
            req = _choose(store, c, prev, targets)
            if writable:
                _record(store, c, req)
        if writable:
            _retire(store)
        elif req.request_id > prev.request_id:
            atomic_json(_inbox(store), dict(database=_database(store), **req._asdict()))
        return req


def deliver_pending(store: Any) -> None:
    """Move a pending request to normal state before reading collector work."""
    if not _inbox(store).exists():
        return
    try:
        with _serial(store):
            with store.connect() as c:
                if not _begin(c):
                    return
                _record(store, c, latest(store, c, strict=True))
            _retire(store)
    except (OSError, sqlite3.Error) as exc:
        LOGGER.warning('refresh handoff deferred (%s)', type(exc).__name__)
