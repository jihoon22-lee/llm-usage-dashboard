"""Interval-aware usage evidence. Provider aggregates never become fake requests.

Only an interval wholly inside a selected range contributes to its total. It
enters a chart bucket only when the whole interval fits there as well.
"""

from bisect import bisect_left
from contextlib import contextmanager
import copy
import json
import math
import re
import sqlite3
import threading
from datetime import datetime, timezone

from .db.schema import account_sql, is_account_route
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


def initialize(c):
    c.executescript(f'''
        CREATE TABLE IF NOT EXISTS usage_evidence (
          id TEXT PRIMARY KEY, source TEXT NOT NULL, scope_id TEXT NOT NULL,
          route TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, session TEXT,
          project TEXT, account_key TEXT, start REAL NOT NULL, end REAL NOT NULL,
          checked REAL NOT NULL, tokens INTEGER NOT NULL, parts TEXT);
        CREATE INDEX IF NOT EXISTS usage_evidence_scope ON usage_evidence(source,scope_id,model,end);
        CREATE TABLE IF NOT EXISTS usage_links (
          scope_id TEXT NOT NULL, event_id TEXT NOT NULL,
          PRIMARY KEY(scope_id,event_id));
        CREATE TABLE IF NOT EXISTS usage_origins (
          event_id TEXT NOT NULL, source TEXT NOT NULL, quality TEXT NOT NULL,
          PRIMARY KEY(event_id,source));
        CREATE TABLE IF NOT EXISTS claude_cache_replay (
          id TEXT PRIMARY KEY, five INTEGER NOT NULL, hour INTEGER NOT NULL, verified TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE IF NOT EXISTS usage_aliases {ALIAS_TABLE};
        CREATE TABLE IF NOT EXISTS telemetry_pending (
          id TEXT PRIMARY KEY, route TEXT, ts REAL, session TEXT, model TEXT,
          alias TEXT, parts TEXT);
    ''')


def snapshot(
    store,
    c,
    *,
    source,
    scope_id,
    route,
    provider,
    model,
    start,
    end,
    tokens,
    parts=None,
    session=None,
    project=None,
    account_key=None,
    checked=None,
):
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
        values = values[:11] + (min(previous['checked'], values[11]),) + values[12:]
    c.execute('INSERT OR REPLACE INTO usage_evidence VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', values)
    if previous is None or tuple(previous)[:11] + tuple(previous)[12:] != values[:11] + values[12:]:
        store.bump_data_version(c)
        store.save_state(c, 'usage_evidence_version', (store.state(c, 'usage_evidence_version') or 0) + 1)


def link(c, scope, event_id, source, quality='final'):
    c.execute('INSERT OR IGNORE INTO usage_links VALUES (?,?)', (scope, event_id))
    c.execute('INSERT OR REPLACE INTO usage_origins VALUES (?,?,?)', (event_id, source, quality))


def digest(value):
    """An identity() digest as its 32 bytes; any other value unchanged."""
    return bytes.fromhex(value) if isinstance(value, str) and DIGEST.fullmatch(value) else value


def aliases(c, route, event_id, *values):
    event = digest(event_id)
    for v in values:
        if isinstance(v, str) and 0 < len(v) <= 200:
            c.execute('INSERT OR IGNORE INTO usage_aliases VALUES (?,?,?)', (route, digest(identity(v)), event))


def find_alias(c, route, alias):
    """The event id recorded for an alias digest (hex, as identity() gives it), or None.

    A release from before schema 6 writes hex text into the compact table. After a
    rollback to it and a return to this release, its rows are still found."""
    found = c.execute(
        'SELECT event_id FROM usage_aliases WHERE route=? AND alias IN (?,?)', (route, digest(alias), alias)
    ).fetchone()
    if found is None:
        return None
    return found[0].hex() if isinstance(found[0], bytes) else found[0]


def _unhex(value):
    return bytes.fromhex(value) if isinstance(value, str) and re.fullmatch(r'(?:[0-9a-fA-F]{2})*', value) else None


def compact_aliases(c):
    """Schema 6. The table held both digests as 64-character text in a rowid table, with the
    key a second time in its index; as 32-byte BLOBs keyed in place it takes about a third
    of the space. The table's shape, not the version, says whether this is still to do: a
    new database's table already has the new shape. Rows that are not digests could never
    be looked up (every reader looks up an identity()) and are left out."""

    def shape():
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


def _raw(c, row, begin, end):
    """Local records under a Codex account day: the route's records of that account."""
    # Unknown old records remain explicitly unverified. A proven different
    # native creator must never subtract from this account's server total.
    from .codex_usage import account_filter

    account_sql, account_args = account_filter(row.get('account_key'))
    where = 'route=? AND ts>=? AND ts<? AND ' + account_sql
    args = (row['route'], begin, end, *account_args)
    if row['model']:
        where += ' AND model=?'
        args += (row['model'],)
    return dict(
        c.execute(
            'SELECT ' + ','.join('COALESCE(SUM(' + k + '),0) AS ' + k for k in TOKENS) + ' FROM events WHERE ' + where,
            args,
        ).fetchone()
    )


def _linked(c, scope_id):
    """A scope's linked local records in time order (times, rows), read once for all of
    the scope's snapshots."""
    rows = c.execute(
        'SELECT ts,model,' + ','.join(TOKENS) + ' FROM events WHERE id IN '
        '(SELECT event_id FROM usage_links WHERE scope_id=?) ORDER BY ts',
        (scope_id,),
    ).fetchall()
    return [r[0] for r in rows], rows


def _window(linked, begin, end, model):
    """The linked records' tokens in [begin, end), of `model` only when one is given."""
    times, rows = linked
    out = dict.fromkeys(TOKENS, 0)
    for r in rows[bisect_left(times, begin) : bisect_left(times, end)]:
        if model and r[1] != model:
            continue
        for i, k in enumerate(TOKENS, 2):
            out[k] += r[i]
    return out


def _evidence(c):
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
        datetime.fromtimestamp(r['start'], timezone.utc).strftime('%Y-%m-%d')
        for r in rows
        if r['source'] == 'codex-account'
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


def account_days(c):
    """The Codex account's day totals (09:00–09:00 KST days), as reconciled."""
    return [r for r in _evidence(c) if r['source'] == 'codex-account']


_held = threading.local()


@contextmanager
def held():
    """Within the block (this thread), supplements() is worked out once per database and
    handed back as copies. Only for reading work during which nothing it reads changes,
    such as building the weekly reports; a later block works it out again."""
    outer = getattr(_held, 'memo', None)
    _held.memo = {} if outer is None else outer
    try:
        yield
    finally:
        _held.memo = outer


def supplements(c, received=None):
    """(supplement entries, conflicts). `received`, when given, is extended with every
    aggregate received (its source, start and the fields a scope matches), whether or not
    it left anything beyond the local records."""
    memo = getattr(_held, 'memo', None)
    if memo is None:
        return _supplements(c, received)
    database = c.execute('PRAGMA database_list').fetchone()[2]
    if database not in memo:
        seen = []
        memo[database] = (*_supplements(c, seen), seen)
    entries, conflicts, seen = memo[database]
    if received is not None:
        received.extend(copy.deepcopy(seen))
    return copy.deepcopy(entries), copy.deepcopy(conflicts)


def _supplements(c, received=None):
    rows = _evidence(c)
    if received is not None:
        received.extend(
            dict(
                source=r['source'],
                start=r['start'],
                route=r['route'],
                provider=r['provider'],
                model=r['model'],
                project=r['project'],
                account=_account(c, r),
            )
            for r in rows
        )
    groups = {}
    for r in rows:
        groups.setdefault((r['source'], r['scope_id'], r['model'], r['account_key']), []).append(r)
    out = []
    conflicts = []
    linked = {}
    for group in groups.values():
        previous = None
        for r in sorted(group, key=lambda x: x['end']):
            # The whole interval the count belongs to (an account day stays one total).
            whole = r['end']
            if r['source'] == 'codex-account':
                # A received running-day count cannot contain future activity.
                # This is an upper bound, not a claim that work happened at poll
                # time. Revisions still replace the SAME original daily bucket.
                r = {**r, 'end': min(r['end'], r['checked'])}
                if r['end'] <= r['start']:
                    continue
            parts = json.loads(r['parts']) if r['parts'] else None
            begin = previous['end'] if previous else r['start']
            amount = r['tokens'] - (previous['tokens'] if previous else 0)
            old = json.loads(previous['parts']) if previous and previous['parts'] else None
            delta = {k: parts[k] - (old[k] if old else 0) for k in PARTS} if parts else None
            if amount < 0 or (delta and any(v < 0 for v in delta.values())):
                conflicts.append(
                    dict(
                        source=r['source'],
                        scope_id=r['scope_id'],
                        route=r['route'],
                        provider=r['provider'],
                        model=r['model'],
                        project=r['project'],
                        start=begin,
                        end=r['end'],
                        reason='counter_decreased',
                        checked=r['checked'],
                    )
                )
                previous = r
                continue
            if r['source'] == 'codex-account':
                raw = _raw(c, r, begin, r['end'])
            else:
                # A scope-linked source keeps many cumulative snapshots of one scope (a
                # session): its records are read once and each snapshot's span summed.
                if r['scope_id'] not in linked:
                    linked[r['scope_id']] = _linked(c, r['scope_id'])
                raw = _window(linked[r['scope_id']], begin, r['end'], r['model'])
            missing = amount - sum(raw[k] for k in PARTS)
            detail = {k: delta[k] - raw[k] for k in PARTS} if delta else None
            if missing < 0 or (detail and any(v < 0 for v in detail.values())):
                conflicts.append(
                    dict(
                        source=r['source'],
                        scope_id=r['scope_id'],
                        route=r['route'],
                        provider=r['provider'],
                        model=r['model'],
                        project=r['project'],
                        start=begin,
                        end=r['end'],
                        reason='records_exceed_aggregate',
                        excess=max(0, -missing),
                        checked=r['checked'],
                    )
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
                        account=_account(c, r),
                        whole_end=whole,
                    )
                )
            previous = r
    # Thread/telemetry detail for Codex must not be added on top of its account
    # residual; account totals cover the same route. Keep the narrower evidence
    # as diagnostics until account-bound overlap is provable.
    account_days = [x for x in out if x['source'] == 'codex-account']
    out = [
        x
        for x in out
        if x['route'] != 'codex'
        or x['source'] == 'codex-account'
        or not any(a['start'] < x['end'] and x['start'] < a['end'] for a in account_days)
    ]
    return out, conflicts


def _account(c, row):
    """Subscription account of an aggregate: the Claude or Antigravity account that owns it."""
    if row['route'] == 'antigravity':
        key = row['account_key']
        return str(key) if key and str(key).startswith('antigravity') else 'antigravity'
    if row['route'] != 'claude-code':
        return row['route']
    found = (
        c.execute('SELECT data FROM state WHERE key=?', ('claude_cloud_account:' + str(row['account_key']),)).fetchone()
        if row['account_key']
        else None
    )
    return json.loads(found[0]) if found else 'claude-code'


def matches(row, scope, project_aliases=None):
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


def total(row):
    return row.get('total_tokens', sum(row.get(k, 0) or 0 for k in PARTS))


def add(row, evidence):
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


def residual(e):
    return e['source'] == 'codex-account'


def series_label(e, group, project_aliases=None):
    if residual(e) and group in ('model', 'project'):
        return RESIDUAL
    if group == 'agent':
        return '미귀속'
    if group == 'project':
        from .aliases import resolve_project

        return resolve_project(e.get('project'), project_aliases)
    return e.get(group) or ('unknown' if group == 'model' else '미귀속')


def apply(
    c,
    body,
    group='route',
    cumulative=False,
    scope=None,
    *,
    calendar_start,
    pricing=None,
    origins=True,
    project_aliases=None,
):
    """Overlay a COPY of the cached request-only response; never mutate the cache.
    `origins`: also split the period's records by where they came from (`origin_tokens`)."""
    from .aliases import resolve_project, safe_aliases

    aliases = safe_aliases(project_aliases)
    # Where each aggregate source's evidence of the scope begins: a comparison needs it to
    # reach back as far as the local records (whose first record is taken in the scope too).
    received = []
    entries, conflicts = supplements(c, received)
    entries = [e for e in entries if matches(e, scope, aliases)]
    first_seen = {}
    for r in received:
        if matches(r, scope):
            first_seen[r['source']] = min(first_seen.get(r['source'], math.inf), r['start'])
    a, b = stamp(body['start']), stamp(body['end_exclusive'])
    conflicts = [e for e in conflicts if matches(e, scope) and e['start'] < b and a < e['end']]
    if not entries and not conflicts:
        return body
    data = copy.deepcopy(body)
    # Recover only supplemented candidates omitted from the cached top 100. They
    # are already counted in sessions_total and need their real request metadata.
    # Keeping all local sessions in every cached response would make large ranges costly.
    if data.get('sessions_total', 0) > len(data.get('sessions') or []):
        from .store import Store

        present = {s['session'] for s in data['sessions']}
        missing = sorted(
            {e['session'] for e in entries if e['session'] and a <= e['start'] and e['end'] <= b} - present
        )
        for offset in range(0, len(missing), 500):
            data['sessions'].extend(
                Store.session_rows(c, a, b, pricing, scope, missing[offset : offset + 500]).values()
            )
    accepted = []
    unallocated = []
    overlapping = []
    # Per subscription: what the records alone gave, what the accepted supplements add, and
    # whether a supplement crossing the period edge leaves the rest unknown.
    recorded = {s['route']: s.get('period_tokens') for s in data.get('subscriptions') or []}
    supplemented = {}
    crossing = set()
    for e in entries:
        if e['end'] <= a or e['start'] >= b:
            continue
        public = {
            **e,
            'start': datetime.fromtimestamp(e['start'], KST).isoformat(),
            'end_exclusive': datetime.fromtimestamp(e['end'], KST).isoformat(),
        }
        public.pop('end')
        public.pop('parts')
        public.pop('whole_end')
        # A subscription whose period usage is only supplemented (a Codex account residual,
        # Claude cloud sessions) was still used; an aggregate that crosses the period edge
        # leaves 'no usage' unknown (None) rather than 0.
        sub = next((s for s in data.get('subscriptions') or [] if s['route'] == (e.get('account') or e['route'])), None)
        if not (a <= e['start'] and e['end'] <= b):
            overlapping.append(public)
            if sub is not None:
                crossing.add(sub['route'])
            continue
        if sub is not None:
            supplemented[sub['route']] = supplemented.get(sub['route'], 0) + e['tokens']
        accepted.append(e)
        add(data['totals'], e)
        split = data.get('claude_split')
        if split is not None and e['route'] == 'claude-code':
            account = e.get('account') or 'claude-code'
            part = next((x for x in split if x['account'] == account), None)
            if part is None:
                part = dict(account=account, tokens=0, requests=0, cost=None)
                split.append(part)
            part['tokens'] += e['tokens']
        label = series_label(e, group, aliases)
        located = False
        for p in data['series']:
            lo = stamp(p.get('range_start', p['time']))
            hi = stamp(p.get('range_end_exclusive', data['end_exclusive']))
            if lo <= e['start'] and e['end'] <= hi:
                located = True
                add(p['values'].setdefault(label, dict.fromkeys((*TOKENS, 'requests', 'cost', 'unpriced'), 0)), e)
                if label not in data['labels']:
                    data['labels'].append(label)
                if cumulative:
                    for later in data['series']:
                        if stamp(later['time']) > stamp(p['time']):
                            add(
                                later['values'].setdefault(
                                    label, dict.fromkeys((*TOKENS, 'requests', 'cost', 'unpriced'), 0)
                                ),
                                e,
                            )
                break
        if not located:
            unallocated.append(public)
        model = RESIDUAL if residual(e) else e['model'] or 'unknown'
        row = next((r for r in data['rows'] if r['route'] == e['route'] and r['model'] == model), None)
        if row is None:
            row = dict(
                provider=e['provider'],
                route=e['route'],
                model=model,
                requests=0,
                est_cost=None,
                **dict.fromkeys(TOKENS, 0),
            )
            data['rows'].append(row)
        add(row, e)
        project = RESIDUAL if residual(e) else resolve_project(e['project'], aliases)
        for collection, key, value in [('sessions', 'session', e['session']), ('projects', 'project', project)]:
            if key == 'session' and not value:
                continue
            target = next((r for r in data.get(collection, []) if r.get(key) == value), None)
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
                if collection == 'sessions':
                    data['sessions_total'] = data.get('sessions_total', 0) + 1
            if target is not None:
                add(target, e)
                if collection == 'sessions' and e['route'] == 'claude-code':
                    target['accounts'] = sorted(set(target.get('accounts') or []) | {e.get('account') or 'claude-code'})
        for kind in ('route', 'provider', 'model', 'project', 'account'):
            # The residual is not an unknown model or an unassigned project to filter by.
            if residual(e) and kind in ('model', 'project'):
                continue
            if kind == 'project':
                value = resolve_project(e.get('project'), aliases)
            else:
                value = e.get(kind) or ('unknown' if kind == 'model' else None)
            if kind == 'account' and value and not is_account_route(value):
                continue
            options = data.get('scope_options', {}).get(kind)
            if options is not None and value and value not in options:
                options.append(value)
    for sub in data.get('subscriptions') or []:
        base = recorded[sub['route']]
        if base is None:
            continue  # unknown for another reason: left as it was
        used = base + supplemented.get(sub['route'], 0)
        # No use on record and an aggregate across the edge: 'no usage' is unknown, not 0.
        sub['period_tokens'] = None if not used and sub['route'] in crossing else used
    # The card comparison: on both sides, aggregates whose whole interval ended by the same
    # elapsed time. An account day is one total: it counts once the day is over by the cut,
    # whenever its count was first received; a day still open at the cut counts on neither
    # side (it is in the period total, not set against a whole one).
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
        # A source counted on either side must already have covered the earlier window;
        # otherwise its share is missing there, not zero.
        if any(first_seen.get(source, math.inf) > pa for source in counted):
            prior['complete'] = False
    if data.get('claude_split'):
        data['claude_split'].sort(key=lambda x: (-x['tokens'], x['account']))
    if 'sessions' in data:
        data['sessions'] = sorted(data['sessions'], key=lambda s: (-total(s), s['session']))[:100]
    for e in entries:
        add(data['lifetime'], e)
    accepted_ids = {id(e) for e in accepted}
    for e in entries:
        begin = datetime.fromtimestamp(e['start'], KST)
        finish = datetime.fromtimestamp(e['end'] - 0.000001, KST)
        if begin.date() == finish.date() and 'calendar' in data and begin.date().isoformat() >= calendar_start:
            day = begin.date().isoformat()
            cell = next((x for x in data['calendar'] if x['day'] == day), None)
            if cell is None:
                cell = dict(day=day, tokens=0, requests=0, cost=None)
                data['calendar'].append(cell)
            cell['tokens'] += e['tokens']
        if id(e) in accepted_ids and begin.date() == finish.date() and begin.hour == finish.hour:
            dow = (begin.weekday() + 1) % 7
            cell = next((x for x in data.get('heatmap', []) if x['dow'] == dow and x['hour'] == begin.hour), None)
            if cell is None:
                cell = dict(dow=dow, hour=begin.hour, tokens=0, requests=0, cost=None)
                data.setdefault('heatmap', []).append(cell)
            cell['tokens'] += e['tokens']
    if 'calendar' in data:
        data['calendar'].sort(key=lambda x: x['day'])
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
    # The split looks up every record of the period, so callers that do not show it skip it.
    if origins:
        where = 'e.ts>=? AND e.ts<?'
        args = [a, b]
        if scope:
            kind, _, value = scope.partition(':')
            if kind == 'project' and aliases:
                from .aliases import raw_names_for

                names = raw_names_for(value, aliases)
                if not names:
                    where += ' AND 1=0'
                else:
                    placeholders = ','.join('?' for _ in names)
                    where += f" AND COALESCE(e.project,'미분류') IN ({placeholders})"
                    args.extend(names)
            elif kind in ('route', 'provider', 'model', 'project', 'account'):
                column = (
                    "COALESCE(e.project,'미분류')"
                    if kind == 'project'
                    else account_sql('e')
                    if kind == 'account'
                    else 'e.' + kind
                )
                where += ' AND ' + column + '=?'
                args.append(value)
        rows = c.execute(
            "SELECT CASE WHEN EXISTS(SELECT 1 FROM usage_origins o WHERE o.event_id=e.id AND o.source LIKE 'claude-cloud:%') THEN 'cloud' "
            "WHEN EXISTS(SELECT 1 FROM usage_origins o WHERE o.event_id=e.id AND o.source='telemetry') THEN 'telemetry' "
            "WHEN EXISTS(SELECT 1 FROM usage_origins o WHERE o.event_id=e.id AND o.source='aside') THEN 'aside' ELSE 'local' END origin,"
            'SUM(e.uncached_input+e.cached_input+e.output+e.cache_creation) tokens FROM events e WHERE '
            + where
            + ' GROUP BY 1',
            args,
        )
        data['reconciliation']['origin_tokens'] = {r['origin']: r['tokens'] for r in rows}
    comparison = data.get('compare')
    if comparison:
        ca, cb = stamp(comparison['start']), stamp(comparison['end_exclusive'])
        comparison['unallocated_tokens'] = 0
        shift = a - ca
        for e in entries:
            elapsed = comparison.get('elapsed')
            if elapsed and stamp(elapsed['start']) <= e['start'] and e['end'] <= stamp(elapsed['end_exclusive']):
                add(elapsed, e)
            if not (ca <= e['start'] and e['end'] <= cb):
                continue
            placed = False
            label = series_label(e, group, aliases)
            for p, grid in zip(comparison.get('series', []), data['series']):
                lo = stamp(grid.get('range_start', grid['time'])) - shift
                hi = stamp(grid.get('range_end_exclusive', data['end_exclusive'])) - shift
                if lo <= e['start'] and e['end'] <= hi:
                    add(p['values'].setdefault(label, dict.fromkeys((*TOKENS, 'requests', 'cost', 'unpriced'), 0)), e)
                    if label not in data['labels']:
                        data['labels'].append(label)
                    placed = True
                    break
            if not placed:
                comparison['unallocated_tokens'] += e['tokens']
    for key, which in [('coverage', 'totals'), ('lifetime_coverage', 'lifetime')]:
        if data.get('cost', {}).get(key) is not None:
            r = data[which]
            data['cost'][key] *= r['recorded_tokens'] / r['total_tokens'] if r['total_tokens'] else 1
    return data
