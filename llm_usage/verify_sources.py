"""Read original numeric usage independently of the ingestion parsers.

Only committed file prefixes / database checkpoints are compared. Appends and
replacement files still awaiting ingestion are reported as pending, and missing
historical snapshots never justify reducing retained usage. No message content
or native account identifiers leave this reader.
"""

import errno
import hashlib
import json
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from .claude_accounts import transcript_sources
from .record_files import RecordReadError, compressed, open_record, scan_record_tree
from .sqlite_ro import file_identity, open_readonly
from .store import identity, stamp

VALUES = ('uncached_input', 'cached_input', 'output', 'cache_creation', 'reasoning')


# The check keeps one entry per original request until it compares them with the DB: a
# few hundred thousand of them. Slots and tuples for the small sets (a request names one
# model and one session almost always) keep that to a fraction of dicts holding sets.
class _CodexWant:
    __slots__ = ('accounts', 'models', 'numbers', 'observed', 'session')

    def __init__(self, session, numbers, observed, models, accounts):
        self.session = session
        self.numbers = numbers
        self.observed = observed
        self.models = models
        self.accounts = accounts


class _ClaudeWant:
    __slots__ = ('models', 'numbers', 'observed', 'pairs', 'parent', 'sessions')

    def __init__(self, numbers, observed, pairs, models, sessions, parent):
        self.numbers = numbers
        self.observed = observed
        self.pairs = pairs
        self.models = models
        self.sessions = sessions
        self.parent = parent


def _one(value):
    """A one-member set as a tuple; like a set, refuses an unhashable value (a malformed record)."""
    hash(value)
    return (value,)


def _with(values, value):
    hash(value)
    return values if value in values else (*values, value)


def _shared(value):
    """One string object for the model and session names repeated across many records."""
    return sys.intern(value) if type(value) is str else value


def _counts():
    return dict(
        source_files=0,
        requests=0,
        matched_requests=0,
        missing_events=0,
        mismatched_events=0,
        source_errors=0,
        unreadable_records=0,
        pending_files=0,
        pending_records=0,
        unavailable_sources=0,
        unsupported_files=0,
        retained_larger=0,
        retained_without_current_source=0,
        read_retries=0,
        detail_inconsistent_records=0,
        source_conflicts=0,
        detail_conflicts=0,
    )


def _number(value):
    if value is None:
        return 0
    if type(value) is not int or not 0 <= value <= 2**63 - 1:
        raise ValueError('invalid counter')
    return value


def _prefix(path, checkpoint):
    """Whether the currently available file still contains the committed prefix."""
    stat = path.stat()
    offset = checkpoint.get('offset', 0)
    if compressed(path):
        return all(
            checkpoint.get(k) == v
            for k, v in (('size', stat.st_size), ('mtime', stat.st_mtime_ns), ('inode', stat.st_ino))
        )
    if checkpoint.get('inode') != stat.st_ino or stat.st_size < offset:
        return False
    with path.open('rb') as f:
        f.seek(max(0, offset - 64))
        tail = f.read(min(offset, 64))
    if checkpoint.get('tail'):
        return hashlib.sha256(tail).hexdigest() == checkpoint['tail']
    return not offset or tail.endswith(b'\n')


def _committed_lines(path, checkpoint, counts):
    """Reopen a transiently unreadable stream once, at the next unprocessed byte."""
    offset = checkpoint.get('offset', 0)
    position = 0
    for attempt in range(2):
        try:
            if not _prefix(path, checkpoint):
                counts['pending_files'] += 1
                return
            with open_record(path) as f:
                if position:
                    f.seek(position)
                while position < offset:
                    raw = f.readline()
                    end = f.tell()
                    if not raw or not raw.endswith(b'\n') or end > offset:
                        raise ValueError('incomplete committed prefix')
                    position = end
                    yield raw
                pending = bool(f.read(1))
            counts['pending_files'] += int(pending)
            return
        except OSError as exc:
            if attempt or exc.errno != errno.ENOMEM:
                raise
            counts['read_retries'] += 1


def _codex(data, state, expected, conflicts):
    kind = data.get('type')
    payload = data.get('payload') or {}
    ts = stamp(data.get('timestamp'))
    if kind == 'session_meta' and not state.get('session'):
        state.update(
            session=payload.get('id') or payload.get('session_id'), provider=payload.get('model_provider') or 'openai'
        )
        creator = payload.get('creator_account_id')
        if isinstance(creator, str) and re.fullmatch(r'[A-Za-z0-9-]{1,100}', creator):
            state['account'] = 'codex-account:' + identity(creator)
        if payload.get('forked_from_id'):
            state['fork'] = stamp(payload.get('timestamp') or data.get('timestamp'))
    elif kind == 'turn_context':
        if not state.get('fork') or (ts or state['fork']) >= state['fork']:
            state['own_turn'] = True
            if payload.get('model'):
                state['model'] = _shared(payload['model'])
    elif kind == 'token_usage_record':
        if not state.get('session') or not ts:
            return
        if state.get('fork') and (ts < state['fork'] or not state.get('own_turn')):
            return
        rid = payload.get('response_id')
        usage = payload.get('usage')
        if not isinstance(rid, str) or not re.fullmatch(r'[A-Za-z0-9._:/-]{1,200}', rid):
            raise ValueError('invalid identity')
        if not isinstance(usage, dict) or not {'input_tokens', 'output_tokens'} <= usage.keys():
            raise ValueError('missing usage')
        numbers = tuple(
            _number(usage.get(k))
            for k in (
                'input_tokens',
                'cached_input_tokens',
                'output_tokens',
                'cache_write_input_tokens',
                'reasoning_output_tokens',
            )
        )
        inp, cached, out, creation, reasoning = numbers
        if inp < cached + creation or out < reasoning:
            raise ValueError('inconsistent components')
        route = 'codex' if state['provider'] == 'openai' else 'codex:' + state['provider']
        key = identity('codex-response', route, rid)
        # The session of a file never changes once set: hash it once, share the string.
        if 'session_key' not in state:
            state['session_key'] = identity(state['session'])
        session = state['session_key']
        observed = int(usage.get('reasoning_output_tokens') is not None)
        old = expected.get(key)
        if old is not None:
            if old.session != session or old.numbers != numbers:
                conflicts.add(key)
            else:
                old.observed = max(old.observed, observed)
                if state.get('model'):
                    old.models = _with(old.models, state['model'])
                if state.get('account'):
                    old.accounts = _with(old.accounts, state['account'])
        else:
            expected[key] = _CodexWant(
                session,
                numbers,
                observed,
                _one(state.get('model') or 'unknown'),
                _one(state['account']) if state.get('account') else (),
            )


def _claude_component(usage):
    numbers = tuple(
        _number(usage.get(k))
        for k in ('input_tokens', 'cache_read_input_tokens', 'output_tokens', 'cache_creation_input_tokens')
    )
    output = usage.get('output_tokens_details') or {}
    raw = output.get('thinking_tokens', usage.get('reasoning_output_tokens'))
    bad = False
    try:
        reasoning = _number(raw)
        observed = int(raw is not None)
        if reasoning > numbers[2]:
            raise ValueError('thinking exceeds output')
    except ValueError:
        reasoning = observed = 0
        bad = True
    ttl = usage.get('cache_creation') or {}
    pair = None
    if all(ttl.get(k) is not None for k in ('ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens')):
        try:
            pair = tuple(_number(ttl[k]) for k in ('ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'))
            if sum(pair) != numbers[3]:
                # Several model calls in one response: the top split is the first call's,
                # the calls' own splits add up to the total.
                calls = [p for p in usage.get('iterations') or [] if isinstance(p, dict) and p.get('type') == 'message']
                split = []
                for call in calls:
                    detail = call['cache_creation']
                    five, hour = (detail[k] for k in ('ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'))
                    if five is None or hour is None:
                        raise ValueError('missing cache split')
                    five, hour = _number(five), _number(hour)
                    if call.get('cache_creation_input_tokens') is not None and five + hour != _number(
                        call['cache_creation_input_tokens']
                    ):
                        raise ValueError('call cache split differs')
                    split.append((five, hour))
                pair = tuple(map(sum, zip(*split)))
                if not calls or sum(pair) != numbers[3]:
                    raise ValueError('cache split differs')
        except (ValueError, TypeError, KeyError, AttributeError):
            pair = None
            bad = True
    return (*numbers, reasoning), observed, pair, bad


def _claude(data, route, expected, bad_details):
    if data.get('type') != 'assistant' or not stamp(data.get('timestamp')):
        return
    message = data.get('message') or {}
    usage = message.get('usage')
    mid = message.get('id')
    if not usage or not mid:
        return
    iterations = usage.get('iterations') or []
    if not isinstance(iterations, list):
        raise ValueError('invalid iterations')
    children = [(i, p) for i, p in enumerate(iterations) if isinstance(p, dict) and p.get('type') == 'advisor_message']
    parent = identity(route, mid)
    parts = [(parent, usage, message.get('model') or 'unknown', None)]
    parts.extend(
        (identity('claude-advisor', route, mid, i), p, p.get('model') or 'unknown', parent) for i, p in children
    )
    for key, part, model, owner in parts:
        numbers, observed, pair, bad = _claude_component(part)
        if bad:
            bad_details.add(key)
        if not any(numbers) and not owner and not children:
            continue
        model = _shared(model)
        session = _shared(data.get('sessionId') or data.get('session_id'))
        old = expected.get(key)
        if old is None:
            expected[key] = _ClaudeWant(
                numbers,
                observed,
                _one(pair) if pair else (),
                _one(model),
                _one(session) if session else (),
                owner,
            )
            continue
        previous = old.numbers
        if numbers[3] > previous[3]:
            old.pairs = _one(pair) if pair else ()
        elif numbers[3] == previous[3] and pair:
            old.pairs = _with(old.pairs, pair)
        if numbers[2] > previous[2]:
            old.observed = observed
        elif numbers[2] == previous[2]:
            old.observed = max(old.observed, observed)
        old.numbers = tuple(max(a, b) for a, b in zip(previous, numbers))
        old.models = _with(old.models, model)
        if session:
            old.sessions = _with(old.sessions, session)


def _compare_codex(c, expected, counts):
    counts['requests'] = len(expected)
    exists = c.execute("SELECT 1 FROM sqlite_master WHERE name='codex_responses'").fetchone()
    for key, want in expected.items():
        source = c.execute('SELECT * FROM codex_responses WHERE id=?', (key,)).fetchone() if exists else None
        if source is None:
            counts['missing_events'] += 1
            continue
        wrong = (
            tuple(json.loads(source['usage'])) != want.numbers
            or source['session'] != want.session
            or source['model'] not in want.models
            or source['reasoning_observed'] < want.observed
        )
        if want.accounts:
            wrong = wrong or source['account'] not in want.accounts
        if not source['projected']:
            counts['pending_records'] += 1
            counts['mismatched_events'] += int(wrong)
            continue
        event = c.execute('SELECT * FROM events WHERE id=?', (key,)).fetchone()
        if event is None and any(want.numbers):
            counts['missing_events'] += 1
            continue
        if event:
            inp, cached, out, creation, reasoning = want.numbers
            wrong = wrong or tuple(event[k] for k in VALUES) != (
                inp - cached - creation,
                cached,
                out,
                creation,
                reasoning,
            )
            wrong = wrong or event['model'] not in want.models or event['reasoning_observed'] < want.observed
            wrong = wrong or identity(event['session']) != want.session
            if want.accounts:
                wrong = wrong or event['account'] not in want.accounts
        counts['mismatched_events' if wrong else 'matched_requests'] += 1


def _compare_claude(c, expected, counts):
    counts['requests'] = len(expected)
    counts['advisor_calls'] = sum(bool(v.parent) for v in expected.values())
    for key, want in expected.items():
        row = c.execute('SELECT * FROM events WHERE id=?', (key,)).fetchone()
        if row is None:
            counts['missing_events'] += 1
            continue
        actual = tuple(row[k] for k in VALUES)
        numbers = want.numbers
        wrong = any(a < b for a, b in zip(actual, numbers)) or row['model'] not in want.models
        wrong = wrong or row['parent_id'] != want.parent or row['requests'] != int(not want.parent)
        wrong = wrong or row['advisor_calls'] != int(bool(want.parent))
        if want.sessions:
            wrong = wrong or row['session'] not in want.sessions
        if want.parent:
            parent = c.execute('SELECT account,session FROM events WHERE id=?', (want.parent,)).fetchone()
            wrong = (
                wrong or parent is None or (parent['account'], parent['session']) != (row['account'], row['session'])
            )
        if actual[2] == numbers[2]:
            wrong = wrong or row['reasoning_observed'] < want.observed
        wrong = (
            wrong
            or sum(row[k] for k in ('cache_creation_5m', 'cache_creation_1h', 'cache_creation_unknown')) != actual[3]
        )
        counts['detail_conflicts'] += int(bool(row['cache_ttl_conflict']) or len(want.pairs) > 1)
        if row['cache_ttl_conflict']:
            wrong = (
                wrong
                or row['cache_creation_5m'] != 0
                or row['cache_creation_1h'] != 0
                or row['cache_ttl_observed'] != 0
            )
        if actual[3] == numbers[3] and want.pairs:
            if len(want.pairs) > 1:
                wrong = wrong or not row['cache_ttl_conflict'] or row['cache_creation_unknown'] != actual[3]
            elif not row['cache_ttl_conflict']:
                pair = want.pairs[0]
                wrong = (
                    wrong
                    or (row['cache_creation_5m'], row['cache_creation_1h']) != pair
                    or not row['cache_ttl_observed']
                )
        counts['retained_larger'] += int(not wrong and actual != numbers)
        counts['mismatched_events' if wrong else 'matched_requests'] += 1


def _opencode(c, sources, checkpoints):
    counts = _counts()
    expected = {}
    for path in sorted({Path(s['path']) for s in sources if s.get('kind') == 'opencode'}):
        if not path.exists():
            counts['unavailable_sources'] += 1
            continue
        counts['source_files'] += 1
        key = 'opencode:' + str(path)
        checkpoint = checkpoints.get(key)
        if checkpoint is None:
            counts['pending_files'] += 1
            continue
        try:
            with closing(open_readonly(path)) as source:
                source.execute('BEGIN')
                top = source.execute('SELECT COALESCE(MAX(time_updated),0) FROM message').fetchone()[0]
                if checkpoints.get(key + ':file-id') != file_identity(path) or top < checkpoint:
                    counts['pending_files'] += 1
                    continue
                for mid, updated, raw in source.execute('SELECT id,time_updated,data FROM message'):
                    if updated > checkpoint:
                        counts['pending_records'] += 1
                        continue
                    try:
                        data = json.loads(raw)
                        usage = data.get('tokens')
                        if data.get('role') != 'assistant' or not usage:
                            continue
                        cache = usage.get('cache') or {}
                        reason = _number(usage.get('reasoning'))
                        numbers = (
                            _number(usage.get('input')),
                            _number(cache.get('read')),
                            _number(usage.get('output')) + reason,
                            _number(cache.get('write')),
                            reason,
                        )
                        if not any(numbers):
                            continue
                        if usage.get('total') is not None and _number(usage['total']) != sum(numbers[:4]):
                            counts['detail_inconsistent_records'] += 1
                        key = identity('opencode', mid)
                        item = dict(
                            numbers=numbers,
                            models={data.get('modelID') or 'unknown'},
                            observed=int(usage.get('reasoning') is not None),
                        )
                        if key in expected:
                            old = expected[key]
                            old['models'].update(item['models'])
                            if numbers[2] > old['numbers'][2]:
                                old['observed'] = item['observed']
                            elif numbers[2] == old['numbers'][2]:
                                old['observed'] = max(old['observed'], item['observed'])
                            old['numbers'] = tuple(max(a, b) for a, b in zip(old['numbers'], numbers))
                        else:
                            expected[key] = item
                    except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
                        counts['unreadable_records'] += 1
        except (OSError, sqlite3.Error):
            counts['source_errors'] += 1
    counts['requests'] = len(expected)
    for key, want in expected.items():
        row = c.execute('SELECT * FROM events WHERE id=?', (key,)).fetchone()
        if row is None:
            counts['missing_events'] += 1
            continue
        actual = tuple(row[k] for k in VALUES)
        wrong = any(a < b for a, b in zip(actual, want['numbers'])) or row['model'] not in want['models']
        if actual[2] == want['numbers'][2]:
            wrong = wrong or row['reasoning_observed'] < want['observed']
        counts['retained_larger'] += int(not wrong and actual != want['numbers'])
        counts['mismatched_events' if wrong else 'matched_requests'] += 1
    return counts


ASIDE_ROUTES = {'openai-codex': 'codex', 'claude-code': 'claude-code'}
ASIDE_SAFE = re.compile(r'[A-Za-z0-9._:/() -]{1,200}')


def _aside_line(data, session, expected):
    """One Aside assistant line -> its expected request, keyed as the collector keys it."""
    from .aside import TIMESTAMP_LIMIT

    if not isinstance(data, dict) or data.get('role') != 'assistant' or not isinstance(data.get('usage'), dict):
        return
    route = ASIDE_ROUTES.get(data.get('provider'))
    if route is None:
        return
    usage = data['usage']
    ts = data.get('timestamp')
    if type(ts) not in (int, float) or not 0 < ts < TIMESTAMP_LIMIT:
        raise ValueError('invalid time')
    model, rid = data.get('model'), data.get('responseId')
    if not isinstance(model, str) or not ASIDE_SAFE.fullmatch(model):
        raise ValueError('invalid model')
    if rid is not None and (not isinstance(rid, str) or not ASIDE_SAFE.fullmatch(rid)):
        raise ValueError('invalid identity')
    numbers = tuple(_number(usage.get(k)) for k in ('input', 'cacheRead', 'output', 'cacheWrite', 'reasoning'))
    if numbers[4] > numbers[2]:
        raise ValueError('reasoning exceeds output')
    raw_hour = usage.get('cacheWrite1h')
    hour = _number(raw_hour)
    pair = (numbers[3] - hour, hour) if raw_hour is not None and hour <= numbers[3] else None
    if not any(numbers):
        return
    key = identity(route, rid) if rid and route == 'claude-code' else identity('aside', route, rid or f'{session}:{ts}')
    want = expected.setdefault(
        key, dict(route=route, numbers=numbers, pairs=set(), models=set(), sessions=set(), observed=0)
    )
    previous = want['numbers']
    if numbers[3] > previous[3]:
        want['pairs'].clear()
    if numbers[3] >= previous[3] and pair is not None:
        want['pairs'].add(pair)
    observed = int(usage.get('reasoning') is not None)
    if numbers[2] > previous[2]:
        want['observed'] = observed
    elif numbers[2] == previous[2]:
        want['observed'] = max(want['observed'], observed)
    want['numbers'] = tuple(max(a, b) for a, b in zip(previous, numbers))
    want['models'].add(model)
    # A branch of a session repeats its responses in another session's folder.
    want['sessions'].add(session)


def _aside(c, cfg, checkpoints):
    """Aside's session files against the requests stored from them (both subscriptions)."""
    from .aside import roots

    counts = _counts()
    expected = {}
    for _, root in roots(cfg):
        if not root.exists():
            counts['unavailable_sources'] += 1
            continue
        scanned, scanned_unsupported = scan_record_tree(root)
        counts['unsupported_files'] += scanned_unsupported
        # Every record file the collector reads there; a session is the folder a file sits in.
        for path, _ in scanned:
            counts['source_files'] += 1
            checkpoint = checkpoints.get('file:' + str(path))
            if not checkpoint:
                counts['pending_files'] += 1
                continue
            session = 'aside-' + identity('aside-session', path.parent.name)[:24]
            try:
                for raw in _committed_lines(path, checkpoint, counts):
                    try:
                        _aside_line(json.loads(raw), session, expected)
                    except (ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
                        counts['unreadable_records'] += 1
            except (OSError, EOFError, ValueError, RecordReadError):
                counts['source_errors'] += 1
    counts['requests'] = len(expected)
    for key, want in expected.items():
        row = c.execute('SELECT * FROM events WHERE id=?', (key,)).fetchone()
        if row is None:
            counts['missing_events'] += 1
            continue
        actual = tuple(row[k] for k in VALUES)
        wrong = any(a < b for a, b in zip(actual, want['numbers'])) or row['route'] != want['route']
        wrong = wrong or row['requests'] != 1 or row['parent_id'] is not None
        transcript = (
            want['route'] == 'claude-code'
            and c.execute(
                "SELECT 1 FROM usage_origins WHERE event_id=? AND (source='local' OR source LIKE 'claude-cloud:%')",
                (key,),
            ).fetchone()
        )
        if not transcript:
            wrong = wrong or row['model'] not in want['models'] or row['session'] not in want['sessions']
        if actual[2] == want['numbers'][2]:
            wrong = wrong or row['reasoning_observed'] < want['observed']
        wrong = wrong or (
            sum(row[k] for k in ('cache_creation_5m', 'cache_creation_1h', 'cache_creation_unknown')) != actual[3]
        )
        pairs = want['pairs'] if actual[3] == want['numbers'][3] else set()
        conflict = bool(row['cache_ttl_conflict'])
        counts['detail_conflicts'] += int(conflict or len(pairs) > 1)
        saved_pair = (row['cache_creation_5m'], row['cache_creation_1h'])
        if conflict:
            wrong = wrong or saved_pair != (0, 0) or row['cache_ttl_observed'] != 0
        elif pairs:
            wrong = wrong or len(pairs) > 1 or saved_pair not in pairs or not row['cache_ttl_observed']
        counts['retained_larger'] += int(not wrong and actual != want['numbers'])
        counts['mismatched_events' if wrong else 'matched_requests'] += 1
    return counts


def reconcile_sources(path, cfg):
    result = {k: _counts() for k in ('codex_original', 'claude')}
    visited = set()
    with closing(open_readonly(Path(path))) as c:
        c.row_factory = sqlite3.Row
        c.execute('BEGIN')
        checkpoints = {
            k: json.loads(v)
            for k, v in c.execute(
                "SELECT key,data FROM state WHERE key LIKE 'file:%' OR key LIKE 'opencode:%' OR key='claude_homes_observed'"
            )
        }
        sources = transcript_sources(cfg, checkpoints.get('claude_homes_observed', []))
        # One service at a time: its requests are compared and released before the next
        # service's files are read, so the two never sit in memory together.
        for route in ('codex', 'claude-code'):
            counts = result['codex_original' if route == 'codex' else 'claude']
            expected = {}
            empty_roots = []
            flagged = set()  # Codex: conflicting copies; Claude: inconsistent details
            for source in sources:
                if source.get('kind') != 'jsonl' or source.get('route') != route:
                    continue
                root = Path(source['path'])
                if not root.is_dir():
                    counts['unavailable_sources'] += 1
                    continue
                scanned, scanned_unsupported = scan_record_tree(root)
                counts['unsupported_files'] += scanned_unsupported
                paths = [p for p, _ in scanned]
                if not paths:
                    empty_roots.append(root)
                for path in paths:
                    resolved = path.resolve()
                    if resolved in visited:
                        continue
                    visited.add(resolved)
                    counts['source_files'] += 1
                    checkpoint = checkpoints.get('file:' + str(path))
                    if not checkpoint:
                        counts['pending_files'] += 1
                        continue
                    state = {}
                    try:
                        for raw in _committed_lines(path, checkpoint, counts):
                            try:
                                data = json.loads(raw)
                                if route == 'codex':
                                    _codex(data, state, expected, flagged)
                                else:
                                    _claude(data, route, expected, flagged)
                            except (ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
                                counts['unreadable_records'] += 1
                    except (OSError, EOFError, ValueError, RecordReadError):
                        counts['source_errors'] += 1
            if route == 'codex':
                counts['source_conflicts'] = len(flagged)
                _compare_codex(c, expected, counts)
            else:
                counts['detail_inconsistent_records'] = len(flagged)
                _compare_claude(c, expected, counts)
            # Checkpoints can disappear when the collector prunes deleted files.
            # Count only requests that actually came from these transcript sources.
            if route == 'codex':
                keys = (
                    c.execute('SELECT id FROM codex_responses')
                    if c.execute("SELECT 1 FROM sqlite_master WHERE name='codex_responses'").fetchone()
                    else ()
                )
            else:
                keys = c.execute(
                    "SELECT o.event_id FROM usage_origins o JOIN events e ON e.id=o.event_id "
                    "WHERE o.source='local' AND e.route='claude-code'"
                )
            retained = sum(key not in expected for (key,) in keys)
            counts['retained_without_current_source'] = retained
            for root in empty_roots:
                if (retained and not counts['source_files']) or any(k.startswith(f'file:{root}/') for k in checkpoints):
                    counts['unavailable_sources'] += 1
            del expected, flagged
        result['opencode'] = _opencode(c, sources, checkpoints)
        result['aside'] = _aside(c, cfg, checkpoints)
    return result
