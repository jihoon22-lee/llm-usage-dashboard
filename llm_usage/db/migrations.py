"""Explicit sequential SQLite schema migrations tracked via PRAGMA user_version."""

from typing import Any

import json
import sqlite3
import time

SCHEMA_VERSION = 8


def current_version(c: sqlite3.Connection) -> int:
    row = c.execute('PRAGMA user_version').fetchone()
    return int(row[0]) if row else 0


def _v1_base_tables(c: sqlite3.Connection) -> None:
    c.executescript(
        '''
        CREATE TABLE IF NOT EXISTS events (
          id TEXT PRIMARY KEY, ts REAL NOT NULL, provider TEXT NOT NULL,
          route TEXT NOT NULL, model TEXT NOT NULL,
          uncached_input INTEGER NOT NULL, cached_input INTEGER NOT NULL,
          output INTEGER NOT NULL, cache_creation INTEGER NOT NULL, reasoning INTEGER NOT NULL,
          session TEXT, project TEXT, agent_kind TEXT);
        CREATE INDEX IF NOT EXISTS events_time ON events(ts);
        CREATE TABLE IF NOT EXISTS codex_points (
          id TEXT PRIMARY KEY, session TEXT NOT NULL, ts REAL NOT NULL,
          provider TEXT NOT NULL, route TEXT NOT NULL, model TEXT NOT NULL,
          input INTEGER, cached INTEGER, output INTEGER, creation INTEGER, reasoning INTEGER,
          last_input INTEGER, last_cached INTEGER, last_output INTEGER, last_creation INTEGER, last_reasoning INTEGER);
        CREATE INDEX IF NOT EXISTS codex_session ON codex_points(session,ts);
        CREATE TABLE IF NOT EXISTS antigravity_requests (
          id TEXT PRIMARY KEY, ts REAL NOT NULL, model TEXT NOT NULL, data TEXT NOT NULL, conflict INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS antigravity_request_aliases (alias TEXT PRIMARY KEY, request_id TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS antigravity_alias_request ON antigravity_request_aliases(request_id);
        CREATE TABLE IF NOT EXISTS agy_token_observations (
          id TEXT PRIMARY KEY, first_seen REAL, last_seen REAL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS agy_token_observations_time ON agy_token_observations(last_seen);
        CREATE TABLE IF NOT EXISTS inherited_points (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS limits (
          route TEXT, bucket TEXT, remaining REAL, resets REAL, checked REAL,
          source TEXT, PRIMARY KEY(route,bucket));
        CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sources (name TEXT PRIMARY KEY, checked REAL,
          status TEXT, detail TEXT);
        CREATE TABLE IF NOT EXISTS source_health (name TEXT PRIMARY KEY, last_success REAL);
        CREATE TABLE IF NOT EXISTS import_errors (
          source TEXT, record TEXT, kind TEXT, attempts INTEGER, checked REAL,
          PRIMARY KEY(source,record));
        CREATE TABLE IF NOT EXISTS session_quality (
          session TEXT PRIMARY KEY, resets INTEGER, partial INTEGER,
          ambiguous INTEGER, zero_baselines INTEGER);
        CREATE TABLE IF NOT EXISTS limit_history (
          route TEXT, bucket TEXT, checked REAL, remaining REAL, resets REAL, source TEXT,
          PRIMARY KEY(route,bucket,checked,source));
        CREATE INDEX IF NOT EXISTS limit_history_time ON limit_history(checked);
        CREATE INDEX IF NOT EXISTS limit_history_covering ON limit_history(route,bucket,source,checked,remaining,resets);
        CREATE TABLE IF NOT EXISTS quota_interruptions (
          source TEXT, checked REAL, status TEXT, PRIMARY KEY(source,checked));
        CREATE INDEX IF NOT EXISTS quota_interruptions_time ON quota_interruptions(checked);
        CREATE TABLE IF NOT EXISTS account_tokens (
          route TEXT, day TEXT, tokens INTEGER NOT NULL, checked REAL NOT NULL, PRIMARY KEY(route,day));
        CREATE TABLE IF NOT EXISTS account_token_buckets (
          route TEXT, day TEXT, tokens INTEGER NOT NULL, checked REAL NOT NULL,
          namespace TEXT NOT NULL DEFAULT '', PRIMARY KEY(route,namespace,day));
        INSERT OR IGNORE INTO account_token_buckets
          SELECT route,day,tokens,checked,'' FROM account_tokens;
        '''
    )


def _v2_event_columns(c: Any) -> None:
    from .schema import DETAILS, NAMED_EFFORT_ROUTES, model_effort

    added_text = set()
    existing = {r['name'] for r in c.execute('PRAGMA table_info(events)')}
    for column in ('session', 'project', 'agent_kind', 'account', 'parent_id', 'effort', 'speed'):
        if column not in existing:
            try:
                c.execute(f'ALTER TABLE events ADD COLUMN {column} TEXT')
                added_text.add(column)
            except sqlite3.OperationalError as exc:
                if 'duplicate column' not in str(exc):
                    raise
    c.execute(
        'CREATE TABLE IF NOT EXISTS session_effort (session TEXT NOT NULL, ts REAL NOT NULL, effort TEXT NOT NULL, PRIMARY KEY(session,ts))'
    )
    if 'effort' in added_text:
        marks = ','.join('?' for _ in NAMED_EFFORT_ROUTES)
        for (model,) in c.execute(
            f'SELECT DISTINCT model FROM events WHERE route IN ({marks})', NAMED_EFFORT_ROUTES
        ).fetchall():
            if model_effort(model):
                c.execute(
                    f'UPDATE events SET effort=? WHERE model=? AND route IN ({marks})',
                    (model_effort(model), model, *NAMED_EFFORT_ROUTES),
                )
    added_details = set()
    existing = {r['name'] for r in c.execute('PRAGMA table_info(events)')}
    for column in (*DETAILS, 'requests'):
        if column not in existing:
            try:
                c.execute(
                    f'ALTER TABLE events ADD COLUMN {column} INTEGER NOT NULL DEFAULT '
                    + ('1' if column == 'requests' else '0')
                )
                added_details.add(column)
            except sqlite3.OperationalError as exc:
                if 'duplicate column' not in str(exc):
                    raise
    if 'cache_creation_unknown' in added_details:
        c.execute(
            "UPDATE events SET cache_creation_unknown=cache_creation WHERE route='claude-code' AND cache_ttl_observed=0"
        )
    if 'reasoning_observed' in added_details:
        c.execute('UPDATE events SET reasoning_observed=1 WHERE reasoning>0')


def _v3_event_indexes(c: Any) -> None:
    c.execute(
        "CREATE INDEX IF NOT EXISTS events_claude_pending ON events(session) WHERE route='claude-code' AND account IS NULL"
    )
    c.execute('CREATE INDEX IF NOT EXISTS events_session ON events(session)')
    c.execute('CREATE INDEX IF NOT EXISTS events_parent ON events(parent_id) WHERE parent_id IS NOT NULL')
    c.execute('CREATE INDEX IF NOT EXISTS events_route_ts ON events(route,ts)')


def _v4_subsystem_tables(c: Any) -> None:
    from ..claude_accounts import initialize as initialize_accounts
    from ..claude_attribution import initialize as initialize_attribution
    from ..codex_activity import initialize as initialize_activity
    from ..codex_usage import initialize as initialize_responses
    from ..reconciliation import initialize as initialize_usage
    from ..resources import initialize as initialize_resources

    initialize_resources(c)
    initialize_accounts(c)
    initialize_attribution(c)
    initialize_usage(c)
    initialize_responses(c)
    initialize_activity(c)


def _v5_antigravity_accounts(c: Any) -> None:
    from ..antigravity_accounts import initialize as initialize_antigravity_accounts

    initialize_antigravity_accounts(c)


def _v6_compact_aliases(c: Any) -> None:
    from ..reconciliation import compact_aliases

    compact_aliases(c)


def _v7_project_ts_index(c: Any) -> None:
    c.execute('CREATE INDEX IF NOT EXISTS events_project_ts ON events(project,ts)')


def _v8_perf_indexes(c: Any) -> None:
    c.execute(
        "CREATE INDEX IF NOT EXISTS usage_origins_nonlocal ON usage_origins(event_id,source) WHERE source!='local'"
    )
    c.execute('CREATE INDEX IF NOT EXISTS resource_history_time ON resource_history(checked)')
    c.execute(
        'CREATE INDEX IF NOT EXISTS limit_history_covering ON limit_history(route,bucket,source,checked,remaining,resets)'
    )


def _table_is_without_rowid(c: sqlite3.Connection, name: str) -> bool:
    row = c.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()
    return bool(row and row[0] and 'WITHOUT ROWID' in row[0].upper())


def compact_key_tables(c: sqlite3.Connection) -> bool:
    """Convert pure-key rowid tables (usage_links, usage_origins) to WITHOUT ROWID.

    Column names and TEXT types remain identical for full rollback compatibility with v0.16.12.
    Returns True if any table was compacted.
    """
    specs = (
        (
            'usage_links',
            '(scope_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(scope_id,event_id)) WITHOUT ROWID',
            'SELECT scope_id, event_id FROM usage_links WHERE scope_id IS NOT NULL AND event_id IS NOT NULL ORDER BY scope_id, event_id',
            (),
        ),
        (
            'usage_origins',
            '(event_id TEXT NOT NULL, source TEXT NOT NULL, quality TEXT NOT NULL, PRIMARY KEY(event_id,source)) WITHOUT ROWID',
            'SELECT event_id, source, quality FROM usage_origins WHERE event_id IS NOT NULL AND source IS NOT NULL AND quality IS NOT NULL ORDER BY event_id, source',
            (
                "CREATE INDEX IF NOT EXISTS usage_origins_nonlocal ON usage_origins(event_id,source) WHERE source!='local'",
            ),
        ),
    )
    pending = [spec for spec in specs if not _table_is_without_rowid(c, spec[0])]
    if not pending:
        return False
    if c.in_transaction:
        c.commit()
    changed = False
    c.execute('BEGIN IMMEDIATE')
    try:
        for name, ddl, select_sql, post_indexes in pending:
            if _table_is_without_rowid(c, name):
                continue
            tmp = f'{name}_compact'
            c.execute(f'DROP TABLE IF EXISTS {tmp}')
            c.execute(f'CREATE TABLE {tmp} {ddl}')
            c.execute(f'INSERT OR IGNORE INTO {tmp} {select_sql}')
            c.execute(f'DROP TABLE {name}')
            c.execute(f'ALTER TABLE {tmp} RENAME TO {name}')
            for idx_sql in post_indexes:
                c.execute(idx_sql)
            changed = True
        c.commit()
    except BaseException:
        c.rollback()
        raise
    return changed


def dedup_limit_history(c: sqlite3.Connection, now: float | None = None) -> int:
    """Losslessly remove redundant >24h rows inside the same 5-minute slot with identical state.

    Preserves every first/last boundary, gap (>600 s), remaining change, and reset change.
    """
    row = c.execute("SELECT data FROM state WHERE key='limit_history_dedup_v1'").fetchone()
    if row and json.loads(row[0]):
        return 0
    cutoff = (time.time() if now is None else now) - 86400
    if c.in_transaction:
        c.commit()
    c.execute('BEGIN IMMEDIATE')
    try:
        row = c.execute("SELECT data FROM state WHERE key='limit_history_dedup_v1'").fetchone()
        if row and json.loads(row[0]):
            c.commit()
            return 0
        before = c.total_changes
        c.execute(
            '''
            WITH ordered AS (
                SELECT rowid AS rid, route, bucket, checked, remaining, resets, source,
                       LAG(remaining) OVER (PARTITION BY route, bucket, source ORDER BY checked) AS prev_rem,
                       LAG(resets) OVER (PARTITION BY route, bucket, source ORDER BY checked) AS prev_res,
                       LAG(checked) OVER (PARTITION BY route, bucket, source ORDER BY checked) AS prev_chk,
                       LEAD(remaining) OVER (PARTITION BY route, bucket, source ORDER BY checked) AS next_rem,
                       LEAD(resets) OVER (PARTITION BY route, bucket, source ORDER BY checked) AS next_res,
                       LEAD(checked) OVER (PARTITION BY route, bucket, source ORDER BY checked) AS next_chk
                FROM limit_history
                WHERE checked < ?
            )
            DELETE FROM limit_history
            WHERE rowid IN (
                SELECT rid FROM ordered
                WHERE prev_rem IS remaining AND prev_res IS resets
                  AND next_rem IS remaining AND next_res IS resets
                  AND CAST(checked/300 AS INTEGER) = CAST(prev_chk/300 AS INTEGER)
                  AND checked - prev_chk <= 600
                  AND next_chk - checked <= 600
            )
            ''',
            (cutoff,),
        )
        deleted = c.total_changes - before
        c.execute("INSERT OR REPLACE INTO state VALUES ('limit_history_dedup_v1', '1')")
        c.commit()
        return deleted
    except BaseException:
        c.rollback()
        raise


def storage_compaction_pending(c: sqlite3.Connection) -> bool:
    """True when one-time WITHOUT ROWID compaction or historical limit_history dedup has not run."""
    if not _table_is_without_rowid(c, 'usage_links') or not _table_is_without_rowid(c, 'usage_origins'):
        return True
    row = c.execute("SELECT data FROM state WHERE key='limit_history_dedup_v1'").fetchone()
    return not (row and json.loads(row[0]))


MIGRATIONS = (
    (1, _v1_base_tables),
    (2, _v2_event_columns),
    (3, _v3_event_indexes),
    (4, _v4_subsystem_tables),
    (5, _v5_antigravity_accounts),
    (6, _v6_compact_aliases),
    (7, _v7_project_ts_index),
    (8, _v8_perf_indexes),
)


def migrate(c: sqlite3.Connection, *, compact: bool = True) -> int:
    """Apply pending schema migrations sequentially and stamp PRAGMA user_version.

    Legacy databases (user_version == 0) run migrations 1..N idempotently and are
    upgraded in place without losing existing rows.
    """
    version = current_version(c)
    if version >= SCHEMA_VERSION:
        cols = {r['name'] for r in c.execute('PRAGMA table_info(events)')}
        if 'effort' in cols and 'requests' in cols:
            if compact:
                compact_key_tables(c)
            return version
        version = 1
    for target, fn in MIGRATIONS:
        if version < target:
            fn(c)
            c.execute(f'PRAGMA user_version = {target}')
            version = target
    if compact:
        compact_key_tables(c)
    return version
