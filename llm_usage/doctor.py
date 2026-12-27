"""`llm-usage doctor`: a one-shot, read-only health check of an installation.

Nothing here creates, migrates or writes the database or any other file. The settings
are read as plain JSON (settings() may finish an interrupted restore, which writes) and
the database is opened read-only through sqlite_ro.open_readonly, which also avoids
creating -wal/-shm files beside a cleanly closed WAL database. A value that is missing
or cannot be read is reported as such, never as 0 or as healthy. Output carries names,
states, sizes and error types only: no source detail text, messages or credentials.
"""

from typing import Any

from datetime import datetime
import json
import math
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import time

from .config import config_path, local_path
from .db.migrations import SCHEMA_VERSION, current_version
from .db.schema import KST
from .sqlite_ro import open_readonly
from .store import Store

OK, WARNING, PROBLEM, UNKNOWN = 'ok', 'warning', 'problem', 'unknown'
LABELS = {OK: '정상', WARNING: '경고', PROBLEM: '문제', UNKNOWN: '미확인'}
# Unknown alone does not fail the command: nothing has been shown to be wrong.
EXIT_CODES = {OK: 0, UNKNOWN: 0, WARNING: 1, PROBLEM: 2}

UNITS = ('llm-usage.service', 'llm-usage-collector.service')
UNIT_PROPERTIES = ('LoadState', 'ActiveState', 'SubState', 'NRestarts', 'Result')
# A stuck systemctl (no bus) must not hang a terminal check.
SYSTEMCTL_TIMEOUT_SECONDS = 5
# The daily backup and the web's own writes need room; below this a full disk is close.
DISK_LOW_BYTES = 1024**3
# Same range the web accepts for the threshold (webapp_config set_thresholds).
STALE_SECONDS_RANGE = (60, 86400)
# A daily job is overdue one day plus the heartbeat allowance after its last run, as on
# the status page (store_ops.live_sources).
DAY = 86400
# Stored errors are error types by design (backup.error_text, reconcile exit_text); older
# rows may hold more, so only a short type-shaped prefix is printed.
_ERROR_TYPE = re.compile(r'[A-Za-z][A-Za-z0-9_.]{0,60}(?:\([A-Za-z0-9_.]{1,40}\)| [0-9]{1,4}| [A-Z0-9_]{1,30})?')
_UNSET = object()


def check(name: Any, title: Any, status: Any, message: Any, **details: Any) -> dict[str, Any]:
    return dict(name=name, title=title, status=status, message=message, details=details)


def error_type(value: Any) -> Any:
    """The type part of a stored error ('OSError: No space left' -> 'OSError'), or None."""
    if not isinstance(value, str):
        return None
    head = value.split(':', 1)[0].strip()
    return head if _ERROR_TYPE.fullmatch(head) else None


def _number(value: Any) -> Any:
    return (
        float(value)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
        else None
    )


def _size(n: Any) -> str:
    if n is None:
        return '알 수 없음'
    for unit, scale in (('GB', 1024**3), ('MB', 1024**2), ('KB', 1024)):
        if n >= scale:
            return f'{n / scale:.1f}{unit}'
    return f'{n}B'


def _age(seconds: Any) -> str:
    seconds = int(seconds)
    if seconds < 120:
        return f'{seconds}초 전'
    if seconds < 7200:
        return f'{seconds // 60}분 전'
    if seconds < 2 * DAY:
        return f'{seconds // 3600}시간 전'
    return f'{seconds // DAY}일 전'


def _when(ts: Any) -> Any:
    return datetime.fromtimestamp(ts, KST).strftime('%Y-%m-%d %H:%M KST')


def _file_bytes(path: Any) -> Any:
    """Size, None when the file does not exist; other stat errors propagate."""
    try:
        return Path(path).stat().st_size
    except FileNotFoundError:
        return None


def load_config() -> tuple[Any, Any]:
    """(config, None) or (None, error type). Plain JSON: settings() may write."""
    try:
        data = json.loads(config_path().read_text())
    except (OSError, ValueError) as exc:
        return None, type(exc).__name__
    if not isinstance(data, dict) or not isinstance(data.get('database'), str) or not data['database']:
        return None, 'database 항목 없음'
    return data, None


def stale_seconds(config: Any) -> Any:
    """The heartbeat allowance the status page uses. As in config.with_local, a thresholds
    mapping in local.json replaces the one in config.json; Store fills in the default."""
    thresholds = config.get('thresholds')
    try:
        local = json.loads(local_path(config).read_text())
        if isinstance(local, dict) and 'thresholds' in local:
            thresholds = local['thresholds']
    except (OSError, ValueError):
        pass
    value = _number(thresholds.get('stale_seconds')) if isinstance(thresholds, dict) else None
    lo, hi = STALE_SECONDS_RANGE
    return value if value is not None and lo <= value <= hi else Store.DEFAULT_THRESHOLDS['stale_seconds']


def read_state(c: Any, key: Any) -> Any:
    """The decoded state value, _UNSET when no row exists; bad JSON raises ValueError."""
    row = c.execute('SELECT data FROM state WHERE key=?', (key,)).fetchone()
    return _UNSET if row is None else json.loads(row[0])


def _guarded(name: Any, title: Any, fn: Any) -> Any:
    """One check's failure (a missing table, an unreadable value) is its own finding."""
    try:
        return fn()
    except sqlite3.Error as exc:
        return check(name, title, PROBLEM, f'DB 읽기 실패 ({type(exc).__name__})')
    except (ValueError, TypeError, AttributeError, KeyError, ArithmeticError, OSError) as exc:
        return check(name, title, WARNING, f'기록을 읽을 수 없음 ({type(exc).__name__})')


def check_collector(c: Any, now: Any, stale: Any) -> Any:
    title = '수집기 heartbeat'
    value = read_state(c, 'collector')
    if value is _UNSET:
        return check('collector', title, UNKNOWN, '기록 없음 (수집기가 아직 실행되지 않았을 수 있음)', checked=None)
    checked = _number(value.get('checked')) if isinstance(value, dict) else None
    if checked is None:
        return check('collector', title, WARNING, '기록을 읽을 수 없음', checked=None)
    age = now - checked
    details = dict(checked=checked, age_seconds=round(age), stale_seconds=stale)
    if age < -60:
        return check('collector', title, WARNING, f'기록 시각이 현재보다 미래 ({_when(checked)})', **details)
    if age > stale:
        return check(
            'collector',
            title,
            PROBLEM,
            f'{_age(age)} 이후 갱신 없음 (기준 {int(stale) // 60}분) · 수집기가 멈췄거나 중지됨',
            **details,
        )
    return check('collector', title, OK, _age(max(age, 0)), **details)


def _daily(name: Any, title: Any, value: Any, now: Any, stale: Any, never: Any) -> Any:
    """Backup and reconciliation share the status page's rule: a failed run is an error,
    an ok one older than a day plus the heartbeat allowance is overdue."""
    if value is _UNSET:
        return check(name, title, UNKNOWN, never, ts=None, ok=None)
    if not isinstance(value, dict):
        return check(name, title, WARNING, '기록을 읽을 수 없음', ts=None, ok=None)
    ts = _number(value.get('ts'))
    ok = value.get('ok') if isinstance(value.get('ok'), bool) else None
    details = dict(ts=ts, ok=ok)
    when = _when(ts) if ts is not None else '시각 기록 없음'
    if ok is False:
        kind = error_type(value.get('error'))
        details['error_type'] = kind
        return check(name, title, PROBLEM, f'실패 · {when} · {kind or "오류 종류 기록 없음"}', **details)
    if ok is None or ts is None:
        return check(name, title, UNKNOWN, f'결과를 확인할 수 없음 ({when})', **details)
    if now - ts > DAY + stale:
        return check(
            name, title, WARNING, f'마지막 성공 {when} ({_age(now - ts)}) · 하루 넘게 다시 실행되지 않음', **details
        )
    return check(name, title, OK, f'성공 · {when}', **details)


def check_backup(c: Any, now: Any, stale: Any) -> Any:
    value = read_state(c, 'backup')
    result = _daily('backup', '일일 백업', value, now, stale, '아직 실행되지 않음')
    if result['status'] == OK and value.get('cleanup_error'):
        result['status'] = WARNING
        result['message'] += ' · 게시 후 정리 확인 필요'
    return result


def check_verify(c: Any, now: Any, stale: Any) -> Any:
    from .verify import VERIFY_FORMAT, partial

    value = read_state(c, 'verify')
    if isinstance(value, dict) and value.get('format') != VERIFY_FORMAT:
        # The collector reruns a result of an older format as if none existed (collect.run).
        return check('verify', '원본 대조', UNKNOWN, '이전 형식의 결과만 있음 · 다음 대조 대기', ts=None, ok=None)
    result = _daily('verify', '원본 대조', value, now, stale, '아직 실행되지 않음')
    if result['status'] == OK and partial(value):
        result['status'] = WARNING
        result['message'] = f'부분 확인 · {_when(result["details"]["ts"])} · 일부 원본은 확인하지 못함'
        result['details']['partial'] = True
    return result


def _clean_name(name: Any) -> Any:
    text = ''.join(ch for ch in str(name) if ch.isprintable())
    return text[:80]


def check_sources(c: Any) -> Any:
    title = '수집 소스'
    total = c.execute('SELECT COUNT(*) FROM sources').fetchone()[0]
    failing = [
        dict(name=_clean_name(r[0]), status=r[1])
        for r in c.execute("SELECT name,status FROM sources WHERE status='error' ORDER BY name")
    ]
    if not total:
        return check('sources', title, UNKNOWN, '소스 상태 기록 없음', total=0, errors=[])
    if failing:
        names = ', '.join(s['name'] for s in failing)
        return check('sources', title, WARNING, f'오류 {len(failing)}개: {names}', total=total, errors=failing)
    return check('sources', title, OK, f'오류 상태 없음 ({total}개)', total=total, errors=[])


def check_database(path: Any, c: Any) -> Any:
    title = '데이터베이스'
    size = _file_bytes(path)
    wal = _file_bytes(str(path) + '-wal')
    pages = c.execute('PRAGMA freelist_count').fetchone()[0]
    page_size = c.execute('PRAGMA page_size').fetchone()[0]
    free = pages * page_size
    message = f'{_size(size)} · WAL {"없음" if wal is None else _size(wal)} · 빈 페이지 {_size(free)}'
    return check('database', title, OK, message, path=str(path), bytes=size, wal_bytes=wal, free_bytes=free)


def check_schema(c: Any) -> Any:
    version = current_version(c)
    details = dict(version=version, code_version=SCHEMA_VERSION)
    if version == SCHEMA_VERSION:
        return check('schema', '스키마 버전', OK, f'{version} (코드와 일치)', **details)
    if version > SCHEMA_VERSION:
        return check(
            'schema',
            '스키마 버전',
            WARNING,
            f'DB {version} > 코드 {SCHEMA_VERSION} · 더 새 버전이 기록한 DB',
            **details,
        )
    return check(
        'schema', '스키마 버전', WARNING, f'DB {version} < 코드 {SCHEMA_VERSION} · 서비스 시작 시 갱신 예정', **details
    )


def check_disk(directory: Any, db_bytes: Any) -> Any:
    title = '디스크 여유 공간'
    try:
        free = shutil.disk_usage(directory).free
    except OSError as exc:
        return check('disk', title, UNKNOWN, f'확인할 수 없음 ({type(exc).__name__})', free_bytes=None)
    details = dict(free_bytes=free)
    # The daily backup first writes an uncompressed copy of the whole database beside it.
    if db_bytes is not None and free < db_bytes:
        return check('disk', title, PROBLEM, f'{_size(free)} · DB 크기보다 작아 일일 백업이 실패할 수 있음', **details)
    if free < DISK_LOW_BYTES:
        return check('disk', title, WARNING, f'{_size(free)} · {_size(DISK_LOW_BYTES)} 미만', **details)
    return check('disk', title, OK, _size(free), **details)


def systemctl_show(unit: Any) -> dict[str, Any] | None:
    """Unit properties, or None when systemctl is missing, fails or times out."""
    binary = shutil.which('systemctl')
    if not binary:
        return None
    args = [binary, 'show', unit, '--no-pager']
    for prop in UNIT_PROPERTIES:
        args += ['-p', prop]
    try:
        done = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=SYSTEMCTL_TIMEOUT_SECONDS,
            check=False,
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    return dict(line.split('=', 1) for line in done.stdout.splitlines() if '=' in line)


def check_unit(unit: Any, show: Any) -> Any:
    props = show(unit)
    name = 'unit:' + unit
    if not props or not props.get('LoadState'):
        return check(name, unit, UNKNOWN, 'systemctl로 확인할 수 없음')
    details = {k: props.get(k) for k in UNIT_PROPERTIES}
    if props['LoadState'] == 'not-found':
        return check(name, unit, UNKNOWN, '유닛이 설치되어 있지 않음', **details)
    active, sub, result = props.get('ActiveState'), props.get('SubState'), props.get('Result')
    restarts = props.get('NRestarts')
    text = f'{active}/{sub} · 재시작 {restarts if restarts not in (None, "") else "?"}회 · 결과 {result or "?"}'
    if active == 'active':
        return check(name, unit, OK, text, **details)
    if active in ('activating', 'reloading', 'deactivating'):
        return check(name, unit, WARNING, text, **details)
    return check(name, unit, PROBLEM, text, **details)


def run_checks(now: Any = None, show: Any = systemctl_show) -> tuple[Any, Any]:
    """(database path or None, list of checks)."""
    now = time.time() if now is None else now
    checks = []
    config, problem = load_config()
    db_names = [
        ('database', '데이터베이스'),
        ('schema', '스키마 버전'),
        ('collector', '수집기 heartbeat'),
        ('backup', '일일 백업'),
        ('verify', '원본 대조'),
        ('sources', '수집 소스'),
    ]
    path = None
    if config is None:
        checks.append(check('config', '설정 파일', PROBLEM, f'읽을 수 없음 ({problem})', path=str(config_path())))
        checks += [check(n, t, UNKNOWN, '설정을 읽지 못해 확인할 수 없음') for n, t in db_names]
        checks.append(check('disk', '디스크 여유 공간', UNKNOWN, '설정을 읽지 못해 확인할 수 없음', free_bytes=None))
    else:
        checks.append(check('config', '설정 파일', OK, str(config_path()), path=str(config_path())))
        path = Path(config['database']).expanduser()
        stale = stale_seconds(config)
        checks += _database_checks(path, now, stale, db_names)
        directory = path.parent
        if directory.is_dir():
            db_check = next(c for c in checks if c['name'] == 'database')
            checks.append(check_disk(directory, db_check['details'].get('bytes')))
        else:
            checks.append(check('disk', '디스크 여유 공간', UNKNOWN, '데이터 디렉터리 없음', free_bytes=None))
    checks += [check_unit(unit, show) for unit in UNITS]
    return path, checks


def _database_checks(path: Any, now: Any, stale: Any, names: Any) -> Any:
    try:
        exists = path.is_file()
    except OSError:
        exists = False
    if not exists:
        reason = 'DB 파일 없음'
        return [check('database', '데이터베이스', PROBLEM, f'{reason}: {path}', path=str(path), bytes=None)] + [
            check(n, t, UNKNOWN, 'DB가 없어 확인할 수 없음') for n, t in names[1:]
        ]
    try:
        con = open_readonly(path)
    except (sqlite3.Error, OSError) as exc:
        return [
            check('database', '데이터베이스', PROBLEM, f'열 수 없음 ({type(exc).__name__})', path=str(path), bytes=None)
        ] + [check(n, t, UNKNOWN, 'DB를 열 수 없어 확인할 수 없음') for n, t in names[1:]]
    try:
        con.execute('BEGIN')  # one snapshot for every read below
        return [
            _guarded('database', '데이터베이스', lambda: check_database(path, con)),
            _guarded('schema', '스키마 버전', lambda: check_schema(con)),
            _guarded('collector', '수집기 heartbeat', lambda: check_collector(con, now, stale)),
            _guarded('backup', '일일 백업', lambda: check_backup(con, now, stale)),
            _guarded('verify', '원본 대조', lambda: check_verify(con, now, stale)),
            _guarded('sources', '수집 소스', lambda: check_sources(con)),
        ]
    finally:
        con.close()


def overall(checks: Any) -> Any:
    statuses = {c['status'] for c in checks}
    for status in (PROBLEM, WARNING, UNKNOWN):
        if status in statuses:
            return status
    return OK


def exit_code(checks: Any) -> Any:
    return max((EXIT_CODES[c['status']] for c in checks), default=0)


def render(path: Any, checks: Any, *, preflight: bool = False) -> Any:
    lines = [
        'LLM Usage 설치 전 점검' if preflight else f'LLM Usage 점검 · DB {path if path else "알 수 없음"}',
        *(f'[{LABELS[c["status"]]}] {c["title"]}: {c["message"]}' for c in checks),
    ]
    counts = {s: sum(c['status'] == s for c in checks) for s in (PROBLEM, WARNING, UNKNOWN)}
    lines.append(
        f'결과: 문제 {counts[PROBLEM]} · 경고 {counts[WARNING]} · 미확인 {counts[UNKNOWN]} (종료 코드 {exit_code(checks)})'
    )
    return '\n'.join(lines)


def main(
    as_json: bool = False, now: Any = None, show: Any = systemctl_show, out: Any = print, *, preflight: bool = False
) -> Any:
    if preflight:
        from .preflight import run

        path, checks = None, run()
    else:
        path, checks = run_checks(now=now, show=show)
    code = exit_code(checks)
    if as_json:
        out(
            json.dumps(
                dict(
                    status=overall(checks),
                    exit_code=code,
                    database=str(path) if path else None,
                    checked=time.time() if now is None else now,
                    checks=checks,
                ),
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        out(render(path, checks, preflight=preflight))
    return code
