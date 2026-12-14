"""The providers' public service status pages (Statuspage summary JSON).

Read without credentials, cookies or account data, at most once per five minutes per
page, from the collector's cycle. Results live in one `state` key, never in `sources`:
a status page that cannot be read is not a failure of the dashboard's own collection,
so it raises no action-needed state, doctor finding or notification. A value that was
not received is stored as missing, never as operational."""

from typing import Any

from concurrent.futures import ThreadPoolExecutor
import json
import socket
import time
import urllib.error
import urllib.parse
import urllib.request

from .providers.http import MAX_RETRY_AFTER, NoRedirect, retry_delay
from .util import log_exception

STATE_KEY = 'provider_status'
INTERVAL = 300
STALE_AFTER = 900
TIMEOUT = 10
MAX_BYTES = 1 << 20
BACKOFF = (300, 600, 1200, 1800)

# route -> (provider, status page summary). Only these two; other services are not checked.
PAGES = {
    'claude-code': ('anthropic', 'https://status.claude.com/api/v2/summary.json'),
    'codex': ('openai', 'https://status.openai.com/api/v2/summary.json'),
}
SCHEME = 'https'
ALLOWED_HOSTS = frozenset(urllib.parse.urlsplit(url).hostname for _, url in PAGES.values())
CLAUDE_COMPONENTS = ('Claude Code', 'Claude API (api.anthropic.com)', 'claude.ai')
OPENAI_COMPONENTS = ('Responses', 'Login')

INDICATORS = frozenset({'none', 'minor', 'major', 'critical', 'maintenance'})
# Worst last; under_maintenance is a notice, not a fault, and ranks below a fault.
SEVERITY = {
    'operational': 0,
    'under_maintenance': 1,
    'degraded_performance': 2,
    'partial_outage': 3,
    'major_outage': 4,
}
OTHER_LIMIT = 10
INCIDENT_LIMIT = 5
TEXT_LIMIT = 200


class StatusFetchError(Exception):
    """Carries only an error type ("HTTP 503", "timeout"), never a response body."""

    def __init__(self, kind: Any, retry_after: Any = 0) -> None:
        super().__init__(kind)
        self.kind = kind
        self.retry_after = retry_delay(retry_after, time.time()) if retry_after else 0


def _user_agent() -> Any:
    try:
        from importlib.metadata import version

        return 'llm-usage/' + version('llm-usage-dashboard')
    except Exception:
        return 'llm-usage'


def fetch(url: Any, opener: Any = None, timeout: Any = TIMEOUT) -> Any:
    """One plain GET of a fixed HTTPS status page: no cookies, no auth, no redirects,
    at most MAX_BYTES, a JSON object or a StatusFetchError."""
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != SCHEME or parts.hostname not in ALLOWED_HOSTS:
        raise StatusFetchError('invalid destination')
    request = urllib.request.Request(  # noqa: S310 — scheme and host allowlisted above
        url, headers={'Accept': 'application/json', 'User-Agent': _user_agent()}
    )
    opener = opener or urllib.request.build_opener(NoRedirect)
    deadline = time.monotonic() + timeout
    try:
        with opener.open(request, timeout=timeout) as response:
            length = response.headers.get('Content-Length')
            if length and length.isdigit() and int(length) > MAX_BYTES:
                raise StatusFetchError('too large')
            chunks, size = [], 0
            while True:
                if time.monotonic() > deadline:
                    raise StatusFetchError('timeout')
                chunk = response.read(min(65536, MAX_BYTES + 1 - size))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
                if size > MAX_BYTES:
                    raise StatusFetchError('too large')
    except StatusFetchError:
        raise
    except urllib.error.HTTPError as exc:
        code = exc.code
        retry_after = exc.headers.get('Retry-After') if exc.headers else None
        exc.close()
        kind = f'HTTP {code} (redirect refused)' if 300 <= code < 400 else f'HTTP {code}'
        raise StatusFetchError(kind, retry_after) from None
    except TimeoutError:
        raise StatusFetchError('timeout') from None
    except urllib.error.URLError as exc:
        kind = 'timeout' if isinstance(exc.reason, (TimeoutError, socket.timeout)) else 'network error'
        raise StatusFetchError(kind) from None
    except (OSError, ValueError):
        raise StatusFetchError('network error') from None
    try:
        data = json.loads(b''.join(chunks))
    except (ValueError, UnicodeDecodeError):
        raise StatusFetchError('invalid response') from None
    if not isinstance(data, dict):
        raise StatusFetchError('invalid response')
    return data


def _text(value: Any) -> Any:
    return (value.strip()[:TEXT_LIMIT] or None) if isinstance(value, str) else None


def _worse(a: Any, b: Any) -> Any:
    """The worse of two component statuses; an unrecognised one counts as missing."""
    if a not in SEVERITY:
        return b if b in SEVERITY else None
    if b not in SEVERITY:
        return a
    return a if SEVERITY[a] >= SEVERITY[b] else b


def summarize(route: Any, data: Any) -> dict[str, Any]:
    """The parts of a summary that matter here. Every key may be missing."""
    status = data.get('status') if isinstance(data.get('status'), dict) else {}
    indicator = status.get('indicator') if status.get('indicator') in INDICATORS else None
    worst = {}
    raw = data.get('components')
    for item in raw if isinstance(raw, list) else ():
        if not isinstance(item, dict):
            continue
        name = _text(item.get('name'))
        if not name:
            continue
        # Repeated names ("Login" appears twice) keep the worst status.
        worst[name] = _worse(worst.get(name), item.get('status'))
    if route == 'claude-code':
        relevant_names = list(CLAUDE_COMPONENTS)
    else:
        codex = sorted(name for name in worst if 'codex' in name.lower())
        # No Codex component at all is recorded as one missing entry, not as fine.
        relevant_names = (codex or ['Codex']) + list(OPENAI_COMPONENTS)
    relevant = [dict(name=name, status=worst.get(name)) for name in relevant_names]
    chosen = set(relevant_names)
    other = [
        dict(name=name, status=state)
        for name, state in sorted(worst.items(), key=lambda kv: (-SEVERITY.get(kv[1], -1), kv[0]))
        if name not in chosen and state in SEVERITY and state != 'operational'
    ][:OTHER_LIMIT]
    incidents = None
    if 'incidents' in data:
        listed = data['incidents'] if isinstance(data['incidents'], list) else []
        incidents = [
            dict(
                name=_text(item.get('name')),
                status=_text(item.get('status')),
                impact=_text(item.get('impact')),
                updated_at=_text(item.get('updated_at')),
            )
            for item in listed
            if isinstance(item, dict) and item.get('status') not in ('resolved', 'postmortem')
        ][:INCIDENT_LIMIT]
    return dict(
        indicator=indicator,
        description=_text(status.get('description')),
        components=relevant,
        other=other,
        incidents=incidents,
    )


def display_state(entry: Any, now: Any) -> str:
    """normal / degraded / outage / maintenance / unknown. A failed, missing or stale
    (no success within STALE_AFTER) result is unknown, never normal."""
    if not isinstance(entry, dict) or entry.get('error'):
        return 'unknown'
    success = entry.get('last_success')
    if not isinstance(success, (int, float)) or now - success > STALE_AFTER:
        return 'unknown'
    indicator = entry.get('indicator')
    statuses = [c.get('status') for c in entry.get('components') or () if isinstance(c, dict)]
    known = [s for s in statuses if s in SEVERITY]
    if indicator in ('major', 'critical') or any(s in ('partial_outage', 'major_outage') for s in known):
        return 'outage'
    if indicator == 'minor' or 'degraded_performance' in known:
        return 'degraded'
    if indicator == 'maintenance' or 'under_maintenance' in known:
        return 'maintenance'
    if indicator == 'none' or (indicator is None and known):
        return 'normal'
    return 'unknown'


def _read(store: Any) -> Any:
    with store.connect() as c:
        value = store.state(c, STATE_KEY, {})
    return value if isinstance(value, dict) else {}


def _check(route: Any, url: Any, previous: Any, opener: Any) -> Any:
    """One page; never raises. Returns the entry to store."""
    entry = dict(previous) if isinstance(previous, dict) else {}
    entry['provider'] = PAGES[route][0]
    entry['page'] = urllib.parse.urlsplit(url).hostname
    try:
        data = fetch(url, opener)
        checked = time.time()
        entry.update(summarize(route, data))
        entry.update(checked=checked, last_success=checked, error=None, failures=0, next_attempt=checked + INTERVAL)
    except Exception as exc:
        checked = time.time()
        kind = exc.kind if isinstance(exc, StatusFetchError) else 'invalid response'
        if not isinstance(exc, StatusFetchError):
            log_exception(f'provider status {route}', exc)
        failures = int(entry.get('failures') or 0) + 1
        delay = BACKOFF[min(failures, len(BACKOFF)) - 1]
        if isinstance(exc, StatusFetchError) and exc.retry_after:
            delay = max(delay, min(MAX_RETRY_AFTER, exc.retry_after))
        entry.update(checked=checked, error=kind, failures=failures, next_attempt=checked + delay)
    return entry


def poll(store: Any, settings: Any, opener: Any = None) -> None:
    """Called from the collector's cycle. Never raises. `provider_status: false` turns the
    fetch off and removes the stored value."""
    try:
        if (settings or {}).get('provider_status') is False:
            with store.connect() as c:
                c.execute('DELETE FROM state WHERE key=?', (STATE_KEY,))
            return
        current = _read(store)
        now = time.time()
        due = [
            (route, url)
            for route, (_, url) in PAGES.items()
            if now >= (current.get(route) or {}).get('next_attempt', 0)
        ]
        if not due:
            return
        # Both pages at once, so a slow one costs one timeout, not two.
        with ThreadPoolExecutor(max_workers=len(due)) as pool:
            results = {route: pool.submit(_check, route, url, current.get(route), opener) for route, url in due}
            updates = {route: future.result() for route, future in results.items()}
        with store.connect() as c:
            c.execute('BEGIN IMMEDIATE')
            latest = store.state(c, STATE_KEY, {})
            latest = latest if isinstance(latest, dict) else {}
            store.save_state(c, STATE_KEY, {**latest, **updates})
    except Exception as exc:  # never stops the collector
        log_exception('provider status', exc)


def payload(store: Any, config: Any, now: Any = None) -> dict[str, Any]:
    """The read-only `/api/collection` field. Reads the stored value only; never fetches."""
    now = time.time() if now is None else now
    if (config or {}).get('provider_status') is False:
        return dict(enabled=False, now=now, stale_after=STALE_AFTER, providers=[])
    stored = _read(store)
    providers = []
    for route, (provider, url) in PAGES.items():
        entry = stored.get(route) if isinstance(stored.get(route), dict) else {}
        providers.append(
            dict(
                route=route,
                provider=provider,
                page=urllib.parse.urlsplit(url).hostname,
                state=display_state(entry, now),
                checked=entry.get('checked'),
                last_success=entry.get('last_success'),
                error=entry.get('error'),
                indicator=entry.get('indicator'),
                description=entry.get('description'),
                components=entry.get('components') or [],
                other=entry.get('other') or [],
                incidents=entry.get('incidents'),
            )
        )
    return dict(enabled=True, now=now, stale_after=STALE_AFTER, providers=providers)
