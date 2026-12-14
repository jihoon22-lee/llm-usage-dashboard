"""Notifications sent by the collector, so they arrive while no page is open.

Channels are configured in local.json under "notify" (ntfy topic URL, a
Discord/Slack-compatible webhook URL, or a Telegram bot token and chat). Their
values are secrets: they are never written to the statistics DB, logs or API
responses. Only transitions are sent (a quota becoming low, not every poll).
"""

from typing import Any

import http.client
import json
import re
import socket
import ssl
import time
import urllib.error
import urllib.request
from datetime import datetime
from urllib.parse import urlsplit

from .store import KST
from .util import check_public_host, validate_https_url

_TELEGRAM_SEND_TOKEN_RE = re.compile(r'[A-Za-z0-9:_-]{1,150}')

CHANNEL_KEYS = ('ntfy_url', 'webhook_url', 'telegram_token', 'telegram_chat')
EVENTS = {
    'low': '잔여 적음',
    'exhausted': '소진',
    'recovered': '초기화 후 회복',
    'spike': '사용량 급증',
    'collector': '수집기 재시작',
    'source': '수집 실패 지속',
    'budget': '프로젝트 예산',
    'report': '주간 리포트',
    'unused': '초기화 전 남은 한도',
    'daily': '일일 요약',
}
# Events that stay off until turned on in the settings.
OFF_BY_DEFAULT = {'unused', 'daily'}
SOURCE_ERROR_MINUTES = 30
COLLECTOR_GAP_MINUTES = 10
STATE_KEY = 'notify:state'
SOURCE = '외부 알림'


def wanted(notify: Any, kind: Any) -> Any:
    """Whether the settings send this kind of message."""
    return ((notify or {}).get('events') or {}).get(kind, kind not in OFF_BY_DEFAULT)


def notification_url(value: Any, *, allow_private: bool = False) -> Any:
    """Parse a secret HTTPS endpoint without ever echoing it in a validation error."""
    return validate_https_url(
        value,
        reject_private=not allow_private,
        error_message='알림 주소는 사용자 정보 없는 유효한 HTTPS 주소여야 합니다.',
        splitter=urlsplit,
    )


def configured(notify: Any) -> list[Any]:
    notify = notify or {}
    return [
        name
        for name, keys in (
            ('ntfy', ('ntfy_url',)),
            ('webhook', ('webhook_url',)),
            ('telegram', ('telegram_token', 'telegram_chat')),
        )
        if all(notify.get(k) for k in keys)
    ]


def masked(notify: Any) -> dict[str, Any]:
    """What the settings page may show: which channels are set, never their values."""
    notify = notify or {}

    def hint(url: Any) -> Any:
        try:
            return notification_url(url).netloc
        except ValueError:
            return '설정됨'

    return dict(
        channels={
            'ntfy': hint(notify['ntfy_url']) if notify.get('ntfy_url') else None,
            'webhook': hint(notify['webhook_url']) if notify.get('webhook_url') else None,
            'telegram': '설정됨' if notify.get('telegram_token') and notify.get('telegram_chat') else None,
        },
        events={k: wanted(notify, k) for k in EVENTS},
        quiet=notify.get('quiet'),
    )


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """Connect only to a pre-validated public IP while preserving original SNI and cert verification."""

    _context: Any
    source_address: Any

    def __init__(self, host: Any, port: Any = None, *, pinned_ips: Any = (), **kwargs: Any) -> None:
        super().__init__(host, port=port, **kwargs)
        self._pinned_ips = tuple(pinned_ips)

    def connect(self) -> None:
        last_err = None
        for ip in self._pinned_ips:
            try:
                sock = socket.create_connection((ip, self.port), self.timeout, self.source_address)
                self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
                return
            except OSError as exc:
                last_err = exc
        raise last_err or OSError('no reachable validated IP')


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    _context: Any

    def __init__(self, pinned_ips: Any, context: Any = None) -> None:
        super().__init__(context=context or ssl.create_default_context())
        self._pinned_ips = tuple(pinned_ips)

    def https_open(self, req: Any) -> Any:
        return self.do_open(
            lambda host, **kw: _PinnedHTTPSConnection(host, pinned_ips=self._pinned_ips, context=self._context, **kw),
            req,
        )


def _open(request: Any, timeout: Any) -> Any:
    """Like every other outbound call, a redirect is not followed: it would repeat the request
    as a GET without the message, and the answer would read as a delivery."""
    from .limits import NoRedirect

    parts = urlsplit(request.full_url)
    if parts.scheme not in ('https', 'http'):
        raise ValueError('지원하지 않는 알림 URL 스킴입니다.')
    handlers: list[Any] = [NoRedirect]
    if parts.scheme == 'https':
        pinned_ips = check_public_host(parts.hostname or '', parts.port or 443)
        handlers.append(_PinnedHTTPSHandler(pinned_ips))
    return urllib.request.build_opener(*handlers).open(request, timeout=timeout)


def _post(url: Any, payload: Any, timeout: Any) -> None:
    data = json.dumps(payload, ensure_ascii=False).encode()
    request = urllib.request.Request(url, data=data, headers={'Content-Type': 'application/json'})  # noqa: S310 — _open() validates scheme and pins public IP
    with _open(request, timeout=timeout) as response:
        response.read(256)


def send(notify: Any, title: Any, body: Any, timeout: Any = 10) -> Any:
    """Send to every configured channel. Returns {channel: error text} for failures;
    error text names only the status or exception type, never a URL or token."""
    errors = {}
    for channel in configured(notify):
        try:
            if channel == 'ntfy':
                parts = notification_url(notify['ntfy_url'])
                topic = parts.path.strip('/')
                if not topic or '/' in topic:
                    raise ValueError('topic')
                _post(
                    f'{parts.scheme}://{parts.netloc}',
                    dict(topic=topic, title=title, message=body, tags=['bar_chart']),
                    timeout,
                )
            elif channel == 'webhook':
                notification_url(notify['webhook_url'])
                text = f'**{title}**\n{body}'
                _post(notify['webhook_url'], dict(content=text, text=text), timeout)
            else:
                token = notify['telegram_token']
                chat = notify['telegram_chat']
                if not isinstance(token, str) or not _TELEGRAM_SEND_TOKEN_RE.fullmatch(token):
                    raise http.client.InvalidURL('telegram_token')
                if not (
                    (isinstance(chat, int) and not isinstance(chat, bool))
                    or (
                        isinstance(chat, str)
                        and 0 < len(chat) <= 100
                        and not any(ord(ch) < 32 or ord(ch) == 127 for ch in chat)
                    )
                ):
                    raise ValueError('telegram_chat')
                _post(
                    f'https://api.telegram.org/bot{token}/sendMessage',
                    dict(chat_id=chat, text=f'{title}\n{body}'),
                    timeout,
                )
        except urllib.error.HTTPError as exc:
            errors[channel] = f'HTTP {exc.code}'
            exc.close()
        # http.client errors (a malformed URL, a broken status line) carry the request line,
        # which holds the Telegram token: only the type is kept.
        except (OSError, ValueError, http.client.HTTPException) as exc:
            errors[channel] = type(exc).__name__
    return errors


def quiet_now(notify: Any, now: Any) -> Any:
    quiet = (notify or {}).get('quiet')
    if not quiet or len(quiet) != 2:
        return False
    start, end = quiet
    hour = datetime.fromtimestamp(now, KST).hour
    return start <= hour < end if start < end else hour >= start or hour < end


SERVICE = {
    'codex': 'Codex',
    'claude-code': 'Claude',
    'antigravity': 'Antigravity',
    'opencode-go': 'OpenCode Go',
    'devin': 'Devin',
}
WINDOWS = {
    'five_hour': '5시간',
    'seven_day': '주간',
    'seven_day_opus': 'Opus 주간',
    'seven_day_sonnet': 'Sonnet 주간',
    'seven_day_oauth_apps': '앱 주간',
    'seven_day_cowork': 'Cowork 주간',
    'seven_day_omelette': '추가 주간 한도',
    'seven_day_overage_included': '추가 포함량 주간',
    'rolling': '5시간',
    'daily': '일간',
    'weekly': '주간',
    'monthly': '월간',
}
# '<family>[-<pool>]-<window>[-n]', e.g. 'gemini-5h', '3p-weekly-2', 'gemini-argon-wtu-weekly'.
AGY_BUCKET = re.compile(r'(gemini|3p)(?:-([a-z0-9-]+?))?-(5h|weekly)(?:-(\d+))?')


def _window(row: Any) -> Any:
    return WINDOWS.get(row['bucket']) or row.get('display_name') or row['bucket']


def _label(row: Any) -> Any:
    """The same names the dashboard shows (bucketName/quotaLabel in format.ts)."""
    from .antigravity_accounts import is_antigravity
    from .db.schema import route_family

    bucket = row['bucket']
    service = SERVICE.get(route_family(row['route']), row['route'])
    # Several Claude/Antigravity accounts: 'Claude(Max 5x) 5시간', 'Antigravity(보조) 5시간 Gemini'.
    if row.get('account_label'):
        service += f"({row['account_label']})"
    agy = AGY_BUCKET.fullmatch(bucket) if is_antigravity(row['route']) else None
    if agy:
        return (
            f"{service} {'5시간' if agy[3] == '5h' else '주간'} {'3rd party' if agy[1] == '3p' else 'Gemini'}"
            + ''.join(f' {part}' for part in (agy[2], agy[4]) if part)
        )
    name = _window(row)
    return name if name.startswith(service) else f'{service} {name}'


def model_quota(row: Any) -> Any:
    """A model's own window inside its service's shared one (modelQuota in format.ts)."""
    from .claude_accounts import FAMILY, family

    return (
        (row.get('scope') or {}).get('role') in ('model', 'unknown')
        or (row['route'] == 'codex' and ' · ' in row['bucket'] and row['bucket'].split(' · ')[0] != 'codex')
        or (family(row['route']) == FAMILY and row['bucket'].startswith('seven_day_'))
    )


def same_window(a: Any, b: Any, bucket: Any) -> Any:
    """Two reported resets of one window. Readings move it by seconds and two sources can
    differ by hours, while the next window resets at least a whole window later."""
    from .insights import window_seconds

    return a is not None and b is not None and abs(a - b) <= (window_seconds(bucket) or 0) / 2


def other_accounts(rows: Any, row: Any) -> list[Any]:
    """When one Claude or Antigravity account's window is exhausted, the other accounts'
    current value in the same window, as on the dashboard. No recommendation."""
    from .claude_accounts import UNKNOWN
    from .db.schema import is_account_route, route_family

    if not is_account_route(row['route']):
        return []
    fam = route_family(row['route'])
    return [
        f"{_label(r)} {'사용 불가' if r.get('blocked_by') else format(r['remaining'], '.1f') + '%'}"
        for r in rows
        if r['route'] not in (row['route'], UNKNOWN)
        and route_family(r['route']) == fam
        and r['bucket'] == row['bucket']
        and r.get('status') == 'fresh'
        and r.get('remaining') is not None
        and not (r.get('scope') or {}).get('identity_unverified')
    ]


def _until(seconds: Any) -> Any:
    return f'{round(seconds / 60)}분' if seconds < 3600 else f'{round(seconds / 3600)}시간'


def quota_messages(rows: Any, previous: Any, low_percent: Any, unused: Any = None, now: Any = None) -> tuple[Any, Any]:
    """(messages, new state) from quota rows; the first sight of a bucket only records it.

    unused: (percent, hours). A shared window longer than a day with at least `percent` left
    and its reset (as the provider reports it) due within `hours` is told once per window,
    naming the model windows that reset with it. A model window is capped by its shared one
    and never told on its own. An idle window whose reset keeps moving away never gets that
    close to it. The notice carries its reset, after which a held one is dropped."""
    from .insights import window_seconds

    state = {}
    messages: list[tuple[Any, ...]] = []
    now = now or time.time()
    for row in rows:
        if (
            row.get('status') != 'fresh'
            or row.get('remaining') is None
            or row.get('blocked_by')
            or (row.get('scope') or {}).get('identity_unverified')
        ):
            continue
        key = f"{row['route']}:{row['bucket']}" + (f":{row['account_epoch']}" if row.get('account_epoch') else '')
        remaining = row['remaining']
        now_state = dict(zero=remaining <= 0, low=remaining <= low_percent, resets=row.get('resets'))
        state[key] = now_state
        before = previous.get(key)
        if before is None:
            continue
        label = _label(row)
        resets = row.get('resets')
        told = before.get('unused')
        if told is not None:
            now_state['unused'] = told
        if (
            unused
            and resets
            and not model_quota(row)
            and not same_window(told, resets, row['bucket'])
            and (window_seconds(row['bucket']) or 0) > 86400
            and remaining >= unused[0]
            and 0 < resets - now <= unused[1] * 3600
        ):
            now_state['unused'] = resets
            # Model windows as long as this one that reset with it (not a 5-hour one near it).
            models = [
                f"{_window(r)} {r['remaining']:.0f}%"
                for r in rows
                if r['route'] == row['route']
                and model_quota(r)
                and window_seconds(r['bucket']) == window_seconds(row['bucket'])
                and r.get('status') == 'fresh'
                and r.get('remaining') is not None
                and not (r.get('scope') or {}).get('identity_unverified')
                and same_window(r.get('resets'), resets, r['bucket'])
            ]
            messages.append(
                (
                    'unused',
                    f'{label} {remaining:.0f}% 남음 · {_until(resets - now)} 후 초기화',
                    f"초기화 {_when(resets)}"
                    + (f" · 모델별 추가 한도 {', '.join(models)}" if models else '')
                    + f" · 남은 한도 알림 기준 {unused[0]:g}% 이상 · {unused[1]:g}시간 이내",
                    resets,
                )
            )
        if now_state['zero'] and not before['zero']:
            others = other_accounts(rows, row)
            messages.append(
                (
                    'exhausted',
                    f'{label} 소진',
                    f"잔여 0% · 초기화 {_when(row.get('resets'))}"
                    + (' · 다른 계정 ' + ', '.join(others) if others else ''),
                )
            )
        elif now_state['low'] and not before['low']:
            messages.append(
                (
                    'low',
                    f'{label} 잔여 {remaining:.1f}%',
                    f"잔여 적음 기준 {low_percent}% 이하 · 초기화 {_when(row.get('resets'))}",
                )
            )
        # The same reset can differ by a second between readings; only a new one is a recovery.
        elif (
            before['low'] and not now_state['low'] and abs((before.get('resets') or 0) - (now_state['resets'] or 0)) > 2
        ):
            messages.append(('recovered', f'{label} 회복', f'초기화 후 잔여 {remaining:.1f}%'))
    # Buckets that are not current right now keep their last state.
    return messages, {**previous, **state}


def brief_line(limits: Any) -> Any:
    """One terminal line of current quota values, e.g. for a status line or a prompt.

    Only current (fresh) observations of the shared windows are listed; a window whose
    longer window is exhausted reads 사용 불가. Nothing current says so instead of 0%."""
    parts = []
    for row in limits.get('limits') or []:
        if row.get('status') != 'fresh' or row.get('remaining') is None:
            continue
        if row['route'] == 'codex' and ' · ' in row['bucket'] and not row['bucket'].startswith('codex ·'):
            continue
        value = '사용 불가' if row.get('blocked_by') else f"{row['remaining']:.0f}%"
        parts.append(f'{_label(row)} {value}')
    return ' · '.join(parts) if parts else '한도 최신값 없음'


SNAPSHOT_SCHEMA = 'llm-usage.limits.v1'


def limits_snapshot(limits: Any, now: Any = None) -> dict[str, Any]:
    """The small, versioned contract for other tools (status bars, tray widgets).

    Built from store.limits(); only the fields documented in docs/usage.md. Routes of further
    accounts ('claude-code:<hash>') are reduced to their service and the display label, so no
    account key prefix leaves the process. Stale rows keep their status and their last value;
    a value that was not received stays null."""
    from .insights import window_seconds

    when = limits.get('now') if now is None else now
    windows = []
    for row in limits.get('limits') or []:
        if row.get('retired') or row.get('previous_account'):
            continue
        baseline = row.get('baseline')
        windows.append(
            dict(
                service=row['route'].split(':', 1)[0],
                account=row.get('account_label') or None,
                bucket=row['bucket'],
                label=_label(row),
                window_seconds=window_seconds(row['bucket']),
                remaining=row.get('remaining'),
                resets=row.get('resets'),
                checked=row.get('checked'),
                status=row.get('status'),
                blocked=bool(row.get('blocked_by')),
                model=bool(model_quota(row)),
                baseline=baseline if isinstance(baseline, dict) else None,
            )
        )
    return dict(
        schema=SNAPSHOT_SCHEMA,
        generated=when if isinstance(when, (int, float)) else time.time(),
        windows=windows,
    )


def snapshot_exit_code(snapshot: Any, low_percent: Any) -> int:
    """0 every fresh window is above low_percent, 1 a fresh unblocked window is at or below it,
    2 a fresh window is exhausted, 3 no fresh window with a received value. A model's own
    window counts like any other, as it does for the low and exhausted notices."""
    fresh = [
        w
        for w in snapshot['windows']
        if w['status'] == 'fresh' and isinstance(w['remaining'], (int, float)) and not isinstance(w['remaining'], bool)
    ]
    if not fresh:
        return 3
    if any(w['remaining'] <= 0 for w in fresh):
        return 2
    if any(not w['blocked'] and w['remaining'] <= low_percent for w in fresh):
        return 1
    return 0


def _when(ts: Any) -> Any:
    return datetime.fromtimestamp(ts, KST).strftime('%m-%d %H:%M KST') if ts else '미제공'


def budget_level(usage: Any, budget: Any) -> tuple[Any, Any]:
    """(level 0/80/100, ratio) of month-to-date usage against a token and/or USD budget."""
    ratios = []
    if budget.get('tokens'):
        ratios.append(usage.get('tokens', 0) / budget['tokens'])
    if budget.get('usd') and usage.get('cost') is not None:
        ratios.append(usage['cost'] / budget['usd'])
    ratio = max(ratios, default=0)
    return (100 if ratio >= 1 else 80 if ratio >= 0.8 else 0), ratio


def budget_messages(month: Any, budgets: Any, previous: Any) -> tuple[Any, Any]:
    """Crossing 80% or 100% of a project's monthly budget, once per level per month."""
    state = previous if previous.get('month') == month['month'] else dict(month=month['month'], levels={})
    messages: list[tuple[Any, ...]] = []
    for project, budget in (budgets or {}).items():
        level, ratio = budget_level(month['projects'].get(project, {}), budget)
        if level > state['levels'].get(project, 0):
            messages.append(
                (
                    'budget',
                    f'{project} 월 예산 {"초과" if level == 100 else "80% 도달"}',
                    f"{month['month']} 사용 {ratio * 100:.0f}%",
                )
            )
        state['levels'][project] = max(level, state['levels'].get(project, 0))
    return messages, state


def evaluate(
    store: Any,
    notify: Any,
    now: Any = None,
    limits: Any = None,
    spike: Any = None,
    sources: Any = None,
    month: Any = None,
    budgets: Any = None,
) -> Any:
    """Compare with the last evaluation, send what changed, and remember it."""
    now = now or time.time()
    with store.connect() as c:
        previous = store.state(c, STATE_KEY, {}) or {}
    messages: list[tuple[Any, ...]] = []
    if limits is not None:
        # Only while turned on, so a window already due when it is turned on is still told.
        unused = (
            (limits['unused_percent'], limits['unused_hours'])
            if wanted(notify, 'unused') and limits.get('unused_percent') and limits.get('unused_hours')
            else None
        )
        quota, previous_quota = quota_messages(
            limits['limits'], previous.get('quota', {}), limits.get('low_percent', 15), unused, now
        )
        messages += quota
        previous['quota'] = previous_quota
    if month is not None:
        budget, previous['budget'] = budget_messages(month, budgets, previous.get('budget') or {})
        messages += budget
    if spike and spike.get('hour_start') != previous.get('spike_hour'):
        previous['spike_hour'] = spike['hour_start']
        messages.append(
            (
                'spike',
                '사용량 급증',
                f"{_when(spike['hour_start'])}부터 1시간 {spike['tokens'] / 1e6:.1f}M 토큰 · 평소 상위 5% 기준의 {spike['ratio']:.1f}배",
            )
        )
    if sources is not None:
        from .antigravity_accounts import source_label as agy_source_label
        from .claude_accounts import source_label

        failing = previous.get('failing', {})
        # Per-account sources read with the account's name, as on the dashboard.
        labels = {r['route']: r['account_label'] for r in (limits or {}).get('limits') or [] if r.get('account_label')}
        for source in sources:
            name = source['name']
            if name == SOURCE:
                continue  # its own failures are already the source status
            if source.get('status') != 'error':
                failing.pop(name, None)
                continue
            since = failing.setdefault(name, dict(since=now, sent=False))
            if not since['sent'] and now - since['since'] >= SOURCE_ERROR_MINUTES * 60:
                since['sent'] = True
                display = (
                    agy_source_label(name, labels) if name.startswith('antigravity') else source_label(name, labels)
                )
                messages.append(
                    (
                        'source',
                        f'{display} 수집 실패 지속',
                        f"{SOURCE_ERROR_MINUTES}분 넘게 실패 · {source.get('detail') or ''}".strip(' ·'),
                    )
                )
        previous['failing'] = failing
    with store.connect() as c:
        store.save_state(c, STATE_KEY, previous)
    return deliver(store, notify, messages, now)


OUTBOX_KEY = 'notify:outbox'
LOG_KEY = 'notify:log'
LOG_KEEP = 50
# Held or failed messages are retried until they expire; a weekly report stays useful longer,
# a daily summary not past the next day's one.
OUTBOX_TTL = {'report': 7 * 86400, 'daily': 20 * 3600}
DEFAULT_TTL = 24 * 3600
MAX_ATTEMPTS = 6
# More held messages than this are sent as one digest when quiet hours end.
DIGEST_OVER = 3


def _log(c: Any, store: Any, entries: Any) -> None:
    log = (store.state(c, LOG_KEY, []) or []) + entries
    store.save_state(c, LOG_KEY, log[-LOG_KEEP:])


def recent_log(store: Any) -> Any:
    """Newest first: what was sent, held for quiet hours, retried or dropped."""
    with store.connect() as c:
        return list(reversed(store.state(c, LOG_KEY, []) or []))


def _dispatch_queue(notify: Any, queue: Any, now: Any) -> tuple[Any, Any, Any, Any]:
    failures, sent, retry, log = {}, [], [], []
    channels = configured(notify)
    for message in queue:
        late = 'parts' not in message and message['ts'] < now
        errors = send(notify, message['title'], message['body'] + (f" · {_when(message['ts'])} 발생" if late else ''))
        failures.update(errors)
        parts = message.get('parts') or [message]
        if errors and len(errors) == len(channels):
            retry.extend({**part, 'attempts': part['attempts'] + 1} for part in parts)
            log.append(
                dict(
                    ts=now,
                    kind=message['kind'],
                    title=message['title'],
                    status='failed',
                    error=' · '.join(f'{k} {v}' for k, v in sorted(errors.items())),
                )
            )
        else:
            sent += [(m['kind'], m['title'], m['body']) for m in parts]
            log.append(
                dict(
                    ts=now,
                    kind=message['kind'],
                    title=message['title'],
                    status='resent' if message['attempts'] or message['ts'] < now else 'sent',
                    channels=[ch for ch in channels if ch not in errors],
                )
            )
    return failures, sent, retry, log


def deliver(store: Any, notify: Any, messages: Any, now: Any) -> Any:
    """Send what the settings enable; hold it during quiet hours or after a failed send."""
    sending = [
        dict(kind=k, title=t, body=b, ts=now, attempts=0, **({'until': rest[0]} if rest else {}))
        for k, t, b, *rest in messages
        if wanted(notify, k)
    ]
    if not configured(notify):
        return []
    with store.connect() as c:
        outbox = [m for m in (store.state(c, OUTBOX_KEY, []) or []) if wanted(notify, m['kind'])]
        fresh = [
            m
            for m in outbox
            if now - m['ts'] <= OUTBOX_TTL.get(m['kind'], DEFAULT_TTL)
            and m['attempts'] < MAX_ATTEMPTS
            and now < m.get('until', now + 1)
        ]
        expired = [m for m in outbox if m not in fresh]
        log = [dict(ts=now, kind=m['kind'], title=m['title'], status='expired') for m in expired]
        if quiet_now(notify, now):
            log += [dict(ts=now, kind=m['kind'], title=m['title'], status='held') for m in sending]
            store.save_state(c, OUTBOX_KEY, fresh + sending)
            _log(c, store, log)
            return []
        pending = fresh + sending
        store.save_state(c, OUTBOX_KEY, pending)
        _log(c, store, log)
    queue = fresh + sending
    if not queue:
        return []
    held = [m for m in fresh if m['attempts'] == 0 and m['kind'] not in ('report', 'daily')]
    if len(held) > DIGEST_OVER:
        digest = dict(
            kind='digest',
            title=f'방해 금지 동안 알림 {len(held)}건',
            body='\n'.join(f"{_when(m['ts'])} {m['title']}" for m in held),
            ts=now,
            attempts=0,
            parts=held,
        )
        queue = [digest] + [m for m in queue if m not in held]
    failures, sent, retry, log = _dispatch_queue(notify, queue, now)
    with store.connect() as c:
        queued = [m for m in (store.state(c, OUTBOX_KEY, []) or []) if m not in pending]
        store.save_state(c, OUTBOX_KEY, queued + retry)
        _log(c, store, log)
        store.source(
            c,
            SOURCE,
            'error' if failures else 'ok',
            ' · '.join(f'{k} {v}' for k, v in sorted(failures.items()))
            if failures
            else f'{len(sent)}건 전송' + (f' · 재시도 대기 {len(retry)}건' if retry else ''),
            now,
        )
    return sent


def record_failure(store: Any, exc: Any, what: str = '알림 판단') -> None:
    """An exception in evaluation is shown, not swallowed; collection continues. `what`
    names the step that failed (the weekly report and the monthly settlement run beside it)."""
    with store.connect() as c:
        store.source(c, SOURCE, 'error', f'{what} 실패 ({type(exc).__name__})')


def collector_started(store: Any, notify: Any, now: Any = None) -> Any:
    """Called once at collector start, before the first heartbeat is written."""
    now = now or time.time()
    with store.connect() as c:
        last = (store.state(c, 'collector', {}) or {}).get('checked')
    if last and now - last >= COLLECTOR_GAP_MINUTES * 60:
        minutes = round((now - last) / 60)
        return deliver(
            store,
            notify,
            [
                (
                    'collector',
                    '수집기 재시작',
                    f'약 {minutes}분 동안 수집이 멈춘 뒤 다시 시작했습니다. 그 사이 한도 관측은 비어 있습니다.',
                )
            ],
            now,
        )
    return []
