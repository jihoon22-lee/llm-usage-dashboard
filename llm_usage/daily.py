"""Daily summary notification: the previous KST day's recorded usage, once a day.

Opt-in (notification kind 'daily', off by default). The collector calls ensure_daily on
its regular evaluation; the first one at or after 09:00 KST summarizes the previous KST
calendar day (00:00-24:00) and keeps that day as state 'daily:last', so a restart or a
later evaluation does not send it again, and days missed while the collector was
stopped are not sent as a backlog: only the most recent day is.

The text holds recorded facts only (no forecast, advice or judgement). No usage is not
reported as zero use while collection is known to be incomplete, and an unknown cost is
not $0.
"""

from typing import Any

from datetime import datetime, timedelta
import re

from .store import KST

STATE_KEY = 'daily:last'
SEND_HOUR = 9
TOP = 3
_ACCOUNT_SUFFIX = re.compile(r'(.+):[0-9a-f]{12}')


def target_day(now: Any) -> Any:
    """KST midnight starting the day to summarize at `now`; None before 09:00 KST."""
    local = datetime.fromtimestamp(now, KST)
    if local.hour < SEND_HOUR:
        return None
    return local.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=1)


def _tokens(value: Any) -> str:
    if value >= 1e6:
        return f'{value / 1e6:,.1f}M'
    if value >= 1e3:
        return f'{value / 1e3:,.1f}K'
    return f'{value:,.0f}'


def _top(totals: Any) -> Any:
    return ' · '.join(f'{name} {_tokens(v)}' for name, v in sorted(totals.items(), key=lambda x: -x[1])[:TOP] if v)


def _source_name(name: Any, names: Any) -> Any:
    """The dashboard's source name; an unnamed account's opaque key suffix is left out."""
    from .antigravity_accounts import source_label as agy_source_label
    from .claude_accounts import source_label

    label = agy_source_label(name, names) if name.startswith('antigravity') else source_label(name, names)
    if label == name:
        m = _ACCOUNT_SUFFIX.fullmatch(name)
        label = m[1] if m else name
    return label


def build(
    store: Any, day_start: Any, now: Any, pricing: Any = None, project_aliases: Any = None, names: Any = None
) -> tuple[Any, Any]:
    """(title, body) of the summary of the KST day starting at `day_start`."""
    from .db.schema import route_family
    from .insights import token_total
    from .notify import SERVICE, SOURCE, _label, _when
    from .reconciliation import RESIDUAL, held
    from .reports import exhaustions, quota_covered

    day = day_start.strftime('%Y-%m-%d')
    start, end = day_start.timestamp(), (day_start + timedelta(days=1)).timestamp()
    span = dict(
        period='custom',
        start=day,
        end=day,
        granularity='day',
        group='model',
        pricing=pricing,
        now=now,
        origins=False,
        project_aliases=project_aliases,
    )
    # Both reads take the same supplements. A Codex account day (09:00-09:00 KST) crosses
    # the calendar day, so it is not in a day's figures, as on the dashboard for one day.
    with held():
        usage = store.usage(sections='core', **span)
        insight = store.usage(sections='insights', **span)
    tokens = token_total(usage['totals'])
    requests = usage['totals'].get('requests', 0)
    services, models = {}, {}
    for row in usage['rows']:
        service = SERVICE.get(route_family(row['route']), route_family(row['route']))
        services[service] = services.get(service, 0) + token_total(row)
        # The Codex account residual is not a model or a project (as in the weekly report).
        if row['model'] != RESIDUAL:
            models[row['model']] = models.get(row['model'], 0) + token_total(row)
    projects = {}
    for p in insight.get('projects') or []:
        if p['project'] != RESIDUAL:
            projects[p['project']] = projects.get(p['project'], 0) + token_total(p)
    with store.connect() as c:
        exhausted = exhaustions(c, start, end) if quota_covered(store, c, start) else None
        failing = [
            r[0] for r in c.execute("SELECT name FROM sources WHERE status='error' ORDER BY name") if r[0] != SOURCE
        ]
        last_local = store.state(c, 'last_local')
    failing = list(dict.fromkeys(_source_name(name, names or {}) for name in failing))
    # Local records are read on each pass: one not finished after the day's end may miss some.
    local_behind = last_local is None or last_local < end
    lines = []
    if tokens or requests:
        lines.append(f'{_tokens(tokens)} 토큰 · {requests:,}회')
        cost = usage.get('cost') or {}
        if cost.get('period') is None:
            lines.append('공개 단가 환산 미산정 (단가 없는 모델)')
        else:
            coverage = cost.get('coverage')
            lines.append(
                f"공개 단가 환산 ${cost['period']:,.2f}"
                + (f' · 단가 반영률 {coverage:.1f}% (나머지 미산정)' if coverage is not None and coverage < 100 else '')
            )
        for name, values in (('서비스', services), ('모델', models), ('프로젝트', projects)):
            if _top(values):
                lines.append(f'{name} {_top(values)}')
    else:
        first = usage.get('first_record')
        if first is None:
            lines.append('아직 수집된 사용 기록이 없습니다')
        elif first >= end:
            lines.append('기록 시작 전의 날입니다')
        elif failing or local_behind:
            lines.append('기록된 사용 없음 · 수집이 온전하지 않아 사용이 없었는지 확인되지 않습니다')
        else:
            lines.append('기록된 사용 없음')
    # Only observed exhaustions are listed; a day without quota history is not '0회'.
    if exhausted:
        lines.append(
            f"한도 소진 {sum(e['count'] for e in exhausted)}회 · "
            + ', '.join(f"{_label(e)} {e['count']}회" for e in exhausted)
        )
    if failing:
        lines.append('현재 수집 실패 ' + ', '.join(failing))
    if local_behind:
        lines.append(
            '로컬 기록 수집 기록 없음'
            if last_local is None
            else f'로컬 기록 마지막 수집 {_when(last_local)} (이 날 이후 미수집)'
        )
    return f'일일 요약 {day}', '\n'.join(lines)


def ensure_daily(
    store: Any, notify: Any, now: Any, pricing: Any = None, project_aliases: Any = None, names: Any = None
) -> Any:
    """Queue the summary of the previous KST day on the first call at or after 09:00 KST.

    Returns (title, body) when it was queued, else None. The day is marked done before
    it is handed to deliver(), so a stop in between loses that day's message rather than
    sending it twice. While the kind is off or no channel is set the day is marked done
    without building it: turning it on later that day starts with the next morning's
    summary, not a late one. A build that raises leaves the day open for the next call."""
    from .notify import configured, deliver, wanted

    day_start = target_day(now)
    if day_start is None:
        return None
    day = day_start.strftime('%Y-%m-%d')
    with store.connect() as c:
        if (store.state(c, STATE_KEY) or '') >= day:
            return None
    message = None
    if wanted(notify, 'daily') and configured(notify):
        message = build(store, day_start, now, pricing, project_aliases, names)
    with store.connect() as c:
        store.save_state(c, STATE_KEY, day)
    if message:
        deliver(store, notify, [('daily', *message)], now)
    return message
