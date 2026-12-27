"""Derived observations, never account-wide coverage or inferred quota resets."""

from typing import Any

from collections import Counter
from datetime import datetime
from itertools import pairwise

from .api_types import UsageEvidence, UnpricedRecords
from .store import KST


TOTAL_SQL = 'uncached_input+cached_input+output+cache_creation'


def token_total(values: Any) -> Any:
    if 'total_tokens' in values:
        return values['total_tokens']
    return sum(values.get(k, 0) for k in ('uncached_input', 'cached_input', 'output', 'cache_creation'))


def _cache_denominator(values: Any) -> int:
    return sum(values.get(key, 0) for key in ('uncached_input', 'cached_input', 'cache_creation'))


def cache_rate(values: Any) -> Any:
    denominator = _cache_denominator(values)
    return 100 * values.get('cached_input', 0) / denominator if denominator else None


def usage_evidence(totals: Any, rows: Any, pricing: Any) -> UsageEvidence:
    """Explain the raw ledger before supplemental counters change totals or token splits."""
    from .pricing import NO_PUBLIC_PRICE, hidden

    gaps = UnpricedRecords(hidden=0, unknown_model=0, no_public_price=0, missing_rate=0)
    for row in rows:
        amount = row['unpriced']
        if not amount:
            continue
        model = row['model']
        if hidden(model, pricing):
            gaps['hidden'] += amount
        elif model == 'unknown':
            gaps['unknown_model'] += amount
        elif model in NO_PUBLIC_PRICE:
            gaps['no_public_price'] += amount
        else:
            gaps['missing_rate'] += amount
    return UsageEvidence(
        recorded_tokens=token_total(totals),
        cached_input=totals['cached_input'],
        cache_denominator=_cache_denominator(totals),
        unpriced_records=gaps,
    )


def usage_quality(c: Any, totals: Any, rows: Any) -> dict[str, Any]:
    quality = dict(
        c.execute('''SELECT COUNT(*) AS sessions,
      COALESCE(SUM(resets>0),0) AS reset_sessions,COALESCE(SUM(partial),0) AS partial_sessions,
      COALESCE(SUM(ambiguous>0),0) AS ambiguous_sessions,COALESCE(SUM(zero_baselines>0),0) AS zero_baseline_sessions
      FROM session_quality''').fetchone()
    )
    quality['sessions_observed'] = c.execute('SELECT COUNT(DISTINCT session) FROM codex_points').fetchone()[0]
    quality['import_errors'] = c.execute('SELECT COUNT(*) FROM import_errors').fetchone()[0]
    quality['last_successes'] = [dict(row) for row in c.execute('SELECT * FROM source_health ORDER BY name')]
    quality['unknown_model_tokens'] = sum(token_total(row) for row in rows if row['model'] == 'unknown')
    quality['unknown_model_percent'] = (
        100 * quality['unknown_model_tokens'] / token_total(totals) if token_total(totals) else None
    )
    quality['scope'] = (
        '세션 진단은 전체 Codex 이력, 해석 실패·마지막 성공은 기능 적용 후 확인한 기록, 모델 미확인 비중은 선택 기간 기준입니다.'
    )

    return quality


def usage_insights(totals: Any, rows: Any, buckets: Any) -> dict[str, Any]:
    cache = dict(
        rate=cache_rate(totals),
        rows=[
            dict(provider=row['provider'], route=row['route'], model=row['model'], rate=cache_rate(row)) for row in rows
        ],
        series=[
            dict(time=datetime.fromtimestamp(row['bucket'], KST).isoformat(), label=row['label'], rate=cache_rate(row))
            for row in buckets
        ],
    )

    return dict(cache=cache)


def usage_comparison(
    c: Any,
    a: datetime,
    b: datetime,
    now: datetime,
    period: str,
    first: Any,
    scope_sql: str,
    scope_args: Any,
    table: str,
    aliases: Any = None,
) -> dict[str, Any]:
    from .aliases import resolve_project
    from .db.schema import time_segments

    comparison: dict[str, Any] = dict(status='unavailable', reason='전체 기간에는 이전 비교 기간을 정의하지 않습니다.')
    effective_end = min(b, now)
    if period != 'all' and effective_end > a:
        previous_start = a - (b - a)
        previous_end = previous_start + (effective_end - a)

        def grouped(start: datetime, end: datetime) -> tuple[Counter, Counter, Counter, float | None]:
            models: Counter = Counter()
            projects: Counter = Counter()
            agents: Counter = Counter()
            cached = inputs = 0
            for source, lo, hi in time_segments(start.timestamp(), end.timestamp(), table):
                for r in c.execute(
                    f"""SELECT provider,route,model,project,agent_kind,SUM({TOTAL_SQL}) AS tokens,
                        SUM(cached_input) AS cached,SUM(uncached_input+cached_input+cache_creation) AS inputs
                        FROM {source} WHERE ts>=? AND ts<?"""
                    + scope_sql
                    + ' GROUP BY provider,route,model,project,agent_kind',
                    (lo, hi, *scope_args),
                ):
                    models[r['provider'], r['route'], r['model']] += r['tokens']
                    projects[resolve_project(r['project'], aliases)] += r['tokens']
                    agents[r['agent_kind'] or '미분류'] += r['tokens']
                    cached += r['cached']
                    inputs += r['inputs']
            return models, projects, agents, 100 * cached / inputs if inputs else None

        def changes(current: Counter, previous: Counter) -> list[dict[str, Any]]:
            rows = [
                dict(label=key, current=current[key], previous=previous[key], delta=current[key] - previous[key])
                for key in current.keys() | previous.keys()
            ]
            return sorted(rows, key=lambda row: (-abs(row['delta']), row['label']))[:8]

        current, projects, agents, rate = grouped(a, effective_end)
        previous, prev_projects, prev_agents, prev_rate = grouped(previous_start, previous_end)
        curr = sum(current.values())
        prev = sum(previous.values())
        enough = first is not None and first <= previous_start.timestamp()
        contributions = [
            dict(
                provider=key[0],
                route=key[1],
                model=key[2],
                current=current.get(key, 0),
                previous=previous.get(key, 0),
                delta=current.get(key, 0) - previous.get(key, 0),
            )
            for key in current.keys() | previous.keys()
        ]
        contributions.sort(key=lambda r: (-abs(r['delta']), r['route'], r['model']))
        comparison = dict(
            status='observed' if enough else 'insufficient_history',
            reason='확보한 로컬 기록끼리 비교합니다. 누락된 원격 사용은 포함되지 않습니다.'
            if enough
            else '최초 기록이 이전 기간 시작보다 늦어 증감률을 계산하지 않습니다.',
            start=a.isoformat(),
            end_exclusive=effective_end.isoformat(),
            previous_start=previous_start.isoformat(),
            previous_end_exclusive=previous_end.isoformat(),
            current=curr,
            previous=prev,
            delta=curr - prev,
            percent=(curr - prev) / prev * 100 if enough and prev else None,
            contributions=contributions,
            projects=changes(projects, prev_projects),
            agents=changes(agents, prev_agents),
            cache_rate=rate,
            previous_cache_rate=prev_rate,
            elapsed_seconds=(effective_end - a).total_seconds(),
        )
    elif period != 'all':
        comparison['reason'] = '아직 시작하지 않은 기간은 비교하지 않습니다.'
    return comparison


def quota_history(
    c: Any, now: Any, window: int = 86400, selected_sources: Any = None, since_by_route: Any = None
) -> Any:
    # At most one original observation per five-minute/source/reset group.
    # SQLite's single MAX selects the other columns from that original row.
    # The UI draws 24 hours; trends (1h), decreases (12h) and pace fit inside it.
    rows = c.execute(
        '''SELECT route,bucket,MAX(checked) AS checked,remaining,resets,source
      FROM limit_history WHERE checked>=? AND checked<=?
      GROUP BY route,bucket,CAST(checked/300 AS INTEGER),source,resets ORDER BY checked''',
        (now - window, now),
    ).fetchall()
    interruptions = {}
    for row in c.execute('SELECT * FROM quota_interruptions WHERE checked>=?', (now - window,)):
        interruptions.setdefault(row['source'], []).append(row['checked'])
    streams = {}
    for row in rows:
        streams.setdefault((row['route'], row['bucket']), []).append(dict(row))
    result = {}
    for key, observations in streams.items():
        observations = [p for p in observations if p['checked'] >= (since_by_route or {}).get(key[0], 0)]
        if not observations:
            continue
        # Account polling and local notifications are separate observation streams.
        # Prefer recent account polling, without alternating between their samples.
        latest = observations[-1]['checked']
        from .claude_accounts import account_source as canonical

        account_source = canonical(key[0])
        preferred = [p for p in observations if p['source'] == account_source and latest - p['checked'] <= 600]
        source = (selected_sources or {}).get(key) or (
            preferred[-1]['source'] if preferred else observations[-1]['source']
        )
        result[key] = segment([p for p in observations if p['source'] == source], interruptions.get(source, []))
    return result


def segment(observations: Any, interruptions: Any = (), gap: int = 600) -> Any:
    """One source stream's observations (ordered by time) with break_before/break_reason.

    A break starts a new epoch: the first point ('start'), a gap over `gap` seconds (10
    minutes; a weekly report passes a slower source's own, reports.observation_gap), an
    unknown value, a new reset time ('reset'), a point at or after the reset
    ('expired'), a rise in remaining ('increase') or a recorded fetch failure ('error').
    Points of one five-minute slot inside an epoch collapse to the latest one."""
    points = []
    epoch_reset = None
    for point in observations:
        point['break_before'] = True
        point['break_reason'] = 'start'
        if points:
            previous = points[-1]
            # The same original reset can jitter by 1s between responses. Compare
            # with the epoch anchor so small changes cannot accumulate into drift.
            reason = (
                'gap'
                if point['checked'] - previous['checked'] > gap
                else 'unknown'
                if point['resets'] is None
                or epoch_reset is None
                or point['remaining'] is None
                or previous['remaining'] is None
                else 'reset'
                if abs(point['resets'] - epoch_reset) > 2
                else 'expired'
                if point['checked'] >= min(point['resets'], epoch_reset)
                else 'increase'
                if point['remaining'] > previous['remaining']
                else 'error'
                if any(previous['checked'] < checked <= point['checked'] for checked in interruptions)
                else None
            )
            point['break_before'] = reason is not None
            point['break_reason'] = reason
        if point['break_before']:
            epoch_reset = point['resets']
        if points and int(point['checked'] / 300) == int(points[-1]['checked'] / 300) and not point['break_before']:
            point['break_before'] = points[-1]['break_before']
            point['break_reason'] = points[-1]['break_reason']
            points[-1] = point
        else:
            points.append(point)
    return points


WINDOW_SECONDS = {'five_hour': 18000, 'rolling': 18000, 'daily': 86400, 'weekly': 604800, 'monthly': 2592000}


def window_seconds(bucket: Any) -> Any:
    """Length of the provider's quota window, parsed only from the original bucket name."""
    name = (bucket or '').lower()
    if ' · ' in name:
        minutes = name.rsplit(' · ', 1)[-1].removesuffix('분')
        return int(minutes) * 60 if minutes.isdigit() else None
    if name in WINDOW_SECONDS:
        return WINDOW_SECONDS[name]
    if '5h' in name:
        return 18000
    if 'weekly' in name or name.startswith('seven_day'):
        return 604800
    return None


# A reported reset can sit a little past one whole window after a reading (clock skew,
# a window that began between two readings); further than this it is not this window.
EVEN_USE_SLACK = 300


def even_use(row: Any) -> dict[str, Any] | None:
    """Where a window longer than a day stands against even use: the share of the window
    that had passed at the reading and the share of the quota used by then. Arithmetic on
    the provider's own values at the reading (never on the time since), so it is neither a
    forecast nor a rate. The conditions are those of the unused-quota notice: a current
    reading of a service-wide window whose account is known. A window nothing was used
    from has no start to measure from, and a blocked one is not in use."""
    from .notify import model_quota

    span = window_seconds(row.get('bucket'))
    remaining, resets, checked = row.get('remaining'), row.get('resets'), row.get('checked')
    if (
        row.get('status') != 'fresh'
        or not span
        or span <= 86400
        or remaining is None
        or not resets
        or not checked
        or row.get('blocked_by')
        or (row.get('scope') or {}).get('identity_unverified')
        or model_quota(row)
    ):
        return None
    left = resets - checked
    used = 100 - remaining
    if left < 0 or left > span + EVEN_USE_SLACK or used <= 0 or used > 100:
        return None
    return dict(elapsed_percent=round(100 * (1 - min(left, span) / span), 1), used_percent=round(used, 1))


OBSERVATION_FLAGS = ('identity_unverified', 'locked', 'reset_unparsed', 'provider_disabled')


def scope_for(row: Any) -> Any:
    from .claude_accounts import is_claude

    meta = row.get('scope') or {}
    if meta.get('role') in ('common', 'model', 'family', 'unknown'):
        return meta
    route, bucket = row['route'], row['bucket']
    if route == 'codex' and ' · ' in bucket:
        group = bucket.split(' · ')[0]
        return dict(
            role='common' if group == 'codex' else 'model',
            group='common' if group == 'codex' else group,
            label='공통 한도' if group == 'codex' else group,
        )
    if is_claude(route):
        if bucket in ('five_hour', 'seven_day'):
            return dict(role='common', group='common', label='공통 한도')
        if bucket in ('seven_day_opus', 'seven_day_sonnet'):
            name = bucket.removeprefix('seven_day_')
            return dict(role='model', group=name, label=name.title())
        return dict(role='unknown', group=bucket, label=row.get('display_name') or bucket)
    if route == 'antigravity' and bucket.startswith(('gemini-', '3p-')):
        family = bucket.split('-')[0]
        # Numbered split buckets represent distinct pools, not duplicate models.
        suffix = bucket.rsplit('-', 1)[-1]
        group = family + ('-' + suffix if suffix.isdigit() else '')
        return dict(
            role='family',
            group=group,
            label=('Gemini' if family == 'gemini' else '3rd party') + (' ' + suffix if suffix.isdigit() else ''),
        )
    return dict(role='common', group='common', label='공통 한도')


def attach_scopes(rows: Any) -> None:
    """Attach derived window scopes while preserving observation flags."""
    for row in rows:
        observed = row.get('scope') or {}
        row['scope'] = {**{k: observed[k] for k in OBSERVATION_FLAGS if k in observed}, **scope_for(row)}


def quota_trends(history: Any, now: Any, status: Any) -> Any:
    result = []
    segment = []
    for point in history:
        if point.get('break_before'):
            segment = []
        segment.append(point)
    for minutes in (30, 60):
        metric = dict(window_minutes=minutes, available=False, reason='관측 부족')
        if status != 'fresh':
            metric['reason'] = '최신 한도 수신 대기'
        elif segment and now - segment[-1]['checked'] <= 600:
            end = segment[-1]
            points = [p for p in segment if p['checked'] >= end['checked'] - minutes * 60]
            if len(points) > 1:
                start = points[0]
                seconds = end['checked'] - start['checked']
                if (
                    seconds >= 60
                    and start['remaining'] is not None
                    and end['remaining'] is not None
                    and end['resets']
                    and end['resets'] > now
                ):
                    decrease = start['remaining'] - end['remaining']
                    metric.update(
                        available=True,
                        start=start['checked'],
                        end=end['checked'],
                        observed_minutes=seconds / 60,
                        start_remaining=start['remaining'],
                        end_remaining=end['remaining'],
                        decrease_pp=decrease,
                        per_hour=decrease * 3600 / seconds,
                    )
        result.append(metric)
    return result


def quota_decreases(history: Any, now: Any) -> Any:
    end_hour = int(now // 3600) * 3600
    hours: dict[int, dict[str, Any]] = {
        t: dict(time=t, decrease_pp=None, observed_minutes=0, intervals=0)
        for t in range(end_hour - 11 * 3600, end_hour + 1, 3600)
    }
    for before, after in pairwise(history):
        t = int(after['checked'] // 3600) * 3600
        if t not in hours or after.get('break_before') or after['checked'] > now:
            continue
        seconds = after['checked'] - before['checked']
        if not 0 < seconds <= 600 or before['remaining'] is None or after['remaining'] is None:
            continue
        delta = before['remaining'] - after['remaining']
        if delta < 0:
            continue
        row = hours[t]
        row['decrease_pp'] = (row['decrease_pp'] or 0) + delta
        row['observed_minutes'] += seconds / 60
        row['intervals'] += 1
    return list(hours.values())
