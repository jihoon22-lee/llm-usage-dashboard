"""Operational diagnostics snapshot and manual backup / selective refresh helpers."""

from __future__ import annotations

import fcntl
import os
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any

from .backup import backup_now, list_backups, save_result
from .db.migrations import current_version

AVAILABLE_REFRESH_TARGETS = (
    'all',
    'local',
    'claude-code',
    'codex',
    'antigravity',
    'devin',
    'opencode-go',
)
MANUAL_BACKUP_COOLDOWN_SECONDS = 30
_backup_lock = threading.Lock()
_counts_lock = threading.Lock()
_counts_cache: dict[str, tuple[tuple[Any, ...], dict[str, int]]] = {}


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


def _file_size(path: str | Path) -> int:
    try:
        return Path(path).stat().st_size
    except OSError:
        return 0


def _collector_running(database: str | Path) -> bool:
    """True when another process currently holds collector.lock next to the database."""
    lock_path = Path(database).parent / 'collector.lock'
    if not lock_path.exists():
        return False
    try:
        fd = os.open(lock_path, os.O_RDONLY)
    except OSError:
        return False
    try:
        with os.fdopen(fd, 'rb') as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            fcntl.flock(handle, fcntl.LOCK_UN)
            return False
    except OSError:
        return False


def _table_counts(store: Any, c: sqlite3.Connection) -> dict[str, int]:
    """Return exact table row counts, using session_daily for O(k) events count and caching limit_history."""
    last_limit = c.execute('SELECT MAX(checked) FROM limit_history').fetchone()[0]
    cache_key = (
        store.state(c, 'last_local'),
        store.state(c, 'data_version') or 0,
        store.state(c, 'history_pruned') or 0,
        last_limit,
        c.execute('SELECT COUNT(*) FROM limits').fetchone()[0],
        c.execute('SELECT COUNT(*) FROM usage_hourly').fetchone()[0],
    )
    with _counts_lock:
        cached = _counts_cache.get(store.path)
        if cached and cached[0] == cache_key:
            return dict(cached[1])
    if store.has_session_rollup(c):
        events_count = c.execute('SELECT COALESCE(SUM(row_count), 0) FROM session_daily').fetchone()[0]
    else:
        events_count = c.execute('SELECT COUNT(*) FROM events').fetchone()[0]
    counts = {
        'events': events_count,
        'usage_hourly': cache_key[5],
        'limits': cache_key[4],
        'limit_history': c.execute('SELECT COUNT(*) FROM limit_history').fetchone()[0],
    }
    with _counts_lock:
        _counts_cache[store.path] = (cache_key, counts)
    return dict(counts)


def system_diagnostics(store: Any) -> dict[str, Any]:
    """Return DB/WAL sizes, schema version, backup list, hook drift status, and refresh state.

    Never exposes absolute filesystem paths or credentials.
    """
    db_path = Path(store.path)
    backups_dir = db_path.parent / 'backups'
    backup_files: list[dict[str, Any]] = []
    for entry in list_backups(backups_dir)[:30]:
        try:
            st = entry.stat()
            backup_files.append(dict(name=entry.name, bytes=st.st_size, mtime=st.st_mtime))
        except OSError:
            continue

    with store.connect() as c:
        c.execute('BEGIN')
        schema_ver = current_version(c)
        counts = _table_counts(store, c)
        latest_backup = store.state(c, 'backup', {})
        hook_row = c.execute("SELECT status, detail, checked FROM sources WHERE name='hook-scripts'").fetchone()
        refresh = dict(
            requested=store.state(c, 'refresh_requested', 0),
            completed=store.state(c, 'refresh_completed', 0),
            request_id=store.state(c, 'refresh_request_id', 0),
            completed_id=store.state(c, 'refresh_completed_id', 0),
            pending_targets=store.state(c, 'refresh_targets'),
            follow_up=store.state(c, 'refresh_follow_up'),
        )
        manual_backup_at = store.state(c, 'manual_backup_at', 0)
        backup_request_id = store.state(c, 'backup_request_id', 0) or 0
        backup_completed_id = store.state(c, 'backup_completed_id', 0) or 0

    hooks: dict[str, Any] = (
        dict(status=hook_row['status'], detail=hook_row['detail'], checked=hook_row['checked'], repair_needed=True)
        if hook_row
        else dict(status='ok', detail='보조 스크립트 버전 일치', checked=None, repair_needed=False)
    )
    hooks['repair_command'] = 'llm-usage install-hooks'

    return dict(
        database=dict(
            bytes=_file_size(db_path),
            wal_bytes=_file_size(str(db_path) + '-wal'),
            schema_version=schema_ver,
            table_counts=counts,
        ),
        backups=dict(
            count=len(backup_files),
            total_bytes=sum(f['bytes'] for f in backup_files),
            latest=latest_backup,
            files=backup_files,
            manual_backup_at=manual_backup_at,
            request_id=backup_request_id,
            completed_id=backup_completed_id,
        ),
        hooks=hooks,
        refresh=refresh,
        available_targets=list(AVAILABLE_REFRESH_TARGETS),
    )


def trigger_manual_backup(store: Any) -> tuple[dict[str, Any] | None, int]:
    """Queue a manual online backup for the collector (202 async) when the collector
    is running, or execute it inline when running standalone without a collector."""
    with _backup_lock:
        now = time.time()
        with store.connect() as c:
            c.execute('BEGIN IMMEDIATE')
            last = store.state(c, 'manual_backup_at', 0) or 0
            req_id = store.state(c, 'backup_request_id', 0) or 0
            done_id = store.state(c, 'backup_completed_id', 0) or 0
            pending = req_id > done_id
            if not pending and now - last < MANUAL_BACKUP_COOLDOWN_SECONDS:
                wait = max(1, int(MANUAL_BACKUP_COOLDOWN_SECONDS - (now - last)))
                return None, wait
            if _collector_running(store.path):
                if not pending:
                    req_id += 1
                    store.save_state(c, 'backup_request_id', req_id)
                    store.save_state(c, 'backup_requested', now)
                    store.save_state(c, 'manual_backup_at', now)
                return dict(ok=True, accepted=True, request_id=req_id, status='pending'), 0
        # Standalone web process without an active collector daemon (e.g. tests / E2E).
        result = backup_now(store.path)
        with store.connect() as c:
            save_result(store, c, result)
            store.save_state(c, 'manual_backup_at', time.time())
        return result, 0
