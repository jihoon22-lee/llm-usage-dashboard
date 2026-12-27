"""Read-only checks for the source installation path, before init creates a config."""

import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
from typing import Any

from .config import config_path
from .doctor import DISK_LOW_BYTES, OK, PROBLEM, UNKNOWN, WARNING, check, load_config

UV_VERSION = '0.12.23'


def _output(*args: str) -> str:
    return subprocess.check_output(args, text=True, timeout=5, stderr=subprocess.DEVNULL).strip()


def _tool(command: str, expected: str) -> dict[str, Any]:
    try:
        raw = _output(command, '--version')
        match = re.search(r'\b[v]?(\d+\.\d+\.\d+)', raw)
        version = match[1] if match else None
        ready = version == expected if command == 'uv' else version is not None and version.split('.')[0] == expected
        return check(command, command, OK if ready else WARNING, f'{version or "미확인"} · 권장 {expected}')
    except (OSError, subprocess.SubprocessError):
        return check(command, command, PROBLEM, f'{expected} 설치 및 PATH 확인 필요')


def _tailscale(config: Any) -> dict[str, Any]:
    def result(status: str, message: str) -> dict[str, Any]:
        return check('tailscale', 'Tailscale · HTTPS 9444', status, message)

    try:
        status = json.loads(_output('tailscale', 'status', '--json'))
        if status.get('BackendState') != 'Running':
            return result(PROBLEM, 'Tailscale 로그인과 실행 상태를 확인하세요.')
        node = status['Self']
        login = status['User'][str(node['UserID'])]['LoginName']
        dns = node['DNSName'].rstrip('.')
        if not dns or not login or login == 'tagged-devices':
            return result(PROBLEM, '개인 계정 로그인과 기기 DNS 이름을 확인하세요.')
        target = f'{dns}:9444'
        if config and (config.get('allowed_logins') != [login] or config.get('origin') != 'https://' + target):
            return result(PROBLEM, '기존 설정과 현재 Tailscale 소유자 또는 접속 주소가 다릅니다.')
        serve = json.loads(_output('tailscale', 'serve', 'status', '--json'))
        proxy = serve.get('Web', {}).get(target, {}).get('Handlers', {}).get('/', {}).get('Proxy')
        if serve.get('AllowFunnel', {}).get(target):
            return result(PROBLEM, '설치 전 9444 공개 Funnel 설정을 확인하세요.')
        if '9444' in serve.get('TCP', {}) and proxy not in (
            'unix:/run/llm-usage/http.sock',
            'http+unix:///run/llm-usage/http.sock',
        ):
            return result(PROBLEM, '9444에 다른 Serve 설정이 있습니다.')
        return result(OK, '개인 계정 로그인 확인 · 기존 Serve 설정 충돌 없음')
    except FileNotFoundError:
        return result(PROBLEM, 'Tailscale 설치와 PATH를 확인하세요.')
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        return result(
            WARNING, '로그인 또는 Serve 설정을 읽지 못했습니다. tailscale status와 serve status를 확인하세요.'
        )


def _port() -> dict[str, Any]:
    if Path('/etc/systemd/system/llm-usage.service').is_file():
        return check('port', '로컬 8766', UNKNOWN, '기존 서비스가 있어 설치기와 동일하게 바인딩 검사를 생략합니다.')
    try:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 8766))
    except OSError:
        return check('port', '로컬 8766', PROBLEM, '이미 사용 중이거나 바인딩할 수 없습니다.')
    return check('port', '로컬 8766', OK, '사용 가능')


def _destination(path: Path) -> dict[str, Any]:
    try:
        paths = [Path.home(), Path.cwd(), path, config_path().parent]
        if any(not re.fullmatch(r'/[A-Za-z0-9_./-]+', str(p)) or '..' in p.parts for p in paths):
            return check('paths', '설치 경로', PROBLEM, '공백이나 특수 문자가 없는 절대 경로가 필요합니다.')
        space = []
        for target in paths:
            parent = next(d for d in (target, *target.parents) if d.exists())
            if not os.access(parent, os.W_OK | os.X_OK):
                return check('paths', '설치 경로', PROBLEM, '홈·설정·통계·현재 디렉터리의 쓰기 권한을 확인하세요.')
            space.append(shutil.disk_usage(parent).free)
        free = min(space)
        return check(
            'paths',
            '경로 · 여유 공간',
            WARNING if free < DISK_LOW_BYTES else OK,
            f'쓰기 가능 · 최소 {free // (1024**2):,} MiB 남음',
            free_bytes=free,
        )
    except (OSError, StopIteration):
        return check('paths', '설치 경로', PROBLEM, '설치 경로 또는 디스크 정보를 확인할 수 없습니다.')


def run() -> list[dict[str, Any]]:
    configured = config_path().exists()
    config, error = load_config() if configured else (None, None)
    db = Path(config['database']) if config else Path.home() / '.local/share/llm-usage/usage.db'
    tools = ('git', 'npm', 'uvx', 'systemctl', 'sudo')
    missing = [cmd for cmd in tools if not shutil.which(cmd)]
    linux = sys.platform.startswith('linux') and Path('/run/systemd/system').is_dir()
    user = os.geteuid() != 0
    results = [
        check(
            'platform',
            'Linux · systemd',
            OK if linux else PROBLEM,
            'systemd 실행 확인' if linux else 'Linux 또는 WSL에서 systemd를 켜세요.',
        ),
        check(
            'owner',
            '설치 소유자',
            OK if user else PROBLEM,
            '일반 사용자' if user else '서비스를 사용할 일반 사용자로 실행하세요.',
        ),
        check('python', 'Python', OK if sys.version_info >= (3, 11) else PROBLEM, sys.version.split()[0]),
        check(
            'tools',
            '설치 도구',
            PROBLEM if missing else OK,
            '설치 필요 · ' + ', '.join(missing) if missing else 'Git, npm, uvx, systemctl, sudo 확인',
        ),
        _tool('uv', UV_VERSION),
        _tool('node', '24'),
        _destination(db.parent),
        _port(),
        _tailscale(config),
    ]
    if error:
        results.append(check('config', '기존 설정', PROBLEM, 'config.json 형식과 database 항목을 확인하세요.'))
    return results
