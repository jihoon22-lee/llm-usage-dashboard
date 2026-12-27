"""Trial restore and validate a published snapshot. Never open the live database."""

from contextlib import closing, contextmanager
import fcntl
import json
from pathlib import Path
import sqlite3
import tempfile
import time
from typing import Any
from collections.abc import Iterator

from .backup import BACKUP_SUFFIXES, SIDECARS, BackupCheckFailed, backup_stamp, decompress_backup, list_backups
from .db.migrations import SCHEMA_VERSION, current_version
from .doctor import load_config
from .insights import TOTAL_SQL
from .store import Store


@contextmanager
def _archive(file: Path | None) -> Iterator[Path]:
    if file is None:
        config, _ = load_config()
        if not config:
            raise BackupCheckFailed('기본 설정에서 백업 경로를 확인할 수 없습니다.')
        directory = Path(config['database']).parent / 'backups'
    else:
        directory = file.parent
    lock = directory / '.backup.lock'
    # Portable exports and legacy backups may have no publisher lock.
    handle = lock.open('rb') if lock.is_file() else None
    try:
        if handle:
            fcntl.flock(handle, fcntl.LOCK_SH)
        if file is None:
            files = list_backups(directory)
            if not files:
                raise BackupCheckFailed('검증할 백업이 없습니다.')
            file = files[0]
        if not file.name.endswith(BACKUP_SUFFIXES) or not file.is_file():
            raise BackupCheckFailed('백업 파일(.db.zst 또는 .db.gz)을 확인하세요.')
        yield file
    finally:
        if handle:
            handle.close()


def _settings(archive: Path) -> list[str]:
    stamp = backup_stamp(archive.name)
    checked = []
    if not stamp:
        return checked
    for name in SIDECARS:
        path = archive.parent / f'{name}-{stamp}'
        if not path.exists() and not path.is_symlink():
            continue
        if not path.is_file() or path.resolve().parent != archive.resolve().parent:
            raise BackupCheckFailed(f'{name} 백업이 같은 사본에 없습니다.')
        try:
            valid = isinstance(json.loads(path.read_text(encoding='utf-8')), dict)
        except ValueError:
            valid = False
        if not valid:
            raise BackupCheckFailed(f'{name} 백업의 JSON 형식을 확인하세요.')
        checked.append(name)
    return checked


def _trial(path: Path) -> dict[str, Any]:
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as c:
        version = current_version(c)
        if not 0 <= version <= SCHEMA_VERSION:
            raise BackupCheckFailed('현재 코드에서 열 수 없는 DB 스키마입니다.')
        if c.execute('PRAGMA quick_check').fetchone() != ('ok',):
            raise BackupCheckFailed('SQLite 무결성 검사가 실패했습니다.')
        tables = {row[0] for row in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {'events', 'state', 'limits'} <= tables:
            raise BackupCheckFailed('사용 기록 백업에 필요한 테이블이 없습니다.')
        count, tokens = c.execute(f'SELECT COUNT(*), COALESCE(SUM({TOTAL_SQL}),0) FROM events').fetchone()
    restored = Store(path, defer_heavy=True)
    with restored.connect() as c:
        requests, events, total = c.execute(
            f'SELECT COALESCE(SUM(requests),0), COUNT(*), COALESCE(SUM({TOTAL_SQL}),0) FROM events'
        ).fetchone()
        if (events, total) != (count, tokens) or current_version(c) != SCHEMA_VERSION:
            raise BackupCheckFailed('시험 복원 전후의 스키마 또는 사용 기록이 일치하지 않습니다.')
    if not restored.rollup_matches(disk_scratch=True):
        raise BackupCheckFailed('저장된 집계와 복원한 사용 기록이 일치하지 않습니다.')
    return dict(schema=version, restored_schema=SCHEMA_VERSION, events=events, requests=requests, recorded_tokens=total)


def verify(file: Path | None = None) -> dict[str, Any]:
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='llm-usage-verify-') as temp:
        restored = Path(temp).resolve() / 'usage.db'
        with _archive(file) as archive:
            settings = _settings(archive)
            info = archive.stat()
            decompress_backup(archive, restored)
        result = _trial(restored)
    return dict(
        ok=True,
        file=archive.name,
        size=info.st_size,
        modified=info.st_mtime,
        settings=settings,
        elapsed_seconds=round(time.monotonic() - started, 3),
        **result,
    )


def main(file: Path | None, as_json: bool) -> int:
    try:
        result = verify(file)
    except BackupCheckFailed as exc:
        result = dict(ok=False, error=str(exc))
    except Exception as exc:
        # Compression and SQLite exception texts may include private paths or settings.
        result = dict(ok=False, error=f'백업 읽기 또는 시험 복원 실패 ({type(exc).__name__})')
    if as_json:
        print(json.dumps(result, ensure_ascii=False))
    elif result['ok']:
        print(f"시험 복원 성공 · {result['file']} · 스키마 v{result['schema']} → v{result['restored_schema']}")
        print(
            f"직접 기록 {result['requests']:,}건 · {result['recorded_tokens']:,} 토큰 · {result['elapsed_seconds']}초"
        )
        print('함께 확인한 설정 · ' + (', '.join(result['settings']) or '없음'))
    else:
        print(result['error'])
    return 0 if result['ok'] else 2
