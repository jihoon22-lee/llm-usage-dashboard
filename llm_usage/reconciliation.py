"""Interval-aware usage evidence. Provider aggregates never become fake requests.

Only an interval wholly inside a selected range contributes to its total. It
enters a chart bucket only when the whole interval fits there as well.
"""

from typing import Any

from bisect import bisect_left
from collections import OrderedDict
from contextlib import contextmanager
import copy
import json
import math
import os
import re
import sqlite3
import threading
from datetime import datetime, UTC

from .db.schema import is_account_route, time_segments, window_sums
from .store import TOKENS, KST, identity, stamp
from .util import is_nonnegative_int as number

PARTS = TOKENS[:4]
# The Codex account residual (account day total minus this PC's records) has no model,
# project, session or token parts. Under model and project grouping it gets this key,
# which the dashboard shows under the user's name for it, instead of 'unknown'/'미분류';
# every total still includes it. The '/' keeps it apart from every project name (a
# directory basename, see store.project_label).
RESIDUAL = '/account-residual'
# Its name until the user sets one in the subscription settings (e.g. '자동 리뷰').
RESIDUAL_LABEL = '로컬 미기록'

# Both the alias and the event are identity() digests, kept as their 32 bytes in a table
# whose primary key holds the row itself (schema 6, see compact_aliases).
ALIAS_TABLE = """(
          route TEXT NOT NULL, alias BLOB NOT NULL, event_id BLOB NOT NULL,
          PRIMARY KEY(route,alias)) WITHOUT ROWID"""
DIGEST = re.compile(r'[0-9a-f]{64}')


def initialize(c: Any) -> None:
    c.executescript(f'''
        CREATE TABLE IF NOT EXISTS usage_evidence (
          id TEXT PRIMARY KEY, source TEXT NOT NULL, scope_id TEXT NOT NULL,
          route TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, session TEXT,
          project TEXT, account_key TEXT, start REAL NOT NULL, end REAL NOT NULL,
          checked REAL NOT NULL, tokens INTEGER NOT NULL, parts TEXT);
        CREATE INDEX IF NOT EXISTS usage_evidence_scope ON usage_evidence(source,scope_id,model,end);
        CREATE TABLE IF NOT EXISTS usage_links (
          scope_id TEXT NOT NULL, event_id TEXT NOT NULL,
          PRIMARY KEY(scope_id,event_id)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_origins (
          event_id TEXT NOT NULL, source TEXT NOT NULL, quality TEXT NOT NULL,
          PRIMARY KEY(event_id,source)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS usage_origins_nonlocal
          ON usage_origins(event_id,source) WHERE source!='local';
        CREATE TABLE IF NOT EXISTS claude_cache_replay (
          id TEXT PRIMARY KEY, five INTEGER NOT NULL, hour INTEGER NOT NULL, verified TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE IF NOT EXISTS usage_aliases {ALIAS_TABLE};
        CREATE TABLE IF NOT EXISTS telemetry_pending (
          id TEXT PRIMARY KEY, route TEXT, ts REAL, session TEXT, model TEXT,
          alias TEXT, parts TEXT);
    ''')


def snapshot(
    store: Any,
    c: Any,
    *,
    source: Any,
    scope_id: Any,
    route: Any,
    provider: Any,
    model: Any,
    start: Any,
    end: Any,
    tokens: Any,
    parts: Any = None,
    session: Any = None,
    project: Any = None,
    account_key: Any = None,
    checked: Any = None,
) -> None:
    if (
        not number(tokens)
        or not all(isinstance(v, (float, int)) and math.isfinite(v) for v in (start, end))
        or end <= start
    ):
        raise ValueError('invalid usage interval')
    if parts is not None:
        if not all(number(parts.get(k)) for k in PARTS):
            raise ValueError('incomplete token breakdown')
        if sum(parts[k] for k in PARTS) != tokens:
            raise ValueError('token breakdown mismatch')
        parts = {k: parts[k] for k in TOKENS if k in parts and number(parts[k])}
    key = identity(source, scope_id, model, end, account_key)
    values = (
        key,
        source,
        scope_id,
        route,
        provider,
        model,
        session,
        project,
        account_key,
        start,
        end,
        checked or end,
        tokens,
        json.dumps(parts, sort_keys=True) if parts is not None else None,
    )
    previous = c.execute('SELECT * FROM usage_evidence WHERE id=?', (key,)).fetchone()
    if previous is not None and previous['tokens'] == tokens and previous['parts'] == values[-1]:
        # Preserve the earliest receipt proving this unchanged count. Merely
        # polling after KST midnight must not erase an already known day bound.
        values = (*values[:11], min(previous['checked'], values[11]), *values[12:])
    if previous is not None and tuple(previous) == values:
        return
    c.execute('INSERT OR REPLACE INTO usage_evidence VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', values)
    if previous is None or tuple(previous)[:11] + tuple(previous)[12:] != values[:11] + values[12:]:
        store.bump_data_version(c)
        store.save_state(c, 'usage_evidence_version', (store.state(c, 'usage_evidence_version') or 0) + 1)


def link(c: Any, scope: Any, event_id: Any, source: Any, quality: str = 'final') -> None:
    c.execute('INSERT OR IGNORE INTO usage_links VALUES (?,?)', (scope, event_id))
    c.execute('INSERT OR REPLACE INTO usage_origins VALUES (?,?,?)', (event_id, source, quality))


def digest(value: Any) -> Any:
    """An identity() digest as its 32 bytes; any other value unchanged."""
    return bytes.fromhex(value) if isinstance(value, str) and DIGEST.fullmatch(value) else value


def aliases(c: Any, route: Any, event_id: Any, *values: Any) -> None:
    event = digest(event_id)
    for v in values:
        if isinstance(v, str) and 0 < len(v) <= 200:
            c.execute('INSERT OR IGNORE INTO usage_aliases VALUES (?,?,?)', (route, digest(identity(v)), event))


def find_alias(c: Any, route: Any, alias: Any) -> Any:
    """The event id recorded for an alias digest (hex, as identity() gives it), or None.

    A release from before schema 6 writes hex text into the compact table. After a
    rollback to it and a return to this release, its rows are still found."""
    found = c.execute(
        'SELECT event_id FROM usage_aliases WHERE route=? AND alias IN (?,?)', (route, digest(alias), alias)
    ).fetchone()
    if found is None:
        return None
    return found[0].hex() if isinstance(found[0], bytes) else found[0]


def _unhex(value: Any) -> Any:
    return bytes.fromhex(value) if isinstance(value, str) and re.fullmatch(r'(?:[0-9a-fA-F]{2})*', value) else None


def compact_aliases(c: Any) -> None:
    """Schema 6. The table held both digests as 64-character text in a rowid table, with the
    key a second time in its index; as 32-byte BLOBs keyed in place it takes about a third
    of the space. The table's shape, not the version, says whether this is still to do: a
    new database's table already has the new shape. Rows that are not digests could never
    be looked up (every reader looks up an identity()) and are left out."""

    def shape() -> Any:
        return {row[1]: row[2] for row in c.execute('PRAGMA table_info(usage_aliases)')}.get('alias')

    if shape() != 'TEXT':
        return
    if c.in_transaction:
        c.commit()
    # The web and the collector may start together: one converts, the other waits here
    # (its start-up connection's timeout) and then finds the new shape.
    c.execute('BEGIN IMMEDIATE')
    try:
        if shape() == 'TEXT':
            try:
                c.execute("SELECT unhex('00')")
            except sqlite3.OperationalError:  # SQLite before 3.41
                c.create_function('unhex', 1, _unhex, deterministic=True)
            c.execute('DROP TABLE IF EXISTS usage_aliases_compact')
            c.execute(f'CREATE TABLE usage_aliases_compact {ALIAS_TABLE}')
            # In key order, so that rows are appended and each page is filled.
            c.execute("""INSERT OR IGNORE INTO usage_aliases_compact
              SELECT route, unhex(alias), unhex(event_id) FROM usage_aliases
              WHERE route IS NOT NULL AND length(alias)=64 AND length(event_id)=64
                AND unhex(alias) IS NOT NULL AND unhex(event_id) IS NOT NULL
              ORDER BY route, alias""")
            c.execute('DROP TABLE usage_aliases')
            c.execute('ALTER TABLE usage_aliases_compact RENAME TO usage_aliases')
        c.commit()
    except BaseException:
        c.rollback()
        raise


def _raw(c: Any, row: Any, begin: Any, end: Any) -> dict[str, Any]:
    """Local records under a Codex account day: the route's records of that account."""
    # Unknown old records remain explicitly unverified. A proven different
    # native creator must never subtract from this account's server total.
    from .codex_usage import account_filter

    account_sql, account_args = account_filter(row.get('account_key'))
    where = 'route=? AND ' + account_sql
    args = (row['route'], *account_args)
    if row['model']:
        where += ' AND model=?'
        args += (row['model'],)
    sums = window_sums(c, begin, end, where, args)
    return {k: sums[k] for k in TOKENS}


def _linked_batch(c: Any, scope_ids: Any) -> dict[str, tuple[list[Any], list[Any]]]:
    """Batch-read linked local records in time order for all needed scopes in ~1 query."""
    result: dict[str, tuple[list[Any], list[Any]]] = {sid: ([], []) for sid in scope_ids}
    sids = list(result)
    cols = ','.join(TOKENS)
    for offset in range(0, len(sids), 500):
        chunk = sids[offset : offset + 500]
        marks = ','.join('?' for _ in chunk)
        for row in c.execute(
            f'SELECT l.scope_id,e.ts,e.model,{cols} FROM usage_links l '
            f'JOIN events e ON e.id=l.event_id WHERE l.scope_id IN ({marks}) ORDER BY l.scope_id,e.ts',
            chunk,
        ):
            times, rows = result[row[0]]
            times.append(row[1])
            rows.append(row[1:])
    return result


def _codex_hourly_index(
    c: Any, route: str, account_key: Any, lo: float, hi: float
) -> tuple[list[float], list[tuple[int, ...]]]:
    """Fetch whole-hour token sums from usage_hourly once for a batch of Codex account days."""
    from .codex_usage import account_filter

    account_sql, account_args = account_filter(account_key)
    fields = ','.join(f'COALESCE(SUM({k}),0)' for k in TOKENS)
    rows = c.execute(
        f'SELECT ts,{fields} FROM usage_hourly WHERE route=? AND ts>=? AND ts<? AND {account_sql} GROUP BY ts ORDER BY ts',
        (route, lo, hi, *account_args),
    ).fetchall()
    return [float(r[0]) for r in rows], [tuple(int(r[i]) for i in range(1, len(TOKENS) + 1)) for r in rows]


def _raw_with_hourly(
    c: Any,
    row: Any,
    begin: Any,
    end: Any,
    hourly_cache: dict[tuple[str, Any], tuple[list[float], list[tuple[int, ...]]]],
) -> dict[str, Any]:
    """Local records under a Codex account day using the pre-fetched usage_hourly index."""
    if row['model']:
        return _raw(c, row, begin, end)
    key = (row['route'], row.get('account_key'))
    cached = hourly_cache.get(key)
    if cached is None:
        return _raw(c, row, begin, end)
    times, sums_list = cached
    out = dict.fromkeys(TOKENS, 0)
    from .codex_usage import account_filter

    account_sql, account_args = account_filter(row.get('account_key'))
    where = 'route=? AND ' + account_sql
    args = (row['route'], *account_args)
    for source, seg_lo, seg_hi in time_segments(begin, end, 'usage_hourly'):
        if source == 'usage_hourly':
            i = bisect_left(times, seg_lo)
            j = bisect_left(times, seg_hi)
            for idx in range(i, j):
                vals = sums_list[idx]
                for ti, k in enumerate(TOKENS):
                    out[k] += vals[ti]
        else:
            edge = window_sums(c, seg_lo, seg_hi, where, args, 'events')
            for k in TOKENS:
                out[k] += edge[k]
    return out


def _linked(c: Any, scope_id: Any) -> tuple[Any, Any]:
    """A scope's linked local records in time order (times, rows), read once for all of
    the scope's snapshots."""
    rows = c.execute(
        'SELECT ts,model,' + ','.join(TOKENS) + ' FROM events WHERE id IN '
        '(SELECT event_id FROM usage_links WHERE scope_id=?) ORDER BY ts',
        (scope_id,),
    ).fetchall()
    return [r[0] for r in rows], rows


def _window(linked: Any, begin: Any, end: Any, model: Any) -> Any:
    """The linked records' tokens in [begin, end), of `model` only when one is given."""
    times, rows = linked
    out = dict.fromkeys(TOKENS, 0)
    for r in rows[bisect_left(times, begin) : bisect_left(times, end)]:
        if model and r[1] != model:
            continue
        for i, k in enumerate(TOKENS, 2):
            out[k] += r[i]
    return out


def _evidence(c: Any) -> Any:
    """Aggregates to reconcile: other sources as stored; Codex account days of the current
    account, the latest revision of each (UTC) day, plus older account buckets."""
    rows = [dict(r) for r in c.execute('SELECT * FROM usage_evidence ORDER BY source,scope_id,model,end')]
    from .store import Store

    namespace = Store.account_namespace(c, 'codex')
    rows = [r for r in rows if r['source'] != 'codex-account' or (r['account_key'] or '') == namespace]
    daily = {}
    for r in rows:
        if r['source'] == 'codex-account':
            key = (r['route'], r['start'])
            if key not in daily or (r['checked'], bool(r['account_key'])) > (
                daily[key]['checked'],
                bool(daily[key]['account_key']),
            ):
                daily[key] = r
    rows = [r for r in rows if r['source'] != 'codex-account'] + list(daily.values())
    # Upgrade old account buckets without rewriting or attributing their history.
    existing = {
        datetime.fromtimestamp(r['start'], UTC).strftime('%Y-%m-%d') for r in rows if r['source'] == 'codex-account'
    }
    for r in c.execute('SELECT * FROM account_token_buckets WHERE route=? AND namespace=?', ('codex', namespace)):
        scope = 'codex-day:' + r['day']
        if r['day'] in existing:
            continue
        start = stamp(r['day'] + 'T00:00:00Z')
        rows.append(
            dict(
                id=scope,
                source='codex-account',
                scope_id=scope,
                route=r['route'],
                provider='OpenAI',
                model=None,
                session=None,
                project=None,
                account_key=namespace,
                start=start,
                end=start + 86400,
                checked=r['checked'],
                tokens=r['tokens'],
                parts=None,
            )
        )
    return rows


def account_days(c: Any) -> list[Any]:
    """The Codex account's day totals (09:00-09:00 KST days), as reconciled."""
    return [r for r in _evidence(c) if r['source'] == 'codex-account']


_held = threading.local()
_supplements_ready = threading.Condition()
_computing: set[tuple[Any, ...]] = set()
_supplements_cache: OrderedDict[
    tuple[Any, ...], tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]
] = OrderedDict()


def _clone_entries(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{**e, 'parts': dict(e['parts'])} if isinstance(e.get('parts'), dict) else dict(e) for e in items]


def _clone_rows(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [dict(r) for r in items]


def _supplements_cache_key(c: Any) -> tuple[Any, ...] | None:
    """Identify the evidence in this read snapshot, independent of WAL rotations.

    Never publish data from a writer. Older databases without the change triggers
    and callers outside a snapshot simply compute the result directly.
    """
    from .db.events import revisions_ready
    from .store import Store

    if c.total_changes or not c.in_transaction or not revisions_ready(c):
        return None
    path = c.execute('PRAGMA database_list').fetchone()[2]
    if not path:
        return None
    try:
        stat = os.stat(path)
    except OSError:
        return None
    versions = tuple(
        (k, v)
        for k, v in c.execute(
            "SELECT key,data FROM state WHERE key IN ('event_revision','data_version','supplement_revision') "
            "UNION ALL SELECT key,data FROM state WHERE key GLOB 'claude_cloud_account:*' ORDER BY key"
        )
    )
    return path, stat.st_dev, stat.st_ino, versions, Store.account_namespace(c, 'codex'), getattr(_held, 'since', None)


@contextmanager
def held(*, since: float | None = None) -> Any:
    """Within the block (this thread), supplements() is worked out once per database and
    handed back as copies. Only for reading work during which nothing it reads changes,
    such as building the weekly reports; a later block works it out again."""
    outer = getattr(_held, 'memo', None)
    prior = getattr(_held, 'since', None)
    _held.memo = {} if outer is None else outer
    if since is not None:
        _held.since = since
    try:
        yield
    finally:
        _held.memo = outer
        _held.since = prior


def supplements(c: Any, received: Any = None) -> Any:
    """(supplement entries, conflicts). `received`, when given, is extended with every
    aggregate received (its source, start and the fields a scope matches), whether or not
    it left anything beyond the local records."""
    memo = getattr(_held, 'memo', None)
    if memo is None:
        return _supplements(c, received)
    database = (c.execute('PRAGMA database_list').fetchone()[2], getattr(_held, 'since', None))
    if database not in memo:
        seen: list[dict[str, Any]] = []
        memo[database] = (*_supplements(c, seen), seen)
    entries, conflicts, seen = memo[database]
    if received is not None:
        received.extend(_clone_rows(seen))
    return _clone_entries(entries), _clone_rows(conflicts)


def _conflict_row(
    c: Any, r: Any, begin: Any, reason: Any, account_map: dict[str, Any] | None = None, **extra: Any
) -> dict[str, Any]:
    return dict(
        source=r['source'],
        scope_id=r['scope_id'],
        route=r['route'],
        provider=r['provider'],
        model=r['model'],
        project=r['project'],
        account=_account(c, r, account_map),
        start=begin,
        end=r['end'],
        reason=reason,
        checked=r['checked'],
        **extra,
    )


def _eval_snapshot_group(
    c: Any,
    group: Any,
    linked: Any,
    out: Any,
    conflicts: Any,
    *,
    account_map: dict[str, Any] | None = None,
    hourly_cache: dict[tuple[str, Any], tuple[list[float], list[tuple[int, ...]]]] | None = None,
) -> None:
    previous = None
    for r in sorted(group, key=lambda x: x['end']):
        whole = r['end']
        if r['source'] == 'codex-account':
            r = {**r, 'end': min(r['end'], r['checked'])}
            if r['end'] <= r['start']:
                continue
        parts = json.loads(r['parts']) if r['parts'] else None
        begin = previous['end'] if previous else r['start']
        amount = r['tokens'] - (previous['tokens'] if previous else 0)
        old = json.loads(previous['parts']) if previous and previous['parts'] else None
        delta = {k: parts[k] - (old[k] if old else 0) for k in PARTS} if parts else None
        if amount < 0 or (delta and any(v < 0 for v in delta.values())):
            conflicts.append(_conflict_row(c, r, begin, 'counter_decreased', account_map))
            previous = r
            continue
        if r['source'] == 'codex-account':
            raw = (
                _raw_with_hourly(c, r, begin, r['end'], hourly_cache)
                if hourly_cache is not None
                else _raw(c, r, begin, r['end'])
            )
        else:
            if r['scope_id'] not in linked:
                linked[r['scope_id']] = _linked(c, r['scope_id'])
            raw = _window(linked[r['scope_id']], begin, r['end'], r['model'])
        missing = amount - sum(raw[k] for k in PARTS)
        detail = {k: delta[k] - raw[k] for k in PARTS} if delta else None
        if missing < 0 or (detail and any(v < 0 for v in detail.values())):
            conflicts.append(
                _conflict_row(c, r, begin, 'records_exceed_aggregate', account_map, excess=max(0, -missing))
            )
            previous = r
            continue
        if detail is not None and parts is not None and 'reasoning' in parts:
            reasoning = parts['reasoning'] - (old.get('reasoning', 0) if old else 0) - raw['reasoning']
            if reasoning >= 0:
                detail['reasoning'] = reasoning
        if missing or (detail and detail.get('reasoning')):
            out.append(
                dict(
                    source=r['source'],
                    scope_id=r['scope_id'],
                    route=r['route'],
                    provider=r['provider'],
                    model=r['model'],
                    session=r['session'],
                    project=r['project'],
                    start=begin,
                    end=r['end'],
                    tokens=missing,
                    parts=detail,
                    checked=r['checked'],
                    account_verified=bool(r['account_key']) and not r['account_key'].startswith('epoch:'),
                    account=_account(c, r, account_map),
                    whole_end=whole,
                )
            )
        previous = r


def _compute_supplements(c: Any) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    rows = _evidence(c)
    account_map = {
        k.removeprefix('claude_cloud_account:'): json.loads(v)
        for k, v in c.execute("SELECT key,data FROM state WHERE key GLOB 'claude_cloud_account:*'")
    }
    seen = [
        dict(
            source=r['source'],
            start=r['start'],
            route=r['route'],
            provider=r['provider'],
            model=r['model'],
            project=r['project'],
            account=_account(c, r, account_map),
        )
        for r in rows
    ]
    # The overview only needs recent intervals. Keep the whole counter history
    # of every scope crossing the boundary, all account days for overlap checks
    # and the full receipt list above for comparison coverage.
    since = getattr(_held, 'since', None)
    if since is not None:
        active = {r['scope_id'] for r in rows if r['end'] > since}
        rows = [r for r in rows if r['scope_id'] in active or r['source'] == 'codex-account']
    groups: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
    linked_scopes: set[str] = set()
    codex_ranges: dict[tuple[str, Any], list[float]] = {}
    for r in rows:
        groups.setdefault((r['source'], r['scope_id'], r['model'], r['account_key']), []).append(r)
        if r['source'] == 'codex-account':
            if not r['model']:
                end = min(r['end'], r['checked'])
                if end > r['start']:
                    ckey = (r['route'], r.get('account_key'))
                    bounds = codex_ranges.get(ckey)
                    if bounds is None:
                        codex_ranges[ckey] = [float(r['start']), float(end)]
                    else:
                        if r['start'] < bounds[0]:
                            bounds[0] = float(r['start'])
                        if end > bounds[1]:
                            bounds[1] = float(end)
        else:
            linked_scopes.add(r['scope_id'])
    linked = _linked_batch(c, linked_scopes) if linked_scopes else {}
    hourly_cache = {
        ckey: _codex_hourly_index(c, ckey[0], ckey[1], math.floor(lo / 3600) * 3600, math.ceil(hi / 3600) * 3600)
        for ckey, (lo, hi) in codex_ranges.items()
    }
    out: list[dict[str, Any]] = []
    conflicts: list[dict[str, Any]] = []
    for group in groups.values():
        _eval_snapshot_group(c, group, linked, out, conflicts, account_map=account_map, hourly_cache=hourly_cache)
    account_days_list = [x for x in out if x['source'] == 'codex-account']
    out = [
        x
        for x in out
        if x['route'] != 'codex'
        or x['source'] == 'codex-account'
        or not any(a['start'] < x['end'] and x['start'] < a['end'] for a in account_days_list)
    ]
    return out, conflicts, seen


def _cached_supplements(c: Any, key: Any) -> Any:
    # Only readers of the same committed snapshot share the calculation. Other
    # databases, newer samples and the collector's write transactions stay independent.
    with _supplements_ready:
        while key in _computing:
            _supplements_ready.wait()
        hit = _supplements_cache.get(key)
        if hit is not None:
            _supplements_cache.move_to_end(key)
            return hit
        _computing.add(key)
    try:
        result = _compute_supplements(c)
        with _supplements_ready:
            _supplements_cache[key] = result
            while len(_supplements_cache) > 8:
                _supplements_cache.popitem(last=False)
        return result
    finally:
        with _supplements_ready:
            _computing.discard(key)
            _supplements_ready.notify_all()


def _supplements(c: Any, received: Any = None) -> tuple[Any, Any]:
    key = _supplements_cache_key(c)
    if key is None:
        entries, conflicts, seen = _compute_supplements(c)
        if received is not None:
            received.extend(seen)
        return entries, conflicts
    entries, conflicts, seen = _cached_supplements(c, key)
    if received is not None:
        received.extend(_clone_rows(seen))
    return _clone_entries(entries), _clone_rows(conflicts)


def _account(c: Any, row: Any, account_map: dict[str, Any] | None = None) -> Any:
    """Subscription account of an aggregate: the Claude or Antigravity account that owns it."""
    if row['route'] == 'antigravity':
        key = row['account_key']
        return str(key) if key and str(key).startswith('antigravity') else 'antigravity'
    if row['route'] != 'claude-code':
        return row['route']
    if not row['account_key']:
        return 'claude-code'
    if account_map is not None:
        return account_map.get(str(row['account_key']), 'claude-code')
    found = c.execute(
        'SELECT data FROM state WHERE key=?', ('claude_cloud_account:' + str(row['account_key']),)
    ).fetchone()
    return json.loads(found[0]) if found else 'claude-code'


def matches(row: Any, scope: Any, project_aliases: Any = None) -> bool:
    if not scope:
        return True
    kind, _, value = scope.partition(':')
    # The Codex account residual is no model and no project: not 'unknown' or '미분류'.
    if row.get('source') == 'codex-account' and kind in ('model', 'project'):
        return False
    if kind == 'project':
        from .aliases import resolve_project

        return resolve_project(row.get('project'), project_aliases) == value
    return (row.get(kind) or ('unknown' if kind == 'model' else None)) == value


def total(row: Any) -> Any:
    return row.get('total_tokens', sum(row.get(k, 0) or 0 for k in PARTS))


def add(row: Any, evidence: Any) -> None:
    before = total(row)
    row.setdefault('recorded_tokens', before)
    row['supplemental_tokens'] = row.get('supplemental_tokens', 0) + evidence['tokens']
    row['total_tokens'] = before + evidence['tokens']
    row['unpriced'] = row.get('unpriced', 0) + evidence['tokens']
    if evidence['parts']:
        for k in TOKENS:
            row[k] = row.get(k, 0) + evidence['parts'].get(k, 0)
    else:
        row['unclassified_tokens'] = row.get('unclassified_tokens', 0) + evidence['tokens']
    if evidence['source'] == 'codex-account':
        row['residual_tokens'] = row.get('residual_tokens', 0) + evidence['tokens']


def residual(e: Any) -> bool:
    return e['source'] == 'codex-account'


def series_label(e: Any, group: Any, project_aliases: Any = None) -> Any:
    if residual(e) and group in ('model', 'project'):
        return RESIDUAL
    if group == 'agent':
        return '미귀속'
    if group == 'project':
        from .aliases import resolve_project

        return resolve_project(e.get('project'), project_aliases)
    return e.get(group) or ('unknown' if group == 'model' else '미귀속')


def _recover_missing_sessions(
    c: Any, data: Any, entries: Any, a: Any, b: Any, pricing: Any, scope: Any, aliases: Any
) -> None:
    if data.get('sessions_total', 0) <= len(data.get('sessions') or []):
        return
    from .store import Store

    present = {s['session'] for s in data['sessions']}
    missing = sorted({e['session'] for e in entries if e['session'] and a <= e['start'] and e['end'] <= b} - present)
    for offset in range(0, len(missing), 500):
        data['sessions'].extend(
            Store.session_rows(
                c, a, b, pricing, scope, missing[offset : offset + 500], project_aliases=aliases
            ).values()
        )


def _public_interval(e: Any) -> Any:
    public = {
        **e,
        'start': datetime.fromtimestamp(e['start'], KST).isoformat(),
        'end_exclusive': datetime.fromtimestamp(e['end'], KST).isoformat(),
    }
    public.pop('end')
    public.pop('parts')
    public.pop('whole_end')
    return public


def _apply_row_and_collections(
    data: Any, e: Any, aliases: Any, row_map: Any, session_map: Any, project_map: Any
) -> None:
    split = data.get('claude_split')
    if split is not None and e['route'] == 'claude-code':
        account = e.get('account') or 'claude-code'
        part = next((x for x in split if x['account'] == account), None)
        if part is None:
            part = dict(account=account, tokens=0, requests=0, cost=None)
            split.append(part)
        part['tokens'] += e['tokens']
    model = RESIDUAL if residual(e) else e['model'] or 'unknown'
    rkey = (e['route'], model)
    row = row_map.get(rkey)
    if row is None:
        row = dict(
            provider=e['provider'], route=e['route'], model=model, requests=0, est_cost=None, **dict.fromkeys(TOKENS, 0)
        )
        data['rows'].append(row)
        row_map[rkey] = row
    add(row, e)
    from .aliases import resolve_project

    project = RESIDUAL if residual(e) else resolve_project(e['project'], aliases)
    for collection, key, value, lookup in (
        ('sessions', 'session', e['session'], session_map),
        ('projects', 'project', project, project_map),
    ):
        if key == 'session' and not value:
            continue
        target = lookup.get(value)
        if target is None and collection in data:
            target = {
                key: value,
                'route': e['route'],
                'project': project,
                'kind': 'unattributed',
                'requests': 0,
                'sessions': 0,
                'cost': None,
                'first_ts': e['start'],
                'last_ts': e['end'],
                **dict.fromkeys(TOKENS, 0),
            }
            data[collection].append(target)
            lookup[value] = target
            if collection == 'sessions':
                data['sessions_total'] = data.get('sessions_total', 0) + 1
        if target is not None:
            add(target, e)
            if collection == 'sessions' and e['route'] == 'claude-code':
                target['accounts'] = sorted(set(target.get('accounts') or []) | {e.get('account') or 'claude-code'})


def _add_scope_options(data: Any, e: Any, aliases: Any) -> None:
    from .aliases import resolve_project

    scope_opts = data.get('scope_options') or {}
    for kind in ('route', 'provider', 'model', 'project', 'account'):
        if residual(e) and kind in ('model', 'project'):
            continue
        if kind == 'project':
            value = resolve_project(e.get('project'), aliases)
        else:
            value = e.get(kind) or ('unknown' if kind == 'model' else None)
        if kind == 'account' and value and not is_account_route(value):
            continue
        options = scope_opts.get(kind)
        if options is not None and value and value not in options:
            options.append(value)


def _apply_series_cumulative_deltas(series: Any, cumulative_deltas: Any) -> None:
    """Apply buffered supplement deltas across all later buckets in O(|series|) per label."""
    for label, by_idx in cumulative_deltas.items():
        running: dict[str, int] = {}
        for idx, point in enumerate(series):
            for ev in by_idx.get(idx, ()):
                add(running, ev)
            if running:
                cell = point['values'].setdefault(label, dict.fromkeys((*TOKENS, 'requests', 'cost', 'unpriced'), 0))
                cell['recorded_tokens'] = total(cell)
                cell['total_tokens'] = cell['recorded_tokens'] + running['total_tokens']
                for key, value in running.items():
                    if key not in ('recorded_tokens', 'total_tokens'):
                        cell[key] = cell.get(key, 0) + value


def _apply_prior_and_calendar(
    data: Any, entries: Any, accepted_ids: Any, a: Any, first_seen: Any, calendar_start: Any
) -> None:
    prior = data.get('prior')
    if prior:
        pa, pb, cut = stamp(prior['start']), stamp(prior['end_exclusive']), stamp(prior['current_end'])
        counted = set()
        for e in entries:
            if pa <= e['start'] and e['whole_end'] <= pb:
                add(prior, e)
                counted.add(e['source'])
            if a <= e['start'] and e['whole_end'] <= cut:
                prior['current_tokens'] += e['tokens']
                counted.add(e['source'])
        if any(first_seen.get(source, math.inf) > pa for source in counted):
            prior['complete'] = False
    cal_map = {x['day']: x for x in data.get('calendar', [])} if 'calendar' in data else None
    heat_map = {(x['dow'], x['hour']): x for x in data.get('heatmap', [])}
    for e in entries:
        add(data['lifetime'], e)
        begin = datetime.fromtimestamp(e['start'], KST)
        finish = datetime.fromtimestamp(e['end'] - 0.000001, KST)
        if cal_map is not None and begin.date() == finish.date() and begin.date().isoformat() >= calendar_start:
            day = begin.date().isoformat()
            cell = cal_map.get(day)
            if cell is None:
                cell = dict(day=day, tokens=0, requests=0, cost=None)
                data['calendar'].append(cell)
                cal_map[day] = cell
            cell['tokens'] += e['tokens']
        if id(e) in accepted_ids and begin.date() == finish.date() and begin.hour == finish.hour:
            dow = (begin.weekday() + 1) % 7
            hkey = (dow, begin.hour)
            cell = heat_map.get(hkey)
            if cell is None:
                cell = dict(dow=dow, hour=begin.hour, tokens=0, requests=0, cost=None)
                data.setdefault('heatmap', []).append(cell)
                heat_map[hkey] = cell
            cell['tokens'] += e['tokens']
    if 'calendar' in data:
        data['calendar'].sort(key=lambda x: x['day'])


# On short windows, probing a few events costs less than scanning the origin index.
ORIGIN_JOIN_THRESHOLD = 20_000


def _query_origin_tokens(c: Any, a: Any, b: Any, scope: Any, aliases: Any, recorded: Any = None) -> dict[str, Any]:
    from .store import Store

    clause, args = Store._parse_scope(scope, aliases)
    where = 'e.ts>=? AND e.ts<?' + clause
    args = (a, b, *args)
    if recorded and recorded['requests'] >= ORIGIN_JOIN_THRESHOLD:
        # Classify each nonlocal event once. CROSS JOIN keeps this small set
        # on the outer side of the primary-key lookup. The subtotal comes
        # from the same read transaction, before any supplements were added.
        other = dict(
            c.execute(
                """WITH origins AS (
                SELECT event_id,MAX(CASE WHEN source LIKE 'claude-cloud:%' THEN 3
                    WHEN source='telemetry' THEN 2 ELSE 1 END) AS priority
                FROM usage_origins
                WHERE source != 'local' AND (source IN ('telemetry','aside') OR source LIKE 'claude-cloud:%')
                GROUP BY event_id
            )
            SELECT CASE priority WHEN 3 THEN 'cloud' WHEN 2 THEN 'telemetry' ELSE 'aside' END,
                SUM(e.uncached_input+e.cached_input+e.output+e.cache_creation)
            FROM origins CROSS JOIN events e ON e.id=origins.event_id WHERE """
                + where
                + ' GROUP BY 1',
                args,
            )
        )
        local = total(recorded) - sum(other.values())
        if local > 0:
            return {**other, 'local': local}
        # No local tokens: distinguish a zero-valued row from an absent origin.
    rows = c.execute(
        "SELECT CASE WHEN EXISTS(SELECT 1 FROM usage_origins o WHERE o.event_id=e.id AND o.source LIKE 'claude-cloud:%') THEN 'cloud' "
        "WHEN EXISTS(SELECT 1 FROM usage_origins o WHERE o.event_id=e.id AND o.source='telemetry') THEN 'telemetry' "
        "WHEN EXISTS(SELECT 1 FROM usage_origins o WHERE o.event_id=e.id AND o.source='aside') THEN 'aside' ELSE 'local' END origin,"
        'SUM(e.uncached_input+e.cached_input+e.output+e.cache_creation) tokens FROM events e WHERE '
        + where
        + ' GROUP BY 1',
        args,
    )
    return {r['origin']: r['tokens'] for r in rows}


def _apply_compare_entries(
    data: Any, entries: Any, group: Any, aliases: Any, a: Any, series_bounds: Any, cumulative: bool
) -> None:
    comparison = data.get('compare')
    if not comparison:
        return
    ca, cb = stamp(comparison['start']), stamp(comparison['end_exclusive'])
    comparison['unallocated_tokens'] = 0
    shift = a - ca
    elapsed = comparison.get('elapsed')
    el_a = stamp(elapsed['start']) if elapsed else None
    el_b = stamp(elapsed['end_exclusive']) if elapsed else None
    cmp_series = comparison.get('series', [])
    deltas = {}
    for e in entries:
        if elapsed and el_a <= e['start'] and e['end'] <= el_b:
            add(elapsed, e)
        if not (ca <= e['start'] and e['end'] <= cb):
            continue
        placed = False
        label = series_label(e, group, aliases)
        for idx, (p, (lo, hi)) in enumerate(zip(cmp_series, series_bounds)):
            if lo - shift <= e['start'] and e['end'] <= hi - shift:
                if cumulative:
                    deltas.setdefault(label, {}).setdefault(idx, []).append(e)
                else:
                    add(p['values'].setdefault(label, dict.fromkeys((*TOKENS, 'requests', 'cost', 'unpriced'), 0)), e)
                if label not in data['labels']:
                    data['labels'].append(label)
                placed = True
                break
        if not placed:
            comparison['unallocated_tokens'] += e['tokens']
    _apply_series_cumulative_deltas(cmp_series, deltas)


def _overlay_period_entries(
    data: Any, entries: Any, a: Any, b: Any, group: Any, cumulative: Any, aliases: Any, series_bounds: Any
) -> tuple[Any, Any, Any]:
    sub_by_route = {s['route']: s for s in data.get('subscriptions') or []}
    recorded = {route: s.get('period_tokens') for route, s in sub_by_route.items()}
    row_map = {(r['route'], r['model']): r for r in data['rows']}
    session_map = {r['session']: r for r in data.get('sessions', [])}
    project_map = {r['project']: r for r in data.get('projects', [])}
    accepted, unallocated, overlapping = [], [], []
    supplemented, crossing, cumulative_deltas = {}, set(), {}
    for e in entries:
        if e['end'] <= a or e['start'] >= b:
            continue
        sub = sub_by_route.get(e.get('account') or e['route'])
        if not (a <= e['start'] and e['end'] <= b):
            overlapping.append(_public_interval(e))
            if sub is not None:
                crossing.add(sub['route'])
            continue
        if sub is not None:
            supplemented[sub['route']] = supplemented.get(sub['route'], 0) + e['tokens']
        accepted.append(e)
        add(data['totals'], e)
        label = series_label(e, group, aliases)
        located = False
        for idx, (lo, hi) in enumerate(series_bounds):
            if lo <= e['start'] and e['end'] <= hi:
                located = True
                if label not in data['labels']:
                    data['labels'].append(label)
                if cumulative:
                    cumulative_deltas.setdefault(label, {}).setdefault(idx, []).append(e)
                else:
                    add(
                        data['series'][idx]['values'].setdefault(
                            label, dict.fromkeys((*TOKENS, 'requests', 'cost', 'unpriced'), 0)
                        ),
                        e,
                    )
                break
        if not located:
            unallocated.append(_public_interval(e))
        _apply_row_and_collections(data, e, aliases, row_map, session_map, project_map)
        _add_scope_options(data, e, aliases)
    if cumulative and cumulative_deltas:
        _apply_series_cumulative_deltas(data['series'], cumulative_deltas)
    for route, sub in sub_by_route.items():
        base = recorded[route]
        if base is not None:
            used = base + supplemented.get(route, 0)
            sub['period_tokens'] = None if not used and route in crossing else used
    return accepted, unallocated, overlapping


def apply(
    c: Any,
    body: Any,
    group: str = 'route',
    cumulative: bool = False,
    scope: Any = None,
    *,
    calendar_start: Any,
    pricing: Any = None,
    origins: bool = True,
    project_aliases: Any = None,
    origin_lookup: Any = None,
) -> Any:
    """Overlay a COPY of the cached request-only response; never mutate the cache."""
    from .aliases import safe_aliases

    aliases = safe_aliases(project_aliases)
    received = []
    entries, conflicts = supplements(c, received)
    entries = [e for e in entries if matches(e, scope, aliases)]
    first_seen = {}
    for r in received:
        if matches(r, scope, aliases):
            first_seen[r['source']] = min(first_seen.get(r['source'], math.inf), r['start'])
    a, b = stamp(body['start']), stamp(body['end_exclusive'])
    conflicts = [e for e in conflicts if matches(e, scope, aliases) and e['start'] < b and a < e['end']]
    if not entries and not conflicts:
        return body
    data = copy.deepcopy(body)
    _recover_missing_sessions(c, data, entries, a, b, pricing, scope, aliases)
    series_bounds = [
        (stamp(p.get('range_start', p['time'])), stamp(p.get('range_end_exclusive', data['end_exclusive'])))
        for p in data['series']
    ]
    accepted, unallocated, overlapping = _overlay_period_entries(
        data, entries, a, b, group, cumulative, aliases, series_bounds
    )
    _apply_prior_and_calendar(data, entries, {id(e) for e in accepted}, a, first_seen, calendar_start)
    if data.get('claude_split'):
        data['claude_split'].sort(key=lambda x: (-x['tokens'], x['account']))
    if 'sessions' in data:
        data['sessions'] = sorted(data['sessions'], key=lambda s: (-total(s), s['session']))[:100]
    for name in ('totals', 'lifetime'):
        value = data[name]
        value.setdefault('total_tokens', total(value))
        value.setdefault('recorded_tokens', value['total_tokens'])
        value.setdefault('supplemental_tokens', 0)
        value.setdefault('unclassified_tokens', 0)
        value.setdefault('residual_tokens', 0)
    data['reconciliation'] = dict(
        recorded_tokens=data['totals']['recorded_tokens'],
        supplemental_tokens=sum(e['tokens'] for e in accepted),
        residual_tokens=sum(e['tokens'] for e in accepted if residual(e)),
        unallocated_tokens=sum(e['tokens'] for e in unallocated),
        unallocated_intervals=unallocated,
        overlapping_intervals=overlapping,
        conflicts=conflicts,
        cost_basis='세부 요청 기록 중 단가가 확인된 부분',
        requests_basis='수집한 고유 요청',
        sources=sorted({e['source'] for e in accepted}),
    )
    if origins:
        data['reconciliation']['origin_tokens'] = (
            origin_lookup(c, a, b, scope, aliases, body['totals'])
            if origin_lookup is not None
            else _query_origin_tokens(c, a, b, scope, aliases, body['totals'])
        )
    _apply_compare_entries(data, entries, group, aliases, a, series_bounds, cumulative)
    for key, which in [('coverage', 'totals'), ('lifetime_coverage', 'lifetime')]:
        if data.get('cost', {}).get(key) is not None:
            r = data[which]
            data['cost'][key] *= r['recorded_tokens'] / r['total_tokens'] if r['total_tokens'] else 1
    return data
