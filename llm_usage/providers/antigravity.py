"""Antigravity quota: desktop app RPC, Paseo zerosub cache and the `agy usage` fallback."""

import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

from ..store import stamp
from ..util import is_finite_number as number, log_exception
from .http import NoRedirect


# A 5h window resets at most five hours after any observation; allow for clock skew.
AGY_5H_HORIZON = 18000 + 600
# The same original reset jitters by seconds between status-line and app responses.
AGY_RESET_MATCH = 300
AGY_SPLIT_BUCKET = re.compile(r'(gemini|3p)-(5h|weekly)-\d+')


def agy_app_limits(store, c, data, checked):
    """Desktop-app GetUserStatus: per-model quotaInfo, stored in the status-line buckets.

    Each model carries one quotaInfo (the window that currently binds) and no window
    length. A reset more than five hours away can only be the weekly window. A nearer
    reset is the weekly one only when it matches the family's known weekly reset;
    otherwise it is the 5h window. Models of a family that report the same
    (fraction, reset) are one shared quota; differing values are stored separately
    with numerical suffixes, never merged. Nothing is written for a bucket the
    response did not describe."""
    c.execute("DELETE FROM limits WHERE route='antigravity' AND bucket LIKE 'app-%'")
    # Bucket labels are derived from the bucket names in the UI.
    c.execute("DELETE FROM state WHERE key LIKE 'label:antigravity:%'")
    configs = (((data.get('userStatus') or {}).get('cascadeModelConfigData') or {}).get('clientModelConfigs')) or []
    weekly = {
        r[0]: r[1]
        for r in c.execute(
            "SELECT bucket,resets FROM limits WHERE route='antigravity' "
            "AND bucket IN ('gemini-weekly','3p-weekly') AND resets>?",
            (checked,),
        )
    }
    groups = {}
    skipped = 0
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        quota = cfg.get('quotaInfo')
        if not isinstance(quota, dict):
            continue
        model = str(cfg.get('modelId') or '')
        family = 'gemini' if model.lower().startswith('gemini') else '3p'
        fraction = quota.get('remainingFraction')
        # QuotaInfo.remaining_fraction is a plain proto3 float without presence in
        # language server 2.19.1, so protojson omits exactly 0.0. Only a quota that
        # still carries its reset is read as exhausted.
        if fraction is None and quota.get('resetTime'):
            fraction = 0.0
        try:
            reset = stamp(quota.get('resetTime')) if quota.get('resetTime') else None
        except (TypeError, ValueError, AttributeError):
            reset = None
        if not number(fraction) or not 0 <= fraction <= 1 or not number(reset) or reset <= checked:
            skipped += 1
            continue
        known = weekly.get(family + '-weekly')
        window = (
            'weekly' if reset - checked > AGY_5H_HORIZON or (known and abs(reset - known) <= AGY_RESET_MATCH) else '5h'
        )
        groups.setdefault((family, window), {}).setdefault((fraction, reset), []).append(model)
    written = set()
    split = False
    for (family, window), values in sorted(groups.items()):
        split = split or len(values) > 1
        for n, ((fraction, reset), models) in enumerate(sorted(values.items(), key=lambda kv: (-len(kv[1]), kv[0][0]))):
            bucket = f'{family}-{window}' + ('' if n == 0 else f'-{n + 1}')
            store.limit(c, 'antigravity', bucket, fraction * 100, reset, checked, 'antigravity-app')
            written.add(bucket)
    # Numbered buckets only describe one response's split; drop those it no longer has.
    for (bucket,) in c.execute(
        "SELECT bucket FROM limits WHERE route='antigravity' AND source='antigravity-app'"
    ).fetchall():
        if AGY_SPLIT_BUCKET.fullmatch(bucket) and bucket not in written:
            c.execute("DELETE FROM limits WHERE route='antigravity' AND bucket=?", (bucket,))
    return len(written), skipped, split


# Last endpoint that answered GetUserStatus, per language-server pid.
_agy_endpoints = {}
_LOOPBACK = {
    'tcp': {'0100007F': '127.0.0.1', '00000000': '127.0.0.1'},
    'tcp6': {'00000000000000000000000001000000': '::1', '00000000000000000000000000000000': '::1'},
}


def _listening_ports(pid):
    """Loopback-reachable LISTEN endpoints owned by pid, from /proc (no ss/netstat dependency)."""
    inodes = set()
    try:
        for fd in os.listdir(f'/proc/{pid}/fd'):
            try:
                target = os.readlink(f'/proc/{pid}/fd/{fd}')
            except OSError:
                continue
            if target.startswith('socket:['):
                inodes.add(target[8:-1])
    except OSError:
        return []
    endpoints = set()
    for table, hosts in _LOOPBACK.items():
        try:
            with open(f'/proc/{pid}/net/{table}') as f:
                for line in list(f)[1:]:
                    parts = line.split()
                    if len(parts) > 9 and parts[3] == '0A' and parts[9] in inodes:
                        address, port = parts[1].split(':')
                        if address in hosts:
                            endpoints.add((hosts[address], int(port, 16)))
        except OSError:
            continue
    return sorted(endpoints)


def agy_app_servers():
    """Same-user Antigravity language servers. The CSRF token stays in memory only."""
    if not os.path.isdir('/proc'):
        return []
    found = []
    for entry in os.listdir('/proc'):
        if not entry.isdigit():
            continue
        try:
            if os.stat(f'/proc/{entry}').st_uid != os.getuid():
                continue
            with open(f'/proc/{entry}/cmdline', 'rb') as f:
                args = f.read().split(b'\0')
        except OSError:
            continue
        if not args or not args[0].endswith(b'/language_server') or b'antigravity' not in args[0]:
            continue
        token = None
        for i, arg in enumerate(args):
            if arg == b'--csrf_token' and i + 1 < len(args):
                token = args[i + 1].decode(errors='replace')
            elif arg.startswith(b'--csrf_token='):
                token = arg.split(b'=', 1)[1].decode(errors='replace')
        if token:
            found.append((int(entry), token))
    return found


def _tls_ready(host, port, context, timeout):
    try:
        with (
            socket.create_connection((host, port), timeout=timeout) as raw,
            context.wrap_socket(raw, server_hostname=host),
        ):
            return True
    except OSError:
        return False


def _agy_post(servers, method, timeout=10, probe=2):
    import ssl

    from .. import limits as _limits

    # Loopback only, to a port owned by the server process; its certificate is self-signed.
    context = ssl.create_default_context()
    # Do not inherit a weaker protocol floor from the host OpenSSL configuration.
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    body = json.dumps({'metadata': {'ideName': 'antigravity', 'extensionName': 'antigravity', 'locale': 'en'}}).encode()
    for pid in set(_agy_endpoints) - {pid for pid, _ in servers}:
        del _agy_endpoints[pid]
    last = None
    for pid, token in servers:
        endpoints = _limits._listening_ports(pid)
        cached = _agy_endpoints.get(pid)
        if cached in endpoints:
            endpoints = [cached] + [e for e in endpoints if e != cached]
        for host, port in endpoints:
            # Other ports of the server (LSP, extension host) may accept and never speak TLS;
            # a short handshake probe keeps them from holding the poll for the full timeout.
            if (host, port) != cached and not _limits._tls_ready(host, port, context, probe):
                last = 'TLS 미응답'
                continue
            request = urllib.request.Request(
                f'https://{"[" + host + "]" if ":" in host else host}:{port}/exa.language_server_pb.LanguageServerService/{method}',
                data=body,
                headers={
                    'Content-Type': 'application/json',
                    'Connect-Protocol-Version': '1',
                    'X-Codeium-Csrf-Token': token,
                },
            )
            try:
                with urllib.request.build_opener(
                    urllib.request.ProxyHandler({}), NoRedirect, urllib.request.HTTPSHandler(context=context)
                ).open(request, timeout=timeout) as response:
                    data = json.load(response)
                _agy_endpoints[pid] = (host, port)
                return data
            except urllib.error.HTTPError as exc:
                last = f'HTTP {exc.code}'
                exc.close()
            # A port that answers without speaking HTTP is one more wrong port, not the end of the search.
            except (OSError, ValueError, http.client.HTTPException) as exc:
                last = type(exc).__name__
    raise ConnectionError(last or 'no listening port')


def read_agy_app(servers, timeout=10, probe=2):
    return _agy_post(servers, 'GetUserStatus', timeout, probe)


def read_agy_quota(servers, timeout=10, probe=2):
    return _agy_post(servers, 'RetrieveUserQuotaSummary', timeout, probe)


# Dedicated named-pool buckets (e.g. 'gemini-argon-wtu-weekly') distinct from the base 4 buckets.
AGY_BASE_BUCKETS = frozenset({'gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'})
AGY_POOL_BUCKET = re.compile(r'(gemini|3p)-[a-z0-9-]+-(5h|weekly)(?:-\d+)?')
AGY_QUOTA_BUCKET = re.compile(r'[a-z0-9][a-z0-9-]{0,63}')
ZEROSUB_BUCKETS = {
    'agy-gemini-models-5-hour': 'gemini-5h',
    'agy-gemini-models-weekly': 'gemini-weekly',
    'agy-claude-and-gpt-models-5-hour': '3p-5h',
    'agy-claude-and-gpt-models-weekly': '3p-weekly',
}


def zerosub_bucket(window_id):
    """Map a Paseo zerosub Antigravity window ID to our canonical bucket ID."""
    if not isinstance(window_id, str):
        return None
    if window_id in ZEROSUB_BUCKETS:
        return ZEROSUB_BUCKETS[window_id]
    if not window_id.startswith('agy-'):
        return None
    slug = window_id[4:]
    slug = slug.replace('claude-and-gpt-models', '3p').replace('gemini-models', 'gemini')
    if slug.endswith('-5-hour'):
        slug = slug[:-7] + '-5h'
    return slug if AGY_QUOTA_BUCKET.fullmatch(slug) else None


def agy_zerosub_limits(store, c, route, entry, now, account_key=None):
    """Import one account's quota entry from Paseo zerosub/usage.json.

    Uses the original fetchedAt timestamp so stale cache entries are never
    presented as fresh. Unused windows (100% remaining with epoch-0 reset) keep
    reset=0 matching the status-line convention."""
    from ..antigravity_accounts import account_source
    from ..resources import SKEW, observe_account

    source_name = account_source(route)
    if not isinstance(entry, dict):
        return 0
    try:
        checked = stamp(entry.get('fetchedAt')) if entry.get('fetchedAt') else None
    except (TypeError, ValueError, AttributeError):
        checked = None
    if not number(checked) or checked <= 0 or checked > now + SKEW:
        checked = None
    if entry.get('error'):
        store.source(c, source_name, 'error', 'Paseo zerosub 한도 조회 오류', checked or now)
        return 0
    if checked is None:
        store.source(c, source_name, 'unavailable', 'Paseo zerosub 응답에 확인 시각이 없습니다.', now)
        return 0
    parsed_rows = []
    skipped = 0
    for row in entry.get('windows') or []:
        if not isinstance(row, dict):
            skipped += 1
            continue
        bucket = zerosub_bucket(row.get('id'))
        used = row.get('usedPercent')
        if not bucket or not number(used) or not 0 <= used <= 100:
            skipped += 1
            continue
        remaining = max(0.0, min(100.0, 100.0 - float(used)))
        try:
            reset = stamp(row.get('resetsAt')) if row.get('resetsAt') else None
        except (TypeError, ValueError, AttributeError):
            reset = None
        if reset is not None and not number(reset):
            reset = None
        if reset is not None and reset <= 0:
            reset = 0.0 if remaining >= 100.0 else None
        parsed_rows.append((bucket, remaining, reset))
    if parsed_rows and account_key:
        observe_account(c, route, account_key, checked, retain_matching_identity=True)
    written = set()
    for bucket, remaining, reset in parsed_rows:
        store.limit(c, route, bucket, remaining, reset, checked, source_name)
        written.add(bucket)
    if AGY_BASE_BUCKETS <= written:
        snap_key = 'quota_snapshot:' + route
        prev = store.state(c, snap_key)
        prev_checked = prev.get('checked', 0) if isinstance(prev, dict) else 0
        if not number(prev_checked) or prev_checked <= checked:
            store.save_state(c, snap_key, dict(checked=checked, source=source_name, buckets=sorted(written)))
        if skipped == 0:
            for bucket, row_checked in c.execute(
                'SELECT bucket,checked FROM limits WHERE route=?', (route,)
            ).fetchall():
                if (
                    bucket not in written
                    and AGY_POOL_BUCKET.fullmatch(bucket)
                    and (not number(row_checked) or row_checked < checked)
                ):
                    c.execute('DELETE FROM limits WHERE route=? AND bucket=?', (route, bucket))
    if written:
        detail = 'Paseo zerosub 한도 캐시 수신 · 로컬 읽기 전용'
        if skipped:
            detail += f' · 해석 불가 창 {skipped}개(미반영)'
        store.source(c, source_name, 'partial' if skipped else 'ok', detail, checked)
    else:
        store.source(c, source_name, 'unavailable', 'Paseo zerosub 응답에 해석 가능한 한도 필드가 없습니다.', checked)
    return len(written)


def poll_antigravity_zerosub(store, settings, contexts=None, now=None):
    """Read local Paseo zerosub/usage.json for active Antigravity accounts (no network calls)."""
    if settings.get('antigravity_zerosub_quota') is False:
        return 0
    from ..antigravity_accounts import accounts as discover_accounts, paseo_dirs
    from ..config import ended_routes

    now = now or time.time()
    usage_data = {}
    for paseo_dir in paseo_dirs(settings):
        path = paseo_dir / 'zerosub' / 'usage.json'
        if not path.is_file():
            continue
        try:
            parsed = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(parsed, dict):
            usage_data[paseo_dir] = parsed
    if not usage_data:
        return 0
    if contexts is None:
        contexts = discover_accounts(store, settings, now=now)
    ended = ended_routes(settings)
    updated = 0
    for ctx in contexts:
        route = ctx['route']
        if route in ended:
            continue
        references = set(ctx['cache_refs'])
        # For discovery-disabled installations the explicit default home still has its own cache.
        if not references and settings.get('antigravity_discover_homes') is False:
            for home in ctx['homes']:
                directory = Path(home['path']) / '.paseo'
                if home['kind'] == 'default' and settings.get('paseo_home'):
                    directory = Path(settings['paseo_home'])
                references.add((directory, 'antigravity-main'))
        entries = [usage_data[d][aid] for d, aid in sorted(references) if aid in usage_data.get(d, {})]
        if entries:
            with store.connect() as c:
                received = 0
                for entry in entries:
                    received += agy_zerosub_limits(store, c, route, entry, now, account_key=ctx.get('key'))
                updated += bool(received)
    return updated


def agy_quota_limits(store, c, data, checked):
    """Desktop-app RetrieveUserQuotaSummary: every bucket of every quota family.

    Each group carries all its windows with an explicit bucketId and window
    label, so no reset-horizon guessing is needed for these rows.
    remainingFraction is a plain proto3 float: an omitted value with a reset is
    a real 0 (exhausted). Buckets the response cannot describe are skipped."""
    c.execute("DELETE FROM limits WHERE route='antigravity' AND bucket LIKE 'app-%'")
    c.execute("DELETE FROM state WHERE key LIKE 'label:antigravity:%'")
    payload = data.get('response')
    if not isinstance(payload, dict):
        payload = data
    groups = payload.get('groups') if isinstance(payload, dict) else None
    written = set()
    skipped = 0
    for group in groups or []:
        if not isinstance(group, dict):
            continue
        for row in group.get('buckets') or []:
            if not isinstance(row, dict):
                skipped += 1
                continue
            bucket = row.get('bucketId')
            fraction = row.get('remainingFraction')
            if fraction is None and row.get('resetTime'):
                fraction = 0.0
            try:
                reset = stamp(row.get('resetTime')) if row.get('resetTime') else None
            except (TypeError, ValueError, AttributeError):
                reset = None
            if (
                not isinstance(bucket, str)
                or not AGY_QUOTA_BUCKET.fullmatch(bucket)
                or not number(fraction)
                or not 0 <= fraction <= 1
                or not number(reset)
                or reset <= checked
            ):
                skipped += 1
                continue
            store.limit(c, 'antigravity', bucket, fraction * 100, reset, checked, 'antigravity-app')
            written.add(bucket)
    if written:
        store.save_state(
            c,
            'quota_snapshot:antigravity',
            dict(checked=checked, source='antigravity-app', buckets=sorted(written)),
        )
    # Numbered splits exist only when per-model reads disagree; the group-level
    # summary never produces them, so drop leftovers of an earlier read. When the
    # summary parsed cleanly without skipped buckets, also drop retired dedicated
    # pool buckets (e.g. a removed model-specific pool like gemini-argon-wtu-weekly);
    # limit_history retains past observations for reports.
    clean_summary = bool(written) and skipped == 0
    for (bucket,) in c.execute(
        "SELECT bucket FROM limits WHERE route='antigravity' AND source='antigravity-app'"
    ).fetchall():
        if bucket not in written and (
            AGY_SPLIT_BUCKET.fullmatch(bucket) or (clean_summary and AGY_POOL_BUCKET.fullmatch(bucket))
        ):
            c.execute("DELETE FROM limits WHERE route='antigravity' AND bucket=?", (bucket,))
    return len(written), skipped


def poll_antigravity_app(store, settings, servers=None, reader=None, quota_reader=None):
    """Quota as seen by the running desktop app; distinct from status-line receipt.

    RetrieveUserQuotaSummary is tried first because it describes every window of
    every quota family. GetUserStatus — one binding window per model — remains
    the fallback for servers that cannot answer it. Never raises: a failure here
    must not stop the other providers' polling."""
    if settings.get('antigravity_app_quota') is False:
        return
    from .. import limits as _limits

    checked = time.time()
    try:
        servers = _limits.agy_app_servers() if servers is None else servers
        if not servers:
            with store.connect() as c:
                if c.execute("SELECT 1 FROM sources WHERE name='antigravity-app'").fetchone():
                    store.source(
                        c,
                        'antigravity-app',
                        'unavailable',
                        '데스크톱 앱 language server 미발견 · 구형 앱 실행 중 또는 Antigravity 2.34+는 상태줄 경로를 사용합니다.',
                        checked,
                    )
            return
        try:
            summary = (quota_reader or _limits.read_agy_quota)(servers)
        except ConnectionError:
            summary = None
        if summary is not None:
            with store.connect() as c:
                n, skipped = agy_quota_limits(store, c, summary, checked)
                if n:
                    notes = ['WSL 데스크톱 앱 한도 요약 조회 · 내부 경로 · 응답의 창 레이블 사용']
                    if skipped:
                        notes.append(f'잔여 비율·초기화 시각을 해석할 수 없는 버킷 {skipped}개(미반영)')
                    store.source(c, 'antigravity-app', 'partial' if skipped else 'ok', ' · '.join(notes), checked)
                    return
        data = (reader or _limits.read_agy_app)(servers)
        with store.connect() as c:
            n, skipped, split = agy_app_limits(store, c, data, checked)
            notes = ['WSL 데스크톱 앱 조회 · 내부 경로 · 창 길이는 초기화 시각으로 판단']
            if split:
                notes.append('같은 계열의 서로 다른 한도를 따로 표시')
            if skipped:
                notes.append(f'잔여 비율·초기화 시각을 해석할 수 없는 모델 {skipped}개(미반영)')
            store.source(
                c,
                'antigravity-app',
                'partial' if n and (split or skipped) else 'ok' if n else 'unavailable',
                ' · '.join(notes) if n else '앱 응답에 해석 가능한 한도 필드가 없습니다.',
                checked,
            )
    except Exception as exc:
        log_exception('antigravity-app poll', exc)
        # Neither the CSRF token nor the response body is recorded.
        with store.connect() as c:
            store.source(
                c,
                'antigravity-app',
                'error',
                f'데스크톱 앱 한도 조회 실패 ({exc if isinstance(exc, ConnectionError) else type(exc).__name__})',
                checked,
            )


# `agy usage` exists since 1.5.22; 1.5.28 is the first release that no longer reports a
# missing remaining count as 0, and the oldest one read here.
AGY_CLI_MIN_VERSION = (1, 5, 28)
AGY_CLI_TIMEOUT = 45
AGY_CLI_OUTPUT_LIMIT = 1 << 20
# Just under the collector's five-minute poll, so a late cycle is not skipped.
AGY_CLI_INTERVAL = 240
AGY_CLI_BINARY_STATE = 'antigravity_cli_binary'
# A login that never answered (an Antigravity account no longer used) is not reported as a
# failing source for ever: after this many failures in a row it is asked every six hours.
AGY_CLI_QUIET_AFTER = 3
AGY_CLI_QUIET_RETRY = 21600
AGY_CLI_QUIET = 'agy usage가 한 번도 답하지 않았습니다 · 6시간마다 다시 확인 · agy 로그인 상태를 확인하세요.'
# A version that could not be read (a slow start, a momentary failure) is asked again later.
AGY_CLI_VERSION_RETRY = 3600
AGY_CLI_IDLE = '상태줄·Paseo 캐시가 최신 값을 주고 있어 대기 중'


class AgyCliFailed(RuntimeError):
    """`agy usage` gave no usable answer. Carries no output: stderr can name the account."""


class AgyCliUnsupported(AgyCliFailed):
    """The run took a model turn instead of answering usage: this binary is not asked again."""


def _agy_cli_env():
    # The collector's home is read-only; an update attempt there can only fail.
    return dict(os.environ, AGY_CLI_DISABLE_AUTO_UPDATE='true')


def agy_cli_version(binary):
    """(major, minor, patch) of `agy --version`; None when it cannot be read."""
    try:
        done = subprocess.run(
            [binary, '--version'],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=10,
            env=_agy_cli_env(),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    found = re.search(rb'(\d+)\.(\d+)\.(\d+)', done.stdout[:200]) if done.returncode == 0 else None
    return tuple(int(part) for part in found.groups()) if found else None


def _wait_then_end_group(process, timeout):
    """Wait for the CLI itself, then end whatever is left of its process group.

    The exit is observed without reaping, so the group ID is still the CLI's own when the
    group is killed: helpers it started do not outlive the run, on a timeout or after a
    normal exit. Returns False when the CLI had to be stopped at the deadline."""
    deadline = time.monotonic() + timeout
    finished = False
    while True:
        try:
            done = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
        except ChildProcessError:
            done = True
        if done:
            finished = True
            break
        if time.monotonic() >= deadline:
            break
        time.sleep(0.05)
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except OSError:
        pass
    process.wait()
    return finished


def read_agy_cli(binary, cwd=None, timeout=AGY_CLI_TIMEOUT):
    """One `agy usage --json`: the account quota without starting a conversation.

    stderr is discarded (with a read-only home the CLI logs there, and the log names the
    account). stdout goes to an unnamed temporary file, not a pipe, so a helper process that
    keeps it open cannot hold the collector; the CLI's process group is ended when it exits
    or after `timeout`."""
    with tempfile.TemporaryFile() as output:
        try:
            process = subprocess.Popen(
                [binary, 'usage', '--json'],
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.DEVNULL,
                cwd=cwd,
                env=_agy_cli_env(),
                start_new_session=True,
            )
        except OSError:
            # Not a login problem: account_poll would otherwise wait for a new credential.
            raise AgyCliFailed('cannot start') from None
        if not _wait_then_end_group(process, timeout):
            raise subprocess.TimeoutExpired([binary, 'usage', '--json'], timeout)
        output.seek(0)
        text = output.read(AGY_CLI_OUTPUT_LIMIT + 1)
    if process.returncode != 0 or not text or len(text) > AGY_CLI_OUTPUT_LIMIT:
        raise AgyCliFailed('no usable output')
    try:
        data = json.loads(text)
    except (ValueError, UnicodeDecodeError):
        raise AgyCliFailed('not JSON') from None
    if not isinstance(data, dict):
        raise AgyCliFailed('not an object')
    # A model turn means this binary took `usage` as a prompt: asking again would spend quota.
    if data.get('num_turns'):
        raise AgyCliUnsupported('took a turn')
    command = data.get('command')
    if not isinstance(command, dict) or command.get('name') != 'usage':
        raise AgyCliFailed('not a usage answer')
    return data


def agy_cli_limits(store, c, route, data, checked, account_key=None, source='antigravity-cli'):
    """Every bucket of `agy usage --json` (command.data.groups[].buckets[]).

    remaining_fraction is taken only when present and within 0..1; a missing value is
    skipped, never 0. A bucket the provider marks `disabled` (a 5-hour window while the
    weekly one is exhausted) keeps the provider's value and its missing reset, as the status
    line stores it, with `provider_disabled` in its scope. Returns (written, skipped)."""
    from ..resources import observe_account

    command = data.get('command') if isinstance(data, dict) else None
    body = command.get('data') if isinstance(command, dict) else None
    groups = body.get('groups') if isinstance(body, dict) else None
    parsed = []
    skipped = 0
    for group in groups if isinstance(groups, list) else ():
        for row in (group.get('buckets') if isinstance(group, dict) else None) or ():
            if not isinstance(row, dict):
                skipped += 1
                continue
            bucket = row.get('id')
            fraction = row.get('remaining_fraction')
            if (
                not isinstance(bucket, str)
                or not AGY_QUOTA_BUCKET.fullmatch(bucket)
                or not number(fraction)
                or not 0 <= fraction <= 1
            ):
                skipped += 1
                continue
            raw_reset = row.get('reset_time')
            try:
                reset = stamp(raw_reset) if raw_reset else None
            except (TypeError, ValueError, AttributeError):
                reset = None
            scope = {}
            if raw_reset and not number(reset):
                reset = None
                scope['reset_unparsed'] = True
            elif reset is not None and reset <= 0:
                # The other Antigravity paths' convention for a window not used yet.
                reset = 0.0 if fraction >= 1 else None
            if row.get('disabled') is True:
                scope['provider_disabled'] = True
            parsed.append((bucket, fraction * 100, reset, scope))
    if parsed and account_key:
        observe_account(c, route, account_key, checked, retain_matching_identity=True)
    written = set()
    for bucket, remaining, reset, scope in parsed:
        store.limit(c, route, bucket, remaining, reset, checked, source, metadata=scope)
        written.add(bucket)
    if AGY_BASE_BUCKETS <= written:
        snap_key = 'quota_snapshot:' + route
        prev = store.state(c, snap_key)
        prev_checked = prev.get('checked', 0) if isinstance(prev, dict) else 0
        if not number(prev_checked) or prev_checked <= checked:
            store.save_state(c, snap_key, dict(checked=checked, source=source, buckets=sorted(written)))
    return len(written), skipped


def _agy_cli_waiting(store, detail, only=None, other_than=None):
    """An existing `antigravity-cli` row that is not being asked says so. No row is created,
    and an earlier error or ok does not stay as a failure or an old value."""
    with store.connect() as c:
        names = [
            name
            for name, status in c.execute(
                "SELECT name,status FROM sources WHERE name='antigravity-cli' OR name LIKE 'antigravity-cli:%'"
            ).fetchall()
            # A subscription marked ended keeps that mark.
            if status != 'ended' and (only is None or name == only) and name != other_than
        ]
        for name in names:
            store.source_changed(c, name, 'unavailable', detail)


def _agy_cli_binary(store, binary):
    """Whether this exact binary answers `agy usage`; the version is asked once per build."""
    from .. import limits as _limits

    try:
        resolved = os.path.realpath(binary)
        stat = os.stat(resolved)
        signature = [resolved, stat.st_mtime_ns, stat.st_size]
    except OSError:
        return None
    with store.connect() as c:
        state = store.state(c, AGY_CLI_BINARY_STATE, {})
    unread = (
        isinstance(state, dict)
        and state.get('version') is None
        and state.get('answered') is not False
        and time.time() - (state.get('asked') or 0) >= AGY_CLI_VERSION_RETRY
    )
    if not isinstance(state, dict) or state.get('signature') != signature or unread:
        version = _limits.agy_cli_version(binary)
        state = dict(
            signature=signature,
            version='.'.join(map(str, version)) if version else None,
            supported=bool(version and version >= AGY_CLI_MIN_VERSION),
            asked=time.time(),
        )
        with store.connect() as c:
            store.save_state(c, AGY_CLI_BINARY_STATE, state)
    return state


def poll_antigravity_cli(store, settings, contexts=None, now=None):
    """Fallback quota read through the official `agy usage --json`.

    Only for the account logged in to this process's own home, and only while the status
    line and the Paseo cache have left one of its four base windows unread for longer than
    the stale threshold minus one poll: a value would otherwise turn stale before the next
    cycle. The run costs a few seconds and a few hundred MB for that moment, so it is not
    made while another path is current. Never raises."""
    if settings.get('antigravity_cli_quota') is False:
        return False
    try:
        return _poll_antigravity_cli(store, settings, contexts, now or time.time())
    except Exception as exc:
        log_exception('antigravity-cli poll', exc)
        return False


def _poll_antigravity_cli(store, settings, contexts, now):
    from .. import limits as _limits
    from ..antigravity_accounts import AUTH_RELATIVE, FAMILY, accounts as discover_accounts, identity_of, suffix
    from ..config import ended_routes
    from ..db.schema import QUOTA_PARENTS
    from .http import account_poll

    if contexts is None:
        ended = ended_routes(settings)
        contexts = [ctx for ctx in discover_accounts(store, settings, now=now) if ctx['route'] not in ended]
    # The CLI reads the login of the home it runs in, so only that home's account is asked.
    own_auth = os.path.realpath(Path.home() / AUTH_RELATIVE)
    found = None
    for ctx in contexts:
        for home in ctx['homes']:
            if (
                home.get('kind') == 'default'
                and home.get('auth_file')
                and os.path.realpath(home['auth_file']) == own_auth
            ):
                found = ctx, home
    if found is None or not found[1].get('has_token'):
        _agy_cli_waiting(store, '이 홈의 Antigravity CLI 로그인을 확인하지 못해 대기 중')
        return False
    ctx, home = found
    route = ctx['route']
    source = 'antigravity-cli' + suffix(route)
    # After a login change the earlier account's row would otherwise keep its last state.
    _agy_cli_waiting(store, '이 홈의 로그인이 다른 계정으로 바뀌어 대기 중', other_than=source)
    if identity_of(home['auth_file'])[0] != ctx['key']:
        # The login file does not name this account itself: an answer could not be accepted.
        _agy_cli_waiting(store, '이 홈의 로그인 계정을 확인하지 못해 대기 중', only=source)
        return False
    with store.connect() as c:
        rows = c.execute('SELECT bucket,checked,source,remaining,resets FROM limits WHERE route=?', (route,)).fetchall()
    seen = {row[0]: row for row in rows}
    wait = max(60, store.thresholds['stale_seconds'] - 300)

    def read_recently(bucket):
        row = seen.get(bucket)
        return bool(row and number(row[1]) and now - row[1] < wait)

    def applies(bucket):
        # While a weekly window is exhausted the provider does not apply its 5-hour window,
        # and the Paseo cache then leaves that window out. Asking the CLI for it every cycle
        # would only repeat "not applied"; it is asked again once the weekly window is not 0.
        parent = QUOTA_PARENTS.get((FAMILY, bucket))
        if not parent or not read_recently(parent):
            return True
        _, _, _, remaining, resets = seen[parent]
        return not (number(remaining) and remaining <= 0 and (not number(resets) or resets > now))

    current = all(read_recently(bucket) for bucket in AGY_BASE_BUCKETS if applies(bucket))
    if current:
        # Its own values are still current: nothing to say. Another path's are: it is waiting.
        if not any(row[2] == source for row in rows if row[0] in AGY_BASE_BUCKETS):
            _agy_cli_waiting(store, AGY_CLI_IDLE, only=source)
        return False
    binary = settings.get('antigravity_binary') or _limits.shutil.which('agy')
    if not binary:
        _agy_cli_waiting(store, 'agy 실행 파일을 찾지 못했습니다.', only=source)
        return False
    build = _agy_cli_binary(store, binary)
    if build is None:
        _agy_cli_waiting(store, 'agy 실행 파일을 읽지 못했습니다.', only=source)
        return False
    if not build.get('supported'):
        required = '.'.join(map(str, AGY_CLI_MIN_VERSION))
        detail = (
            '설치된 agy가 usage 조회에 답하지 않아 실행 파일이 바뀔 때까지 대기 중'
            if build.get('answered') is False
            else f"agy {required} 이상에서 조회합니다 (설치된 버전 {build.get('version') or '확인 불가'})."
        )
        with store.connect() as c:
            store.source_changed(c, source, 'unavailable', detail)
        return False
    auth_file = Path(home['auth_file'])
    state_key = 'antigravity_cli_poll' + suffix(route)
    try:
        credential = auth_file.stat().st_mtime_ns
    except OSError:
        credential = None
    with store.connect() as c:
        state = store.state(c, state_key, {})
        if state.get('failures', 0) >= AGY_CLI_QUIET_AFTER and state.get('credential_mtime') != credential:
            # A new login is worth asking at once.
            store.save_state(c, state_key, {})
    attempted = []
    received = []

    def read():
        attempted.append(True)
        try:
            data = _limits.read_agy_cli(binary, cwd=str(Path(store.path).parent))
        except AgyCliUnsupported:
            with store.connect() as c:
                store.save_state(c, AGY_CLI_BINARY_STATE, dict(build, supported=False, answered=False))
            raise
        # The answer belongs to whoever is logged in when the CLI ran.
        if identity_of(auth_file)[0] != ctx['key']:
            raise AgyCliFailed('login changed')
        return data

    def record(c, data, checked):
        written, skipped = agy_cli_limits(store, c, route, data, checked, account_key=ctx['key'], source=source)
        received.append(written)
        detail = 'agy usage 조회 · 다른 경로의 값이 오래될 때만 실행'
        if skipped:
            detail += f' · 해석 불가 버킷 {skipped}개(미반영)'
        return written, detail

    account_poll(
        store,
        auth_file,
        state_key,
        source,
        'Antigravity CLI 로그인 확인 필요 · agy를 실행해 로그인하세요.',
        read,
        record,
        interval=AGY_CLI_INTERVAL,
    )
    if not received:
        with store.connect() as c:
            state = store.state(c, state_key, {})
            answered_before = c.execute('SELECT 1 FROM source_health WHERE name=?', (source,)).fetchone()
            if not answered_before and state.get('failures', 0) >= AGY_CLI_QUIET_AFTER:
                # Also between attempts, so a waiting text from a moment when another
                # path was current does not stay over windows that are old again.
                store.source_changed(c, source, 'unavailable', AGY_CLI_QUIET)
                if attempted:
                    store.save_state(c, state_key, dict(state, next_attempt=time.time() + AGY_CLI_QUIET_RETRY))
    return bool(received and received[0])
