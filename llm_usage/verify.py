"""Read-only reconciliation against original records and retained observations.

Codex request records, Claude transcripts, OpenCode, Antigravity and Devin are
read independently of their ingestion parsers. Retained Codex cumulative points
also verify legacy history and its overlap with native requests.
"""

import hashlib
from itertools import pairwise
import json
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

from .devin import DB_RELS, checkpoint_of as _checkpoint_of, model_name as _model_name, open_db as _devin_db
from .sqlite_ro import open_readonly
from .store import identity as _identity

VERIFY_FORMAT = 5


def reconcile(path, cfg):
    path = Path(path)
    from .verify_sources import reconcile_sources

    return dict(
        codex=_codex(path), antigravity=_antigravity(path, cfg), devin=_devin(path, cfg), **reconcile_sources(path, cfg)
    )


def failed(result):
    codex, agy, dev = result['codex'], result['antigravity'], result['devin']
    return bool(
        codex['mismatches']
        or dev['missing_events']
        or dev['mismatched_events']
        or dev['source_errors']
        or any(
            (result.get(section) or {}).get(k, 0)
            for section in ('codex_original', 'claude', 'opencode', 'aside')
            for k in ('missing_events', 'mismatched_events', 'source_errors', 'source_conflicts')
        )
        or any(
            agy[k]
            for k in (
                'source_errors',
                'source_conflicts',
                'output_split_errors',
                'missing_events',
                'mismatched_events',
                'alias_errors',
            )
        )
    )


def partial(result):
    """A successful comparison may still have unreadable or uncollected evidence."""
    return bool(
        (result.get('antigravity') or {}).get('account_conflicts', 0)
        or any(
            (result.get(s) or {}).get(k, 0)
            for s in ('codex_original', 'claude', 'opencode', 'aside', 'devin', 'antigravity')
            for k in (
                'unreadable_records',
                'pending_files',
                'pending_records',
                'unavailable_sources',
                'unsupported_files',
                'retained_larger',
                'retained_without_current_source',
                'detail_inconsistent_records',
                'detail_conflicts',
            )
        )
        or any(
            (result.get('codex') or {}).get(k, 0)
            for k in (
                'native_pending',
                'native_conflicts',
                'ambiguous_timestamp_sessions',
                'inconsistent_component_sessions',
            )
        )
    )


def _codex_point_expectations(rows, observations):
    previous = None
    reset = invalid = baseline = has_baseline = False
    partial = bool(observations and observations[0][1] != observations[0][2])
    expected_by_id, groups = {}, {}
    last_id = None
    for row, (_, current, last) in zip(rows, observations):
        if current == previous:
            groups[row['id']] = last_id
            continue
        restarted = previous is not None and (current[0] < previous[0] or current[2] < previous[2])
        reset = reset or restarted
        delta = last if previous is None or restarted else tuple(max(0, a - b) for a, b in zip(current, previous))
        if not any(last):
            delta = last
            baseline = has_baseline = True
        else:
            if baseline and delta != last:
                delta = last
            baseline = False
        if delta[0] < delta[1] + delta[3] or delta[2] < delta[4]:
            invalid = True
        if any(delta):
            expected_by_id[row['id']] = delta
        last_id = row['id'] if any(delta) else None
        groups[row['id']] = last_id
        previous = current
    return expected_by_id, groups, reset, partial, invalid, has_baseline


def _check_codex_native_responses(c, responses, counts):
    native_bad = False
    for row in responses:
        counts['native_requests'] += 1
        counts['native_pending'] += not row['projected']
        counts['native_conflicts'] += bool(row['conflict'])
        actual = c.execute(
            'SELECT uncached_input+cached_input+cache_creation,cached_input,output,cache_creation,reasoning FROM events WHERE id=?',
            (row['id'],),
        ).fetchone()
        if row['projected'] and any(json.loads(row['usage'])):
            native_bad = native_bad or actual is None or tuple(actual) != tuple(json.loads(row['usage']))
        elif actual is not None:
            native_bad = True
    return native_bad


def _apply_native_response_links(c, session, rows, responses, groups, expected_by_id):
    times = {r['id']: r['ts'] for r in rows}
    links = {r['id']: set() for r in responses}
    for rid, pid in c.execute(
        'SELECT l.response_id,l.point_id FROM codex_response_links l '
        'JOIN codex_responses r ON r.id=l.response_id WHERE r.session=?',
        (session,),
    ):
        if pid in groups:
            links[rid].add(pid)
    native_bad = False
    for response in responses:
        linked = links[response['id']]
        overlap = not linked and rows and rows[0]['ts'] - 2 <= response['ts'] <= rows[-1]['ts'] + 2
        should_project = not overlap
        if bool(response['projected']) != should_project:
            native_bad = True
        if not should_project:
            continue
        for pid in linked:
            parent = groups[pid]
            if parent and (parent == pid or response['ts'] <= times[parent]):
                expected_by_id.pop(parent, None)
        expected_by_id[response['id']] = tuple(json.loads(response['usage']))
    return native_bad


def _verify_codex_session(c, session, native, counts, failures):
    rows = c.execute('SELECT * FROM codex_points WHERE session=? ORDER BY ts,input,output,id', (session,)).fetchall()
    responses = c.execute('SELECT * FROM codex_responses WHERE session=?', (session,)).fetchall() if native else []
    columns = ('input', 'cached', 'output', 'creation', 'reasoning')
    observations = [
        (row['ts'], tuple(row[k] for k in columns), tuple(row['last_' + k] for k in columns)) for row in rows
    ]
    native_bad = _check_codex_native_responses(c, responses, counts)
    if any(a[0] == b[0] and a[1] != b[1] for a, b in pairwise(observations)):
        counts['ambiguous_timestamp_sessions'] += 1
        if native_bad:
            failures.append({'session': session[:8], 'native_mismatch': True})
        return
    expected_by_id, groups, reset, partial, invalid, has_baseline = _codex_point_expectations(rows, observations)
    if invalid:
        counts['inconsistent_component_sessions'] += 1
        return
    if has_baseline:
        counts['zero_request_baseline_sessions'] += 1
    if responses:
        native_bad = _apply_native_response_links(c, session, rows, responses, groups, expected_by_id) or native_bad
    expected = tuple(sum(v[i] for v in expected_by_id.values()) for i in range(5))
    actual = tuple(
        c.execute(
            'SELECT COALESCE(SUM(uncached_input+cached_input+cache_creation),0),'
            'COALESCE(SUM(cached_input),0),COALESCE(SUM(output),0),COALESCE(SUM(cache_creation),0),COALESCE(SUM(reasoning),0) '
            'FROM events WHERE id IN (SELECT id FROM codex_points WHERE session=?)'
            + (' OR id IN (SELECT id FROM codex_responses WHERE session=?)' if native else ''),
            (session, session) if native else (session,),
        ).fetchone()
    )
    if actual != expected or native_bad:
        failures.append({'session': session[:8], 'actual': actual, 'expected': expected, 'native_mismatch': native_bad})
        return
    if responses:
        counts['matched_native_sessions'] += 1
    counts[
        'matched_counter_reset_sessions'
        if reset
        else 'matched_partial_baseline_sessions'
        if partial
        else 'matched_complete_monotonic_sessions'
    ] += 1


def _codex(path):
    path = Path(path)
    counts = dict(
        matched_complete_monotonic_sessions=0,
        matched_counter_reset_sessions=0,
        matched_partial_baseline_sessions=0,
        ambiguous_timestamp_sessions=0,
        inconsistent_component_sessions=0,
        zero_request_baseline_sessions=0,
        native_requests=0,
        native_pending=0,
        native_conflicts=0,
        matched_native_sessions=0,
    )
    failures = []
    with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)) as c:
        c.row_factory = sqlite3.Row
        c.execute('BEGIN')
        native = bool(c.execute("SELECT 1 FROM sqlite_master WHERE name='codex_responses'").fetchone())
        sessions = {r[0] for r in c.execute('SELECT DISTINCT session FROM codex_points')}
        if native:
            sessions.update(r[0] for r in c.execute('SELECT DISTINCT session FROM codex_responses'))
        for session in sessions:
            _verify_codex_session(c, session, native, counts, failures)
    return {**counts, 'mismatches': len(failures), 'mismatch_samples': failures[:10]}


def _decode(raw):
    offset = 0
    result = {}

    def number():
        nonlocal offset
        n = 0
        shift = 0
        while offset < len(raw) and shift < 70:
            b = raw[offset]
            offset += 1
            n |= (b & 127) << shift
            if b < 128:
                return n
            shift += 7
        raise ValueError('invalid protobuf integer')

    while offset < len(raw):
        tag = number()
        field, wire = divmod(tag, 8)
        if not field:
            raise ValueError('invalid protobuf tag')
        if wire == 0:
            value = number()
        elif wire in (1, 2, 5):
            size = number() if wire == 2 else 8 if wire == 1 else 4
            if offset + size > len(raw):
                raise ValueError('invalid protobuf field')
            value = raw[offset : offset + size]
            offset += size
        else:
            raise ValueError('unsupported protobuf field')
        result[field] = value
    return result


def _alias(api, kind, value):
    return hashlib.sha256(json.dumps(['antigravity', api, kind, value.hex()], sort_keys=True).encode()).hexdigest()


def _original_requests(observations):
    """Independently group source observations by transitive identity overlap."""
    parents = {}

    def root(alias):
        parents.setdefault(alias, alias)
        while parents[alias] != alias:
            parents[alias] = parents[parents[alias]]
            alias = parents[alias]
        return alias

    for ids, _, _, _ in observations:
        for alias in ids[1:]:
            parents[root(alias)] = root(ids[0])
    groups = {}
    for observation in observations:
        groups.setdefault(root(observation[0][0]), []).append(observation)
    original = {}
    conflicts = 0
    for key, rows in groups.items():
        # Completed observations beat partial snapshots. Within a completion class,
        # use one coherent maximal snapshot, not component-wise sums of copies.
        best = max(rows, key=lambda r: (r[3], r[1][2], r[1][0] + r[1][1] + r[1][3], r[1]))
        conflict = False
        for completed in (False, True):
            values = sorted({r[1] for r in rows if r[3] == completed})
            for i, left in enumerate(values):
                for right in values[i + 1 :]:
                    if not (all(a <= b for a, b in zip(left, right)) or all(a >= b for a, b in zip(left, right))):
                        conflict = True
        conflicts += int(conflict)
        original[key] = (sorted({alias for r in rows for alias in r[0]}), best[1], min(r[2] for r in rows))
    return original, len(observations) - len(groups), conflicts


def _scan_antigravity_dbs(paths):
    observations = []
    errors = split_errors = 0
    for source in sorted(paths):
        try:
            with closing(open_readonly(source)) as c:
                c.execute('BEGIN')
                for (raw,) in c.execute('SELECT metadata FROM steps WHERE metadata IS NOT NULL'):
                    try:
                        metadata = _decode(raw)
                        usage = _decode(metadata.get(9, b''))
                        if not usage:
                            continue
                        ids = [
                            _alias(usage.get(6, 0), kind, usage[k])
                            for k, kind in ((11, 'response'), (12, 'provider-message'), (7, 'message'))
                            if usage.get(k)
                        ]
                        if not ids:
                            raise ValueError('missing identity')
                        stamp = _decode(metadata.get(1) or metadata.get(32) or b'')
                        if not stamp.get(1):
                            raise ValueError('missing timestamp')
                        timestamp = stamp[1] + stamp.get(2, 0) / 10**9
                        values = tuple(usage.get(k, 0) for k in (2, 5, 3, 4, 9))
                        if 10 in usage and values[2] != values[4] + usage[10]:
                            split_errors += 1
                        completed = bool(_decode(metadata.get(8, b'')).get(1))
                        observations.append((ids, values, timestamp, completed))
                    except (ValueError, TypeError, AttributeError, KeyError, OverflowError):
                        errors += 1
        except (OSError, sqlite3.Error):
            errors += 1
    return observations, errors, split_errors


def _antigravity(path, settings):
    from .antigravity import roots
    from .antigravity_accounts import eligible_homes, home_candidates, inspect

    homes = [inspect(h) for h in home_candidates(settings)]
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True)) as c:
        candidates = eligible_homes(c, homes)

    paths = set()
    for _name, root, _optional in roots(settings, candidates=candidates):
        if root.is_dir():
            paths.update(root.glob('*.db'))
        elif root.is_file():
            paths.add(root)
    observations, errors, split_errors = _scan_antigravity_dbs(paths)
    original, duplicates, conflicts = _original_requests(observations)
    missing = wrong = alias_errors = matched = account_mismatches = account_conflicts = 0
    used = set()
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True)) as c:
        c.execute('BEGIN')
        c.row_factory = sqlite3.Row
        for ids, values, timestamp in original.values():
            mapped = dict(
                c.execute(
                    'SELECT alias,request_id FROM antigravity_request_aliases WHERE alias IN ('
                    + ','.join('?' for _ in ids)
                    + ')',
                    ids,
                )
            )
            keys = set(mapped.values())
            if not keys:
                missing += 1
                continue
            if len(keys) != 1 or len(mapped) != len(ids):
                alias_errors += 1
                continue
            key = next(iter(keys))
            if key in used:
                alias_errors += 1
                continue
            used.add(key)
            actual = c.execute(
                "SELECT e.uncached_input,e.cached_input,e.output,e.cache_creation,e.reasoning,e.ts,e.account,"
                "r.id AS request_id,json_extract(r.data,'$.account') AS owner,"
                "json_extract(r.data,'$.account_conflict') AS account_conflict FROM events e "
                "LEFT JOIN antigravity_requests r ON r.id=e.id WHERE e.id=? AND e.route='antigravity'",
                (key,),
            ).fetchone()
            if actual and actual['account_conflict']:
                account_conflicts += 1
            if actual is None:
                missing += 1
            elif actual['request_id'] is None or actual['account'] != actual['owner']:
                account_mismatches += 1
                wrong += 1
            elif tuple(actual[:5]) != values or abs(actual[5] - timestamp) > 1e-6:
                wrong += 1
            else:
                matched += 1
        retained = {r[0] for r in c.execute("SELECT id FROM events WHERE route='antigravity'")}
    return dict(
        source_dbs=len(paths),
        original_requests=len(original),
        duplicate_source_rows=duplicates,
        source_errors=errors,
        source_conflicts=conflicts,
        output_split_errors=split_errors,
        missing_events=missing,
        mismatched_events=wrong,
        account_mismatches=account_mismatches,
        account_conflicts=account_conflicts,
        alias_errors=alias_errors,
        retained_without_current_source=len(retained - used),
        matched_requests=matched,
        input=sum(v[1][0] for v in original.values()),
        cached=sum(v[1][1] for v in original.values()),
        output=sum(v[1][2] for v in original.values()),
        cache_creation=sum(v[1][3] for v in original.values()),
        reasoning=sum(v[1][4] for v in original.values()),
    )


def _parse_devin_message(raw, expected, unreadable):
    rid = None
    try:
        message = json.loads(raw)
        if message.get('role') != 'assistant':
            return
        m = message.get('metadata')
        if not isinstance(m, dict) or not isinstance(m.get('metrics'), dict):
            return
        rid, t = m.get('request_id'), m['metrics']
        if not isinstance(rid, str) or not rid:
            raise ValueError('missing request ID')
        vals = tuple(
            int(t.get(k) or 0) for k in ('input_tokens', 'cache_read_tokens', 'output_tokens', 'cache_creation_tokens')
        )
        if any(vals):
            expected.setdefault(rid, (_model_name(m.get('generation_model')) or 'unknown', *vals))
    except (ValueError, TypeError, AttributeError, OverflowError, RecursionError):
        unreadable.append(rid)


def _read_devin_db(dbfile, checkpoints, expected, unreadable, counts):
    key = 'devin:' + str(dbfile)
    saved = _checkpoint_of(checkpoints.get(key, 0))
    checkpoint = saved['row_id']
    try:
        inode = dbfile.stat().st_ino
        src, tmp = _devin_db(dbfile)
    except (OSError, sqlite3.Error):
        if counts is None:
            raise
        counts['source_errors'] += 1
        return
    try:
        src.execute('BEGIN')
        top = src.execute('SELECT COALESCE(MAX(row_id),0) FROM message_nodes').fetchone()[0]
        if counts is not None:
            counts['source_files'] += 1
            if key not in checkpoints or top < checkpoint or saved.get('inode') not in (None, inode):
                counts['pending_files'] += 1
                checkpoint = 0
        for row_id, raw in src.execute('SELECT row_id,chat_message FROM message_nodes ORDER BY row_id'):
            if row_id > checkpoint:
                if counts is not None:
                    counts['pending_records'] += 1
                continue
            _parse_devin_message(raw, expected, unreadable)
    except sqlite3.Error:
        if counts is None:
            raise
        counts['source_errors'] += 1
    finally:
        src.close()
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)


def _devin_expected(cfg, checkpoints, unreadable=None, counts=None):
    unreadable = [] if unreadable is None else unreadable
    found = {Path(s['path']) for s in cfg.get('sources', []) if s.get('kind') == 'devin'}
    for home in cfg.get('homes', []):
        for rel in DB_RELS:
            p = Path(home) / rel
            if p.exists() or 'devin:' + str(p) in checkpoints:
                found.add(p)
    expected = {}
    for dbfile in sorted(found):
        if not dbfile.is_file():
            if counts is not None:
                counts['unavailable_sources'] += 1
            continue
        _read_devin_db(dbfile, checkpoints, expected, unreadable, counts)
    return expected


def _devin(path, cfg):
    result = dict(
        source_files=0,
        source_errors=0,
        missing_events=0,
        mismatched_events=0,
        requests=0,
        pending_files=0,
        pending_records=0,
        unavailable_sources=0,
        retained_without_current_source=0,
    )
    try:
        with closing(open_readonly(path)) as c:
            c.execute('BEGIN')
            checkpoints = {
                k: json.loads(v)
                for k, v in c.execute("SELECT key,data FROM state WHERE key LIKE 'devin:%' AND key <> 'devin:plan'")
            }
            unreadable = []
            expected = _devin_expected(cfg, checkpoints, unreadable, result)
            result['requests'] = len(expected)
            result['source_errors'] += len(unreadable)
            for rid, want in expected.items():
                row = c.execute(
                    'SELECT model,uncached_input,cached_input,output,cache_creation FROM events WHERE id=?',
                    (_identity('devin', rid),),
                ).fetchone()
                if row is None:
                    result['missing_events'] += 1
                elif tuple(row[1:]) != want[1:] or row[0] != want[0]:
                    result['mismatched_events'] += 1
            stored = c.execute("SELECT COUNT(*) FROM events WHERE route='devin'").fetchone()[0]
            result['retained_without_current_source'] = max(0, stored - len(expected) + result['missing_events'])
    except (OSError, sqlite3.Error):
        result['source_errors'] += 1
    return result
