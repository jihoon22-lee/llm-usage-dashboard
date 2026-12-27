"""Availability of usage records, independent of quota polls and full-history checks."""

from typing import Any


def mark_inputs(store: Any, c: Any, rows: list[dict[str, Any]]) -> None:
    selected = store.state(c, 'record_inputs', {})
    for row in rows:
        name = row['name']
        if name in selected:
            row['record_route'] = selected[name]
        elif name in ('antigravity-records', 'devin-records') and (
            row.get('last_success') or row['status'] != 'unavailable'
        ):
            row['record_route'] = name.removesuffix('-records')
        elif name.startswith('claude-cloud') and (row.get('last_success') or row['status'] != 'unavailable'):
            row['record_route'] = 'claude-code'
        elif name == 'codex-account-usage' and row.get('last_success'):
            row['record_route'] = 'codex'
        if row['status'] == 'error':
            retry = store.state(c, 'source_retry:' + name, {})
            if retry.get('checked') == row['checked']:
                row['retry_at'] = retry.get('retry_at')
                row['failure_kind'] = retry.get('kind')


def status(rows: list[dict[str, Any]], checked: float | None, scope: str | None = None) -> dict[str, Any]:
    """Never infer a healthy zero from a heartbeat, a quota response or a missing source."""
    route = scope.partition(':')[2].partition(':')[0] if scope and scope.startswith(('route:', 'account:')) else ''
    inputs = [
        s
        for s in rows
        if s.get('record_route') and s['status'] != 'ended' and (not route or s['record_route'] == route)
    ]
    collector = next((r for r in rows if r['name'] == '수집기'), {})
    verification = next((r for r in rows if r['name'] == '원본 대조'), {})
    states = {s['status'] for s in inputs}
    latest = max((r['last_success'] for r in inputs if r.get('last_success')), default=None)
    if collector.get('detail') == 'collecting' and collector.get('status') == 'ok':
        result = 'collecting'
    elif 'partial' in states or ('ok' in states and len(states) > 1):
        result = 'partial'
    elif 'error' in states:
        result = 'error'
    elif 'stale' in states or collector.get('status') == 'stale':
        result = 'stale'
    elif 'unavailable' in states:
        result = 'unavailable'
    elif states == {'ok'}:
        result = 'ok'
    else:
        result = 'unavailable' if checked else 'new'
    return dict(
        status=result,
        last_success=latest,
        checked=checked,
        verified_at=verification.get('checked'),
        verification=verification.get('status', 'unavailable'),
    )
