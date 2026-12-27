"""Incremental, restart-safe local collectors. No transcript text is persisted."""

from contextlib import nullcontext
from typing import Any

import faulthandler
import fcntl
import hashlib
import json
import os
import re
import socket
import sqlite3
import time
from pathlib import Path

from .config import local_path, with_local
from .limits import codex_limits, poll_limits
from .provider_status import poll as poll_provider_status
from .record_files import (
    RecordReadError,
    compressed,
    open_record,
    scan_record_tree,
)
from .store import Store, identity, project_label, stamp
from .util import log_exception, prefix_bounds
from .collect_backfill import (
    _codex_kind,
    _codex_meta,
    backfill_attribution,
    backfill_devin,
    backfill_jsonl,
    backfill_opencode,
    prepare_normalization,
)
from .collect_sources import (
    DAY,
    HEARTBEAT_SECONDS,
    RETRY_AFTER_FAILURE,
    check_hook_versions,
    collect_antigravity_tokens,
    collect_opencode,
    collect_status,
    prune_stale_file_state,
    report_local_settings,
    status_files,
    status_route,
    write_summaries,
)

__all__ = [
    'DAY',
    'HEARTBEAT_SECONDS',
    'PARSER_VERSION',
    'RECORD_ERRORS',
    'RETRY_AFTER_FAILURE',
    'SQL_RECORD_ERRORS',
    '_codex_kind',
    '_codex_meta',
    'arm_stack_dump',
    'backfill_attribution',
    'backfill_devin',
    'backfill_jsonl',
    'backfill_opencode',
    'changed_files',
    'check_hook_versions',
    'collect_antigravity_tokens',
    'collect_file',
    'collect_local',
    'collect_opencode',
    'collect_status',
    'due',
    'file_parser_version',
    'keep_alive',
    'local_sources',
    'model_provider',
    'parse_line',
    'prepare_normalization',
    'prune_stale_file_state',
    'repair_provider_labels',
    'report_local_settings',
    'retire_legacy_sources',
    'run',
    'sd_notify',
    'status_files',
    'status_route',
    'sync_thresholds',
    'write_summaries',
]

# What one malformed record can raise. A value SQLite cannot bind or store (a list where a
# session id belongs, a NaN time) fails only its own statement, so the record is counted
# as unreadable and the rest of the source is still read.
SQL_RECORD_ERRORS = (sqlite3.IntegrityError, sqlite3.ProgrammingError, sqlite3.InterfaceError, sqlite3.DataError)
# RecursionError: a line nested deeper than the JSON parser follows is one unreadable record
# too, not a reason to stop reading its file and every file after it.
RECORD_ERRORS = (ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError, *SQL_RECORD_ERRORS)

# 4 reads the reasoning effort (Codex turn settings, Claude responses) from records read before.
PARSER_VERSION = 4


def model_provider(model: Any) -> Any:
    m = (model or "").lower()
    for provider, terms in [
        ('Anthropic', ('claude',)),
        ('OpenAI', ('gpt', 'o1', 'o3', 'o4', 'codex')),
        ('Google', ('gemini',)),
        ('Meta', ('muse-spark',)),
        ('Z.ai', ('glm',)),
        ('MiniMax', ('minimax',)),
        ('Moonshot', ('kimi', 'moonshot')),
        ('Alibaba', ('qwen',)),
        ('DeepSeek', ('deepseek',)),
        ('Cognition', ('swe',)),
    ]:
        if any(term in m for term in terms):
            return provider
    return 'Unknown'


def repair_provider_labels(store: Any) -> None:
    with store.connect() as c:
        if store.state(c, 'provider-labels-v2'):
            return
        # Stored model IDs remain useful even if the original tool removed its message.
        for table in ('events', 'codex_points'):
            rows = c.execute(
                f"SELECT DISTINCT model,route FROM {table} WHERE provider IN ('Unknown','Other')"
            ).fetchall()
            for row in rows:
                maker = model_provider(row['model'])
                if maker == 'Unknown' and row['route'] == 'codex':
                    maker = 'OpenAI'
                c.execute(
                    f"UPDATE {table} SET provider=? WHERE model=? AND route=? AND provider IN ('Unknown','Other')",
                    (maker, row['model'], row['route']),
                )
        store.save_state(c, 'provider-labels-v2', True)
        store.bump_data_version(c)


# Status rows no current collector writes; left alone they linger as warnings.
RETIRED_SOURCES = ('codex-records',)


def retire_legacy_sources(store: Any) -> None:
    with store.connect() as c:
        if store.state(c, 'legacy-sources-v1'):
            return
        marks = ','.join('?' for _ in RETIRED_SOURCES)
        c.execute(f'DELETE FROM sources WHERE name IN ({marks})', RETIRED_SOURCES)
        c.execute(f'DELETE FROM source_health WHERE name IN ({marks})', RETIRED_SOURCES)
        store.save_state(c, 'legacy-sources-v1', True)


def file_parser_version(route: Any) -> Any:
    # Replay Claude transcripts and Aside copies with the corrected cache and attribution rules.
    return 5 if route in ('claude-code', 'aside') else PARSER_VERSION


def _parse_codex_line(store: Any, c: Any, typ: Any, d: Any, p: Any, state: Any) -> None:
    if typ == 'session_meta' and not state.get('session'):
        state['session'] = p.get('id') or p.get('session_id')
        state['provider'] = p.get('model_provider') or 'openai'
        state['project'] = project_label(p.get('cwd'))
        state['agent_kind'] = _codex_kind(p)
        creator = p.get('creator_account_id')
        if isinstance(creator, str) and re.fullmatch(r'[A-Za-z0-9-]{1,100}', creator):
            state['account'] = 'codex-account:' + identity(creator)
        if p.get('forked_from_id'):
            state['fork_started'] = stamp(p.get('timestamp') or d.get('timestamp'))
        return
    if typ == 'turn_context':
        if (
            not state.get('fork_started')
            or (stamp(d.get('timestamp')) or state['fork_started']) >= state['fork_started']
        ):
            state['has_turn_context'] = True
            if p.get('model'):
                state['model'] = p['model']
            if state.get('session') and store.turn_effort(
                c, state['session'], stamp(d.get('timestamp')), p.get('effort') or p.get('reasoning_effort')
            ):
                state['_effort'] = True
        return
    if typ == 'token_usage_record':
        _parse_codex_record(store, c, d, p, state)
    elif typ == 'event_msg' and p.get('type') == 'token_count':
        _parse_codex_token_count(store, c, d, p, state)


def _codex_route_provider(state: Any) -> tuple[Any, Any]:
    route_name = 'codex' if state.get('provider', 'openai') == 'openai' else 'codex:' + state['provider']
    provider = model_provider(state.get('model', ''))
    if provider == 'Unknown' and state.get('provider') == 'openai':
        provider = 'OpenAI'
    return route_name, provider


def _parse_codex_record(store: Any, c: Any, d: Any, p: Any, state: Any) -> None:
    ts = stamp(d.get('timestamp'))
    if not state.get('session') or not ts:
        return
    if state.get('fork_started') and (ts < state['fork_started'] or not state.get('has_turn_context')):
        return
    route_name, provider = _codex_route_provider(state)
    from .codex_usage import record

    record(store, c, p, ts, state, provider, route_name)


def _parse_codex_token_count(store: Any, c: Any, d: Any, p: Any, state: Any) -> None:
    ts = stamp(d.get('timestamp'))
    if p.get('rate_limits') and ts:
        codex_limits(store, c, p['rate_limits'], ts, 'codex-local')
    usage = (p.get('info') or {}).get('total_token_usage')
    if not usage or not state.get('session') or not ts:
        return
    if state.get('fork_started') and (ts < state['fork_started'] or not state.get('has_turn_context')):
        changed = store.discard_codex_point(c, state['session'], ts, usage)
        if changed:
            state['_dirty'] = changed
        return
    route_name, provider = _codex_route_provider(state)
    changed = store.codex_point(
        c,
        state['session'],
        ts,
        provider,
        route_name,
        state.get('model'),
        usage,
        p['info'].get('last_token_usage') or usage,
    )
    if changed:
        state['_dirty'] = changed
    from .codex_usage import bind_pending

    keys = (
        'input_tokens',
        'cached_input_tokens',
        'output_tokens',
        'cache_write_input_tokens',
        'reasoning_output_tokens',
    )
    point_id = identity('codex-point', state['session'], ts, [max(0, int(usage.get(k) or 0)) for k in keys])
    if '_point_tail' in state:
        state['_point_tail'].append(point_id)
    bind_pending(c, state, point_id)


def parse_line(store: Any, c: Any, route: Any, d: Any, state: Any) -> None:
    if route == 'aside':
        from .aside import ingest_line

        ingest_line(store, c, d, state)
        return
    typ = d.get('type')
    p = d.get('payload', {})
    if route == 'codex':
        _parse_codex_line(store, c, typ, d, p, state)
    elif typ == 'assistant':
        from .claude_usage import ingest_message

        ingest_message(store, c, route, d)


# Bytes just before the read offset identify the consumed prefix (as a digest only).
TAIL_BYTES = 64


def _prefix_changed(path: Any, checkpoint: Any) -> bool:
    """An in-place rewrite that grows (or keeps) the size reuses the inode; resuming
    from the old offset would then start in the middle of a different line."""
    offset = checkpoint.get('offset', 0)
    if not offset:
        return False
    with path.open('rb') as f:
        f.seek(max(0, offset - TAIL_BYTES))
        tail = f.read(offset - max(0, offset - TAIL_BYTES))
    if checkpoint.get('tail'):
        return hashlib.sha256(tail).hexdigest() != checkpoint['tail']
    return not tail.endswith(b'\n')


def _misaligned_errors(c: Any, path: Any, key: Any) -> bool:
    """Errors recorded at offsets that are no longer line starts came from reading a
    rewritten file mid-line; such a file is read again from the start once."""
    offsets = [
        int(r[0]) for r in c.execute('SELECT record FROM import_errors WHERE source=?', (key,)) if str(r[0]).isdigit()
    ]
    if not offsets:
        return False
    with path.open('rb') as f:
        for offset in offsets:
            if not offset:
                continue
            f.seek(offset - 1)
            if f.read(1) != b'\n':
                return True
    return False


def _finish_codex(store: Any, c: Any, state: Any) -> None:
    from .codex_usage import project_paired_tail, project_tail

    tail = state.pop('_native_tail', None)
    points = state.pop('_point_tail', None)
    boundary = state.pop('_point_boundary', None)
    session = state.pop('_dirty', None)
    effort = state.pop('_effort', None)
    if session and tail is not None and points and project_paired_tail(store, c, session, tail, boundary, points):
        session = None
    if session and not (tail and not points and not effort and project_tail(store, c, session, tail)):
        store.rebuild_codex(
            c,
            session,
            dict(session=state.get('session'), project=state.get('project'), agent_kind=state.get('agent_kind')),
        )
    if effort:
        store.apply_turn_efforts(c, state['session'])


def collect_file(store: Any, path: Any, route: Any, *, connection: sqlite3.Connection | None = None) -> Any:
    stat = path.stat()
    key = 'file:' + str(path)
    with store.write_transaction() if connection is None else nullcontext(connection) as c:
        # The marker is cleared with the checkpoint. A failed read rolls both changes back.
        c.execute("DELETE FROM import_errors WHERE source=? AND record='file'", (key,))
        checkpoint = store.state(c, key, {})
        replay = checkpoint.get('parser_version', 0) < file_parser_version(route)
        unchanged = (
            checkpoint.get('size') == stat.st_size
            and checkpoint.get('mtime') == stat.st_mtime_ns
            and checkpoint.get('inode') == stat.st_ino
        )
        packed = compressed(path)
        misaligned = False if packed else _misaligned_errors(c, path, key)
        if not replay and unchanged and not misaligned:
            return store.error_count(c, key)
        offset = checkpoint.get('offset', 0)
        state = checkpoint.get('parser', {})
        # A resumed file may not repeat session_meta after a code upgrade.
        project = state.get('project')
        if isinstance(project, str) and ('/' in project or '\\' in project or ':' in project):
            state['project'] = project_label(project)
        rewritten = (
            checkpoint.get('size') == stat.st_size and checkpoint.get('mtime') != stat.st_mtime_ns
        ) or misaligned
        if (
            packed
            or replay
            or rewritten
            or checkpoint.get('inode') != stat.st_ino
            or stat.st_size < offset
            or _prefix_changed(path, checkpoint)
        ):
            # Event IDs deduplicate the lines read again.
            offset = 0
            state = {}
            c.execute('DELETE FROM import_errors WHERE source=?', (key,))
        if route == 'aside':
            # The lines do not name their session: it is the folder the file sits in.
            from .aside import session_id

            state['session'] = session_id(path)
        if (
            route == 'codex'
            and offset
            and state.get('session')
            and state.get('agent_kind') != 'fork'
            and not state.get('fork_started')
        ):
            state['_native_tail'] = []
            state['_point_tail'] = []
            state['_point_boundary'] = c.execute(
                'SELECT MAX(ts) FROM codex_points WHERE session=?', (identity(state['session']),)
            ).fetchone()[0]
        with open_record(path) as f:
            f.seek(offset)
            while True:
                start = f.tell()
                line = f.readline()
                if not line:
                    break
                if not line.endswith(b'\n'):
                    f.seek(start)
                    break
                try:
                    parse_line(store, c, route, json.loads(line), state)
                except RECORD_ERRORS as exc:
                    state.pop('_native_tail', None)
                    store.import_error(c, key, start, type(exc).__name__)
            if route == 'codex':
                _finish_codex(store, c, state)
            end = f.tell()
            f.seek(max(0, end - TAIL_BYTES))
            tail = hashlib.sha256(f.read(end - max(0, end - TAIL_BYTES))).hexdigest()
            store.save_state(
                c,
                key,
                dict(
                    parser_version=file_parser_version(route),
                    offset=end,
                    tail=tail,
                    size=stat.st_size,
                    mtime=stat.st_mtime_ns,
                    inode=stat.st_ino,
                    parser=state,
                ),
            )
            return store.error_count(c, key)


def changed_files(store: Any, root: Any, paths: Any, route: Any = None, *, stats: Any = None) -> Any:
    """The record files that need collect_file(): changed since their checkpoint or
    carrying recorded errors. One query replaces a connection per unchanged file,
    which mattered with thousands of finished session files."""
    prefix = 'file:' + str(root) + '/'
    lo, hi = prefix_bounds(prefix)
    with store.connect() as c:
        saved = {r[0]: r[1] for r in c.execute('SELECT key,data FROM state WHERE key>=? AND key<?', (lo, hi))}
        failing = {
            r[0] for r in c.execute('SELECT DISTINCT source FROM import_errors WHERE source>=? AND source<?', (lo, hi))
        }
    for path in paths:
        key = 'file:' + str(path)
        if stats is not None and path in stats:
            stat = stats[path]
        else:
            try:
                stat = path.stat()
            except OSError:
                continue
        try:
            checkpoint = json.loads(saved[key]) if key in saved else {}
        except ValueError:
            checkpoint = {}
        unchanged = (
            checkpoint.get('parser_version', 0) >= file_parser_version(route)
            and checkpoint.get('size') == stat.st_size
            and checkpoint.get('mtime') == stat.st_mtime_ns
            and checkpoint.get('inode') == stat.st_ino
        )
        if unchanged and key not in failing:
            continue
        yield path


def _collect_files(store: Any, changed: Any, route: str, stats: Any, heartbeat: Any) -> None:
    """Share the WAL and statement cache, with a checkpoint and rollback boundary per file.

    Bound each transaction by file count, input size and elapsed time between files.
    A single large transcript is still parsed atomically to keep parser state restartable.
    """
    with store.connect() as c:
        count = size = 0
        started = time.monotonic()
        for path in changed:
            length = stats[path].st_size
            if count and size + length > 1_048_576:
                c.commit()
                heartbeat()
                count = size = 0
            if not count:
                c.execute('BEGIN IMMEDIATE')
                started = time.monotonic()
            c.execute('SAVEPOINT ingest_file')
            try:
                collect_file(store, path, route, connection=c)
            except (OSError, EOFError, ValueError, RecordReadError, *SQL_RECORD_ERRORS) as exc:
                c.execute('ROLLBACK TO ingest_file')
                store.import_error(c, 'file:' + str(path), 'file', type(exc).__name__)
            c.execute('RELEASE ingest_file')
            count += 1
            size += length
            if count >= 16 or size >= 1_048_576 or time.monotonic() - started >= 0.4:
                c.commit()
                heartbeat()
                count = size = 0
        if count:
            c.commit()
            heartbeat()


def local_sources(store: Any, settings: Any) -> Any:
    from .claude_accounts import observed_homes, transcript_sources

    from .aside import sources as aside_sources

    with store.connect() as c:
        known = observed_homes(store, c)
    return transcript_sources(settings, known) + aside_sources(settings)


def collect_local(store: Any, settings: Any, *, include_derived: bool = True) -> None:
    from .codex_usage import summary
    from .claude_usage import summary as claude_summary

    # A connection without a transaction keeps SQLite from checkpointing the WAL
    # whenever the last short-lived source or heartbeat connection closes.
    with store.connect() as c:
        selected = local_sources(store, settings)
        _scan_sources(store, settings, selected, include_derived)
        summary(store, c)
        claude_summary(store, c)
        store.save_state(c, 'record_inputs', {s['name']: s['route'] for s in selected})
        store.save_state(c, 'last_local', time.time())


def _scan_sources(store: Any, settings: Any, selected: Any, include_derived: bool) -> None:
    progress = time.monotonic()

    def heartbeat() -> None:
        nonlocal progress
        if time.monotonic() - progress < 5:
            return
        sd_notify('WATCHDOG=1')
        with store.connect() as c:
            current = store.state(c, 'collector', {})
            if current.get('status') == 'collecting':
                store.save_state(c, 'collector', {**current, 'checked': time.time()})
        progress = time.monotonic()

    for source in selected:
        if source['kind'] in ('antigravity', 'devin'):
            continue
        root = Path(source['path'])
        route = source['route']
        name = source['name']
        try:
            if not root.exists():
                with store.connect() as c:
                    store.source(c, name, 'unavailable', '기록 경로를 사용할 수 없습니다.')
                continue
            if source['kind'] == 'opencode':
                errors = collect_opencode(store, root)
                count = 1
                unsupported = 0
            else:
                scanned, scanned_unsupported = scan_record_tree(root)
                paths = [p for p, _ in scanned]
                stats_map = dict(scanned)
                unsupported = scanned_unsupported if source['kind'] == 'jsonl' else 0
                count = len(paths)
                changed = changed_files(store, root, paths, route, stats=stats_map)
                _collect_files(store, changed, route, stats_map, heartbeat)
                # Errors of the files present now, as the per-file counts used to sum.
                current = {'file:' + str(path) for path in paths}
                lo, hi = prefix_bounds('file:' + str(root) + '/')
                with store.connect() as c:
                    errors = sum(
                        n
                        for src_key, n in c.execute(
                            'SELECT source,COUNT(*) FROM import_errors WHERE source>=? AND source<? GROUP BY source',
                            (lo, hi),
                        )
                        if src_key in current
                    )
            lo, hi = prefix_bounds('file:' + str(root) + '/')
            with store.connect() as c:
                # File-level failures are single corrupt lines that never recover;
                # after 7 days archive them as a permanent count so the source can
                # return to 'ok' while the loss stays reported.
                aged = c.execute(
                    'DELETE FROM import_errors WHERE source>=? AND source<? AND checked<?',
                    (lo, hi, time.time() - 7 * 86400),
                ).rowcount
                perm = store.state(c, 'permanent_errors:' + name, 0) + aged
                if aged:
                    store.save_state(c, 'permanent_errors:' + name, perm)
                    if source['kind'] != 'opencode':
                        errors = sum(
                            n
                            for src_key, n in c.execute(
                                'SELECT source,COUNT(*) FROM import_errors WHERE source>=? AND source<? GROUP BY source',
                                (lo, hi),
                            )
                            if src_key in current
                        )
                detail = f'{count}개 기록 파일 확인 · 해석 실패 {errors}건' + (
                    f' · 누적 영구 실패 {perm}건' if perm else ''
                )
                if unsupported:
                    detail += f' · 미지원 압축 기록 {unsupported}개'
                store.source(c, name, 'partial' if errors or unsupported else 'ok', detail)
            heartbeat()
        except Exception as exc:
            log_exception(f'collect_local {name}', exc)
            with store.connect() as c:
                store.source(c, name, 'error', f'로컬 수집 실패 ({type(exc).__name__})')
    if include_derived:
        from .antigravity import collect_databases

        collect_databases(store, settings, model_provider)
        from .devin import collect_databases as collect_devin

        collect_devin(store, settings, model_provider)


def sd_notify(message: Any) -> None:
    """systemd notification without a dependency; a no-op outside systemd.

    With WatchdogSec set on the unit, a loop that stops pinging (a hang, not only
    an exit) is restarted by systemd."""
    address = os.environ.get('NOTIFY_SOCKET')
    if not address:
        return
    if address.startswith('@'):
        address = '\0' + address[1:]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.connect(address)
            sock.sendall(message.encode())
    except OSError:
        pass
    if message == 'WATCHDOG=1':
        arm_stack_dump()


def arm_stack_dump() -> None:
    """Under the systemd watchdog: if no ping follows within two thirds of its interval,
    print every thread's stack to the journal. A hang then shows where it is before
    systemd stops the process (its SIGABRT prints the stacks again, see run())."""
    try:
        interval = int(os.environ.get('WATCHDOG_USEC', '0')) / 1e6
    except ValueError:
        return
    if interval > 0:
        faulthandler.dump_traceback_later(interval * 2 / 3, exit=False)


def keep_alive(store: Any) -> None:
    """While the collector waits on a long step: answer the watchdog and keep the
    heartbeat that the page and the deployer read current. Its status stays as it was."""
    sd_notify('WATCHDOG=1')
    with store.connect() as c:
        current = store.state(c, 'collector', {}) or {}
        store.save_state(c, 'collector', {**current, 'checked': time.time()})


def due(last: Any, ok: Any, now: Any) -> bool:
    """Daily jobs; a failed run is retried after an hour instead of a day."""
    return now - last >= (DAY if ok else RETRY_AFTER_FAILURE)


def sync_thresholds(store: Any, settings: Any, seen: Any) -> Any:
    """Apply thresholds edited in the web UI (local.json) without a restart.

    Returns the local.json mtime to pass back as `seen` on the next call.
    """
    try:
        mtime = local_path(settings).stat().st_mtime_ns
    except OSError:
        mtime = None
    if mtime != seen:
        store.thresholds = {**Store.DEFAULT_THRESHOLDS, **(with_local(settings).get('thresholds') or {})}
    return mtime


def complete_refresh(
    store: Any, c: Any, request: int, requested_at: float, targets: Any, *, follow_up: bool = False
) -> None:
    """Acknowledge the fast pass atomically with its remaining work, if any."""
    detail = dict(request_id=request, status='pending', started=time.time(), finished=None) if follow_up else None
    store.save_state(c, 'refresh_follow_up', detail)
    store.save_state(c, 'refresh_completed_id', request)
    store.save_state(c, 'refresh_completed', requested_at)
    store.save_state(c, 'refresh_completed_targets', targets)
    if store.state(c, 'refresh_request_id', 0) == request:
        store.save_state(c, 'refresh_targets', None)


def _finish_follow_up(store: Any, request: int | None, status: str) -> None:
    with store.connect() as c:
        c.execute('BEGIN IMMEDIATE')
        previous = store.state(c, 'refresh_follow_up')
        if (
            not isinstance(previous, dict)
            or previous.get('status') != 'pending'
            or (request is not None and previous.get('request_id') != request)
        ):
            return
        if (
            status == 'completed'
            and c.execute(
                "SELECT 1 FROM sources WHERE checked>=? AND status IN ('error','partial','unavailable') LIMIT 1",
                (previous['started'],),
            ).fetchone()
        ):
            status = 'partial'
        store.save_state(c, 'refresh_follow_up', {**previous, 'status': status, 'finished': time.time()})


def _run_local_pass(store: Any, settings: Any, current_settings: Any, now: Any) -> Any:
    from .aside import attribute as attribute_aside
    from .claude_attribution import refresh as attribute_accounts
    from .telemetry import resolve

    with store.connect() as c:
        store.save_state(c, 'collector', dict(status='collecting', started=now, checked=now))
    if prepare_normalization(store, settings):
        backfill_attribution(store, settings)
        collect_local(store, settings)
        with store.connect() as c:
            resolve(store, c)
        attribute_aside(store, current_settings)
        attribute_accounts(store, current_settings, evidence=False)
    return time.time()


def _run_post_poll_jobs(store: Any, settings: Any) -> None:
    from .config import account_names, ended_routes
    from .daily import ensure_daily
    from .monthly import ensure_months
    from .notify import deliver, evaluate as notify_evaluate, record_failure as notify_failure
    from .pricing import load_pricing
    from .reconciliation import held
    from .reports import ensure_report, summary as report_summary
    from .signals import usage_spike

    current = time.time()
    local = with_local(settings)
    try:
        with store.connect() as c:
            spike = usage_spike(c, current)
            sources = [dict(r) for r in c.execute('SELECT name,status,detail FROM sources')]
            month = store.project_month(c, current, load_pricing(local), project_aliases=local.get('project_aliases'))
        notify_evaluate(
            store,
            local.get('notify'),
            current,
            store.limits(current, ended_routes(local), account_names(local)),
            spike,
            sources,
            month,
            local.get('project_budgets'),
        )
    except Exception as exc:
        log_exception('notify_evaluate', exc)
        notify_failure(store, exc)
    with held():
        try:
            weekly = ensure_report(store, current, load_pricing(local))
            if weekly:
                deliver(
                    store,
                    local.get('notify'),
                    [
                        (
                            'report',
                            f"주간 리포트 {weekly['start']} ~ {weekly['end']}",
                            report_summary(weekly, local.get('residual_label'), account_names(local)),
                        )
                    ],
                    current,
                )
        except Exception as exc:
            log_exception('weekly report', exc)
            notify_failure(store, exc, '주간 리포트 생성')
        try:
            ensure_daily(
                store,
                local.get('notify'),
                current,
                load_pricing(local),
                local.get('project_aliases'),
                account_names(local),
            )
        except Exception as exc:
            log_exception('daily summary', exc)
            notify_failure(store, exc, '일일 요약 생성')
        try:
            ensure_months(
                store,
                current,
                load_pricing(local),
                local.get('subscription_prices'),
                local.get('ended_subscriptions'),
                local.get('subscription_price_history'),
            )
        except Exception as exc:
            log_exception('monthly report', exc)
            notify_failure(store, exc, '월 정산 생성')


def _run_limits_pass(
    store: Any,
    settings: Any,
    current_settings: Any,
    once: Any,
    manual: Any,
    request: Any,
    requested_at: Any,
    refresh_targets: Any,
    provider_targets: Any,
) -> tuple[Any, Any]:
    from .codex_activity_collect import collect as collect_activity
    from .limits import poll_slow_sources

    fast_manual = manual and not once
    poll_kwargs = dict(manual=manual, include_slow=not fast_manual)
    if provider_targets is not None:
        poll_kwargs['targets'] = provider_targets
    poll_meta = poll_limits(store, current_settings, **poll_kwargs) or {}
    polled_all = provider_targets is None
    if fast_manual:
        with store.connect() as c:
            complete_refresh(store, c, request, requested_at, refresh_targets, follow_up=True)
    status = 'completed'
    try:
        if fast_manual:
            ok = poll_slow_sources(
                store,
                current_settings,
                claude_accounts=poll_meta.get('claude_accounts', []),
                poll_codex_threads=bool(poll_meta.get('codex_thread_ready')),
            )
            if ok is False:
                status = 'partial'
        if polled_all or 'codex' in provider_targets:
            collect_activity(store, current_settings)
        if polled_all:
            poll_provider_status(store, current_settings)
    except Exception as exc:
        if not fast_manual:
            raise
        log_exception('manual refresh follow-up', exc)
        status = 'failed'
    if fast_manual:
        _finish_follow_up(store, request, status)
    if current_settings.get('statusline_summary'):
        write_summaries(store, current_settings)
    report_local_settings(store, settings)
    check_hook_versions(store, current_settings)
    if not once:
        _run_post_poll_jobs(store, settings)
    return fast_manual, polled_all


def _local_file_sig(settings: Any) -> tuple[int, int, int] | None:
    try:
        st = local_path(settings).stat()
        return (st.st_mtime_ns, st.st_size, st.st_ino)
    except OSError:
        return None


def _collector_tick(
    store: Any,
    settings: Any,
    current_settings: Any,
    once: bool,
    timers: dict[str, float],
) -> None:
    from .refresh import deliver_pending

    deliver_pending(store)
    collect_status(store, current_settings)
    if time.time() - timers['accounts'] >= 5:
        from .claude_attribution import refresh as attribute_accounts

        attribute_accounts(store, current_settings)
        timers['accounts'] = time.time()
    with store.connect() as c:
        c.execute('BEGIN')
        request = store.state(c, 'refresh_request_id', 0)
        requested_at = store.state(c, 'refresh_requested', 0)
        completed = store.state(c, 'refresh_completed_id', 0)
        refresh_targets = store.state(c, 'refresh_targets')
    now = time.time()
    manual = request > completed
    targeted = manual and isinstance(refresh_targets, list) and bool(refresh_targets)
    want_local = (not targeted) or ('local' in refresh_targets)
    provider_targets = [t for t in refresh_targets if t != 'local'] if targeted else None
    want_limits = (not targeted) or bool(provider_targets)
    collecting = once or (manual and want_local) or now - timers['local'] >= 300
    if collecting:
        timers['local'] = _run_local_pass(store, settings, current_settings, now)
    manual_acked = False
    full_poll_due = once or now - timers['limits'] >= 300
    if full_poll_due:
        provider_targets = None
    if full_poll_due or (manual and want_limits):
        manual_acked, polled_all = _run_limits_pass(
            store,
            settings,
            current_settings,
            once,
            manual,
            request,
            requested_at,
            refresh_targets,
            provider_targets,
        )
        if polled_all:
            timers['limits'] = time.time()
    sd_notify('WATCHDOG=1')
    now_after = time.time()
    need_beat = collecting or manual or now_after - timers['beat'] >= HEARTBEAT_SECONDS
    need_prune = once or now_after - timers['prune'] >= 3600
    if need_beat or (manual and not manual_acked) or need_prune:
        with store.write_transaction() as c:
            if need_beat:
                timers['beat'] = now_after
                store.save_state(c, 'collector', dict(status='idle', checked=now_after))
            if manual and not manual_acked:
                complete_refresh(store, c, request, requested_at, refresh_targets)
            if need_prune:
                store.prune_history(c)
                timers['prune'] = now_after


def run(settings: Any, once: bool = False) -> None:
    from .maintenance import DailyJobs

    faulthandler.enable()
    store = Store(settings['database'], thresholds=settings.get('thresholds'), defer_heavy=True)
    lock = Path(settings['database']).parent / 'collector.lock'
    lock_fd = os.open(lock, os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(lock_fd, 'w') as handle, DailyJobs(store, settings, due) as daily:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if once:
                return
            fcntl.flock(handle, fcntl.LOCK_EX)
        # Only the process holding collector.lock can have interrupted work.
        _finish_follow_up(store, None, 'interrupted')
        repair_provider_labels(store)
        retire_legacy_sources(store)
        from .claude_usage import prepare_replay
        from .notify import collector_started, record_failure as notify_failure

        prepare_replay(store)
        sd_notify('READY=1')
        sd_notify('WATCHDOG=1')
        store.ensure_session_rollup()
        sd_notify('WATCHDOG=1')
        if not store.rollup_matches():
            store.rebuild_rollup()
        timers = dict(local=0.0, limits=0.0, accounts=0.0, beat=0.0, prune=0.0)
        local_seen: Any = False
        cached_local_sig: Any = object()
        current_settings = with_local(settings)
        try:
            collector_started(store, current_settings.get('notify'))
        except Exception as exc:
            log_exception('collector_started', exc)
            notify_failure(store, exc)
        while True:
            sd_notify('WATCHDOG=1')
            local_seen = sync_thresholds(store, settings, local_seen)
            sig = _local_file_sig(settings)
            if sig != cached_local_sig:
                current_settings = with_local(settings)
                cached_local_sig = sig
            _collector_tick(store, settings, current_settings, once, timers)
            if once:
                return
            daily.tick(time.time(), current_settings)
            time.sleep(2)
