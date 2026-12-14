#!/usr/bin/env python3
"""Install only service units and the dedicated Serve port. No app dependencies on WRG."""

from typing import Any

import re
import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

from install_common import prepare_data_directory, resolve_owner, service_path

PROJECT = Path(__file__).resolve().parents[1]
UNITS = Path('/etc/systemd/system')
BACKUPS = Path('/var/backups/llm-usage')


def run(*args: Any, capture: bool = False) -> Any:
    return subprocess.run(args, check=True, text=True, stdout=subprocess.PIPE if capture else None).stdout


def healthy(seconds: Any = 60) -> bool:
    """Whether the web unit answers /healthz within `seconds`. A refused connection returns
    at once, so the wait goes by the clock (a minute, as the unit updater's does) and not by
    a count of attempts that a slow first start outlasts."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
                'http://127.0.0.1:8766/healthz', timeout=2
            ) as response:
                if response.status == 200:
                    return True
        except OSError:
            pass
        time.sleep(0.25)
    return False


def build_frontend(owner: Any) -> None:
    frontend = PROJECT / 'frontend'
    if not (frontend / 'package.json').is_file() or (PROJECT / 'llm_usage/web/dist/index.html').is_file():
        return
    # sudo's secure_path may only contain the system Node. Set PATH after
    # dropping privileges so a service owner's local Node installation works.
    path = str(Path(owner.pw_dir) / '.local/bin') + os.pathsep + os.environ.get('PATH', os.defpath)
    npm = ['sudo', '-H', '-u', owner.pw_name, '--', '/usr/bin/env', 'PATH=' + path, 'npm']
    subprocess.run([*npm, 'ci', '--no-audit', '--no-fund'], cwd=frontend, check=True)
    subprocess.run([*npm, 'run', 'build'], cwd=frontend, check=True)


def _render_units(owner_name: Any, gid: Any, home: Any, config_path: Any, data_dir: Any) -> tuple[Any, Any]:
    env = (
        f'Environment=LLM_USAGE_CONFIG={config_path}\n'
        f'Environment=HOME={home}\n'
        f'Environment=PATH={home}/.local/bin:/usr/local/bin:/usr/bin:/bin\n'
    )
    common = f'''Type=simple
User={owner_name}
Group={gid}
WorkingDirectory={PROJECT}
{env}RestartSec=5
TimeoutStopSec=20
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=read-only
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
UMask=0077
TasksMax=96
'''
    web = f'''[Unit]
Description=LLM Usage
Wants=llm-usage-collector.service
After=network.target
[Service]
{common}Restart=on-failure
ExecStart={PROJECT}/.venv/bin/gunicorn --no-control-socket --workers 1 --threads 4 --timeout 120 --umask 0077 --bind 127.0.0.1:8766 --bind unix:/run/llm-usage/http.sock llm_usage.webapp:create_app()
RuntimeDirectory=llm-usage
RuntimeDirectoryMode=0700
ReadWritePaths={data_dir}
MemoryHigh=192M
MemoryMax=384M
[Install]
WantedBy=multi-user.target
'''
    collector = f'''[Unit]
Description=LLM Usage background collector
PartOf=llm-usage.service
After=network-online.target
[Service]
{common}# A signal from outside systemd (e.g. a stray kill) must not leave collection stopped;
# systemctl stop and the web unit's PartOf stop still stop it.
Restart=always
# The collector pings the watchdog every loop; a hung loop is restarted too.
WatchdogSec=1800
NotifyAccess=main
ExecStart={PROJECT}/.venv/bin/llm-usage collect
ReadWritePaths={data_dir} -{home}/.codex
# The page cache of a DB that grows past 1 GB counts here too; below this the collector
# is reclaimed and slowed instead of stopped (MemoryMax).
MemoryHigh=768M
MemoryMax=1024M
Nice=10
'''
    return web, collector


def _register_resource_guard(origin: Any) -> None:
    dest = Path('/opt/wsl-resource-guard')
    if not (dest / 'wsl_resource_guard/service_control.py').exists():
        raise RuntimeError('Resource Guard 서비스 관리 설치가 필요합니다.')
    sys.path.insert(0, str(dest))
    from wsl_resource_guard.services import ServiceError, request_control

    for _ in range(60):
        try:
            registered = request_control({'op': 'list'})
            break
        except ServiceError:
            time.sleep(0.25)
    else:
        raise RuntimeError('Resource Guard 서비스 관리자 준비 실패')
    if not any(row['id'] == 'llm-usage' for row in registered['services']):
        request_control(
            {
                'op': 'register',
                'key': 'systemd:llm-usage.service',
                'name': 'LLM Usage',
                'url': origin + '/',
            }
        )


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--owner', help='Non-root service owner (defaults to SUDO_USER)')
    p.add_argument(
        '--resource-guard', action='store_true', help='Register with the installed Resource Guard service controller'
    )
    args = p.parse_args()
    if os.geteuid() != 0:
        p.error('관리자 권한으로 실행하세요.')
    try:
        owner = resolve_owner(args.owner, PROJECT)
    except ValueError as exc:
        p.error(str(exc))
    args.owner = owner.pw_name
    home = Path(owner.pw_dir)
    config_path = home / '.config/llm-usage/config.json'
    config = json.loads(config_path.read_text())
    try:
        data_dir = service_path(config['database']).parent
    except (KeyError, ValueError):
        p.error('설정의 database에 안전한 절대 경로가 필요합니다.')
    status = json.loads(run('tailscale', 'status', '--json', capture=True))
    node = status['Self']
    dns = node['DNSName'].rstrip('.')
    login = status['User'][str(node['UserID'])]['LoginName']
    if config['origin'] != f'https://{dns}:9444' or config['allowed_logins'] != [login]:
        raise RuntimeError('Tailscale 소유자/주소 불일치')
    serve = json.loads(run('tailscale', 'serve', 'status', '--json', capture=True))
    target = f'{dns}:9444'
    proxy = serve.get('Web', {}).get(target, {}).get('Handlers', {}).get('/', {}).get('Proxy')
    if '9444' in serve.get('TCP', {}) and proxy not in (
        'unix:/run/llm-usage/http.sock',
        'http+unix:///run/llm-usage/http.sock',
    ):
        raise RuntimeError('9444 포트 사용 중')
    if serve.get('AllowFunnel', {}).get(target):
        raise RuntimeError('9444 공개 Funnel 설정을 먼저 해제해야 합니다.')
    if not (UNITS / 'llm-usage.service').exists():
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 8766))
    try:
        prepare_data_directory(data_dir, owner)
    except ValueError as exc:
        p.error(str(exc))
    existing = UNITS / 'llm-usage.service'
    if existing.exists() and re.search(
        r'^WorkingDirectory=.*/\.local/lib/llm-usage/current$', existing.read_text(), re.M
    ):
        sys.exit(
            '이 설치는 릴리스 환경(~/.local/lib/llm-usage/current)으로 실행 중입니다. 설치기를 다시 실행하면 유닛이 이 checkout을 '
            '가리키게 되므로 중단합니다. 업데이트는 packaging/deploy.py, 유닛 변경은 packaging/system_update.py를 사용하세요.'
        )
    backup = BACKUPS / time.strftime('%Y%m%d-%H%M%S')
    backup.mkdir(parents=True, mode=0o700)
    (backup / 'tailscale-serve.json').write_text(json.dumps(serve))
    web, collector = _render_units(args.owner, owner.pw_gid, home, config_path, data_dir)
    build_frontend(owner)
    for name, content in [('llm-usage.service', web), ('llm-usage-collector.service', collector)]:
        dest = UNITS / name
        if dest.exists():
            shutil.copy2(dest, backup / name)
        dest.write_text(content)
        dest.chmod(0o644)
    run('systemctl', 'daemon-reload')
    run('systemctl', 'enable', 'llm-usage.service')
    run('systemctl', 'restart', 'llm-usage.service')
    if not healthy():
        raise RuntimeError('LLM Usage 서버 상태 점검 실패')
    run('tailscale', 'serve', '--bg', '--https=9444', 'unix:/run/llm-usage/http.sock')
    if args.resource_guard:
        _register_resource_guard(config['origin'])
    print('Installed: ' + config['origin'] + '/')
    print('Backup: ' + str(backup))


if __name__ == '__main__':
    main()
