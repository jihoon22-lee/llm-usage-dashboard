from typing import Any
import argparse
import json
import os
import re
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

from .config import atomic_json, config_path, settings
from .store import Store


def _windows_path(path: Any) -> Any:
    text = str(path)
    match = re.fullmatch(r'/mnt/([a-zA-Z])/(.+)', text)
    if (
        not match
        or any(part in ('.', '..', '') for part in match[2].split('/'))
        or any(ch in text for ch in '\\"%!&|<>^`$')
        or any((ch.isspace() and ch != ' ') or ord(ch) < 32 or ord(ch) == 127 for ch in text)
    ):
        raise ValueError('Windows 홈은 안전한 절대 /mnt/<drive>/... 경로여야 합니다.')
    return match[1].upper() + ':\\' + match[2].replace('/', '\\')


def windows_homes(values: Any) -> Any:
    """Only explicit, existing WSL drive paths with a verified Windows conversion."""
    homes = []
    seen = set()
    for value in values or []:
        expected = _windows_path(value)
        home = Path(value)
        if not home.is_dir():
            raise ValueError('Windows 홈 디렉터리가 존재하지 않습니다.')
        try:
            converted = subprocess.check_output(
                ['wslpath', '-w', str(home)], text=True, stderr=subprocess.DEVNULL
            ).rstrip('\r\n')
        except (OSError, subprocess.CalledProcessError):
            raise ValueError('wslpath로 Windows 홈을 확인할 수 없습니다.') from None
        if converted.casefold() != expected.casefold():
            raise ValueError('Windows 홈 변환 결과가 일치하지 않습니다.')
        key = converted.casefold()
        if key not in seen:
            homes.append(home)
            seen.add(key)
    return homes


def windows_hook_command(wrapper: Any, route: Any, directory: Any) -> str:
    # Quotes protect spaces; expansion/control characters are rejected above.
    return f'python "{_windows_path(wrapper)}" --route {route} --directory "{_windows_path(directory)}"'


def _discover(homes: list[Path]) -> tuple[list[dict[str, str]], list[str]]:
    sources = []
    inboxes = []
    for home in homes:
        platform = 'WSL' if home == Path.home() else 'Windows'
        for route, rel in [
            ('codex', '.codex/sessions'),
            ('codex', '.codex/archived_sessions'),
            ('claude-code', '.claude/projects'),
        ]:
            if (home / rel).exists():
                sources.append(dict(name=platform + ' ' + rel, route=route, kind='jsonl', path=str(home / rel)))
        sources.extend(
            dict(name=platform + ' OpenCode', route='opencode-go', kind='opencode', path=str(home / rel))
            for rel in ('.local/share/opencode/opencode.db', 'AppData/Roaming/opencode/opencode.db')
            if (home / rel).exists()
        )
        sources.extend(
            dict(name=platform + ' Devin', route='devin', kind='devin', path=str(home / rel))
            for rel in ('.local/share/devin/cli/sessions.db', 'AppData/Roaming/devin/cli/sessions.db')
            if (home / rel).exists()
        )
        inboxes.append(str(home / '.local/share/llm-usage/status'))
    return sources, inboxes


def rescan(selected_windows_homes: Any = None) -> None:
    """Add sources under configured or explicitly selected homes, preserving every existing entry."""
    path = config_path()
    if path.is_symlink() or not path.is_file():
        raise ValueError('기존 설정 파일을 확인하세요. 처음 설치할 때는 init을 먼저 실행하세요.')
    raw = path.read_bytes()
    try:
        config = json.loads(raw)
    except ValueError:
        raise ValueError('기존 설정의 JSON 형식을 확인하세요.') from None
    if not isinstance(config, dict) or not config.get('database'):
        raise ValueError('기존 설정의 database 항목을 확인하세요.')
    roots = config.get('homes', [str(Path.home())])
    inboxes = config.get('status_inboxes', [])
    sources = config.get('sources', [])
    if (
        not isinstance(roots, list)
        or not isinstance(inboxes, list)
        or not isinstance(sources, list)
        or not all(isinstance(home, str) and Path(home).is_absolute() for home in roots)
        or not all(isinstance(s, dict) and isinstance(s.get('path'), str) and s.get('name') for s in sources)
    ):
        raise ValueError('기존 설정의 homes, sources, status_inboxes 형식을 확인하세요.')
    homes = list(dict.fromkeys([*(Path(home) for home in roots), *windows_homes(selected_windows_homes)]))
    candidates, _ = _discover(homes)
    original = {Path(s['path']).resolve() for s in sources}
    names = {s['name'] for s in sources}
    added = []
    for item in candidates:
        target = Path(item['path']).resolve()
        if target in original or not any(target.is_relative_to(home.resolve()) for home in homes):
            continue
        base = item['name']
        number = 2
        while item['name'] in names:
            item['name'] = f'{base} ({number})'
            number += 1
        added.append(item)
        names.add(item['name'])
        original.add(target)
    new_homes = [h for h in homes if str(h) not in roots]
    if not added and not new_homes:
        print('새로 추가할 수집원이 없습니다.')
        return
    config['sources'] = [*sources, *added]
    if new_homes:
        config['homes'] = [*roots, *(str(home) for home in new_homes)]
        new_inboxes = [str(home / '.local/share/llm-usage/status') for home in new_homes]
        config['status_inboxes'] = [*inboxes, *(p for p in new_inboxes if p not in inboxes)]
    if path.read_bytes() != raw:
        raise ValueError('탐색 중 설정이 변경되었습니다. 다시 실행하세요.')
    atomic_json(path, config)
    print(f'기록 경로 {len(added)}개 · 홈 {len(new_homes)}개 추가. 수집기 재시작 후 반영됩니다.')


def initialize(selected_windows_homes: Any = None) -> None:
    path = config_path()
    if path.exists():
        return
    homes = [Path.home(), *windows_homes(selected_windows_homes)]
    status = json.loads(subprocess.check_output(['tailscale', 'status', '--json'], text=True))
    node = status['Self']
    login = status['User'][str(node['UserID'])]['LoginName']
    if login == 'tagged-devices':
        raise ValueError('소유자 Tailscale 계정을 설정해야 합니다.')
    sources, inboxes = _discover(homes)
    atomic_json(
        path,
        dict(
            origin='https://' + node['DNSName'].rstrip('.') + ':9444',
            allowed_logins=[login],
            secret_key=secrets.token_urlsafe(48),
            database=str(Path.home() / '.local/share/llm-usage/usage.db'),
            sources=sources,
            status_inboxes=inboxes,
            homes=[str(h) for h in homes],
            codex_binary=shutil.which('codex'),
            opencode_auth=str(Path.home() / '.local/share/opencode/auth.json'),
            devin_auth=str(Path.home() / '.local/share/devin/credentials.toml'),
        ),
    )
    print(f'설정 생성: {path}')


ACCOUNT_HOOK_EVENTS = ('SessionStart', 'UserPromptSubmit', 'Stop')


def install_account_hooks(config: Any, script: Any, directory: Any) -> Any:
    """Add the account hook to one Claude settings file next to existing hooks.

    Homes that share this file (zerosub CLAUDE_CONFIG_DIR homes link to it) all run
    the hook. Re-running changes nothing once every event has it."""
    import shlex
    import time

    d = json.loads(config.read_text())
    hooks = d.setdefault('hooks', {})
    if not isinstance(hooks, dict):
        raise ValueError(f'지원하지 않는 hooks 형식: {config}')
    command = f'/usr/bin/python3 {shlex.quote(str(script))} --directory {shlex.quote(str(directory))}'
    changed = False
    for event in ACCOUNT_HOOK_EVENTS:
        groups = hooks.setdefault(event, [])
        if not isinstance(groups, list) or not all(
            isinstance(g, dict) and isinstance(g.get('hooks', []), list) for g in groups
        ):
            raise ValueError(f'지원하지 않는 hooks 형식: {config} · {event}')
        if any(
            'llm-usage/status/claudehook.py' in str(h.get('command', ''))
            for g in groups
            for h in g.get('hooks', [])
            if isinstance(h, dict)
        ):
            continue
        groups.append({'hooks': [{'type': 'command', 'command': command, 'timeout': 10}]})
        changed = True
    if changed:
        shutil.copy2(config, config.with_name(config.name + '.llm-usage-backup-' + str(int(time.time()))))
        atomic_json(Path(os.path.realpath(config)), d)
        print(f'Claude 계정 구분 훅 연결: {config}')
    return changed


def install_hooks(selected_windows_homes: Any = None) -> None:
    import shlex
    import time
    from . import claudehook, statusline

    # A saved collection path never authorizes writing another account's settings.
    current = Path.home()
    selected = windows_homes(selected_windows_homes)
    homes = ([current] if not re.match(r'^/mnt/[A-Za-z]/', str(current)) else []) + selected
    for home in homes:
        windows = home in selected
        directory = home / '.local/share/llm-usage/status'
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        wrapper = directory / 'statusline.py'
        shutil.copy2(statusline.__file__, wrapper)
        account_hook = directory / 'claudehook.py'
        shutil.copy2(claudehook.__file__, account_hook)
        if not windows and (home / '.claude/settings.json').exists():
            install_account_hooks(home / '.claude/settings.json', account_hook, directory)
        for route, relative in [
            ('claude-code', '.claude/settings.json'),
            ('antigravity', '.gemini/antigravity-cli/settings.json'),
        ]:
            config = home / relative
            if not config.exists():
                continue
            d = json.loads(config.read_text())
            old = d.get('statusLine', {})
            if 'llm-usage/status' in old.get('command', '') or 'llm-usage\\status' in old.get('command', ''):
                continue
            if old.get('type', 'command') != 'command':
                raise ValueError(f'지원하지 않는 상태줄 형식: {config}')
            backup = config.with_name(config.name + '.llm-usage-backup-' + str(int(time.time())))
            shutil.copy2(config, backup)
            atomic_json(directory / (route + '-original.json'), {'command': old.get('command')})
            if windows:
                command = windows_hook_command(wrapper, route, directory)
            else:
                command = f'/usr/bin/python3 {shlex.quote(str(wrapper))} --route {route} --directory {shlex.quote(str(directory))}'
            d['statusLine'] = {**old, 'type': 'command', 'command': command}
            if route == 'antigravity' and not old:
                d['statusLine']['stack_with_default'] = True
            atomic_json(Path(os.path.realpath(config)), d)
            print(f'상태 표시줄 연결: {config}')


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description='LLM Usage · 개인 구독 한도와 토큰 사용 기록')
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('usage')
    p.add_argument('--period', default='7d', choices=['today', '7d', '30d', 'all', 'custom'])
    p.add_argument('--start')
    p.add_argument('--end')
    p.add_argument('--granularity', choices=['day', 'hour', 'week', 'month'], default='day')
    p.add_argument('--group', choices=['provider', 'route', 'model', 'project', 'agent', 'account'], default='provider')
    p.add_argument('--cumulative', action='store_true')
    p.add_argument('--scope', help='kind:value (kind=route,provider,model,project,account)')
    p = sub.add_parser('limits')
    p.add_argument('--snapshot', action='store_true', help='고정된 형식(llm-usage.limits.v1)의 한도 스냅샷을 출력')
    p.add_argument(
        '--exit-code',
        action='store_true',
        help='출력 뒤 종료 코드로 상태를 알림 (0 충분 · 1 적음 · 2 소진 · 3 최신값 없음)',
    )
    p = sub.add_parser('doctor', help='설치 상태를 읽기 전용으로 점검 (종료 코드 0 정상 · 1 경고 · 2 문제)')
    p.add_argument('--preflight', action='store_true', help='설치 전 환경과 경로, 포트, Tailscale 상태 점검')
    p.add_argument('--json', action='store_true', help='점검 결과를 JSON 객체 하나로 출력')
    p = sub.add_parser('backup', help='백업 검사')
    verify = p.add_subparsers(dest='action', required=True).add_parser('verify', help='임시 경로에서 백업 시험 복원')
    verify.add_argument('--file', type=Path, help='검사할 .db.zst 또는 .db.gz 파일 (기본값은 최신 백업)')
    verify.add_argument('--json', action='store_true', help='검증 결과를 JSON으로 출력')
    sub.add_parser('brief', help='현재 한도를 한 줄로 출력 (상태줄·프롬프트용)')
    p = sub.add_parser('telemetry', help='로컬 전용 OTLP/HTTP JSON 사용량 수신')
    p.add_argument('--port', type=int, default=4318)
    p.add_argument('--token-file', required=True, type=Path)
    p = sub.add_parser('collect')
    p.add_argument('--once', action='store_true')
    for command in ('init', 'install-hooks'):
        p = sub.add_parser(command)
        if command == 'init':
            p.add_argument('--rescan', action='store_true', help='기존 설정을 보존하고 발견된 새 기록 경로만 추가')
        p.add_argument(
            '--windows-home',
            action='append',
            default=[],
            metavar='PATH',
            help='Explicit Windows home under /mnt/<drive>/... (repeatable; hooks require this on each run)',
        )
    return parser


def main() -> None:
    parser = _parser()
    args = parser.parse_args()
    if args.command == 'doctor':
        # Before settings() and Store(): both can write (restore recovery, migration).
        from .doctor import main as doctor

        sys.exit(doctor(args.json, preflight=args.preflight))
    os.umask(0o077)
    if args.command == 'backup':
        from .backup_verify import main as verify_backup

        sys.exit(verify_backup(args.file, args.json))
    if args.command in ('init', 'install-hooks'):
        try:
            if args.command == 'init':
                if args.rescan:
                    rescan(args.windows_home)
                else:
                    initialize(args.windows_home)
            else:
                install_hooks(args.windows_home)
        except ValueError as exc:
            parser.error(str(exc))
        return
    config = settings()
    if args.command == 'collect':
        from .collect import run

        run(config, args.once)
        return
    store = Store(config['database'], thresholds=config.get('thresholds'))
    try:
        if args.command == 'telemetry':
            from .telemetry import serve

            serve(store, args.port, args.token_file)
            return
        from .config import account_names, ended_routes

        ended = ended_routes(config)
        names = account_names(config)
        if args.command == 'brief':
            from .notify import brief_line

            print(brief_line(store.limits(ended=ended, names=names)))
            return
        if args.command == 'limits':
            data = store.limits(ended=ended, names=names)
            if args.snapshot or args.exit_code:
                from .notify import limits_snapshot, snapshot_exit_code

                snapshot = limits_snapshot(data)
                print(json.dumps(snapshot if args.snapshot else data, ensure_ascii=False, indent=2))
                if args.exit_code:
                    sys.exit(snapshot_exit_code(snapshot, data['low_percent']))
                return
        else:
            from .pricing import load_pricing

            data = store.usage(
                **{k: v for k, v in vars(args).items() if k != 'command'},
                pricing=load_pricing(config),
                subscriptions={k: v for k, v in (config.get('subscription_prices') or {}).items() if k not in ended},
                ended=ended,
                price_history=config.get('subscription_price_history'),
            )
    except (ValueError, TypeError, OverflowError) as exc:
        parser.error(str(exc))
    print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
