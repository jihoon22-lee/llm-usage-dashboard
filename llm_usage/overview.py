"""The 개요 tab: today, this week and the last 30 days at a glance, with a few observed facts.

Every period figure comes from Store.usage(), so it equals the usage tab's card for the same
period (request records plus the reconciled server totals). The facts only describe what was
recorded: no forecast, no expected pace and no advice to switch accounts.
"""

from typing import Any

from datetime import datetime, timedelta
import time

from .insights import token_total
from .record_health import status as record_status
from .reconciliation import RESIDUAL, held, residual, supplements
from .store import KST, stamp

TOP = 5
FACTS = 7
# A day or a 3-hour block is only worth naming when it stands out this much.
PEAK_DAY_RATIO = 1.5
PEAK_HOURS_SHARE = 25.0
SERVICE_CHANGE_PCT = 25.0
# A service below this share of the week is too small for its change to matter.
SERVICE_SHARE_FLOOR = 10.0
# A model is worth naming when its share of the estimated cost is this large and this far
# above its share of the tokens.
COST_SHARE_FLOOR = 20.0
COST_SHARE_GAP = 15.0


def _day(moment: Any) -> Any:
    return moment.strftime('%Y-%m-%d')


def _point_total(point: Any) -> Any:
    return sum(token_total(v) for v in point['values'].values())


def _timeline(usage: Any, now: Any) -> list[Any]:
    """Tokens per series point; points that start after `now` have not happened (None)."""
    return [None if stamp(p['time']) > now else _point_total(p) for p in usage['series']]


def _prior(usage: Any) -> dict[str, Any] | None:
    prior = usage.get('prior')
    if not prior:
        return None
    return dict(
        mode=prior['mode'],
        running=prior['running'],
        complete=prior['complete'],
        current_tokens=prior['current_tokens'],
        tokens=token_total(prior),
        cost=prior.get('cost'),
    )


def _period(usage: Any, now: Any) -> dict[str, Any]:
    cost = usage.get('cost') or {}
    return dict(
        start=usage['start'],
        end_exclusive=usage['end_exclusive'],
        tokens=token_total(usage['totals']),
        requests=usage['totals'].get('requests', 0),
        cost=cost.get('period'),
        cost_coverage=cost.get('coverage'),
        unpriced_tokens=usage['totals'].get('unpriced'),
        prior=_prior(usage),
        points=_timeline(usage, now),
    )


def _projects(
    store: Any, start: Any, end: Any, pricing: Any = None, project_aliases: Any = None, *, connection: Any = None
) -> tuple[Any, Any]:
    """Tokens and estimated cost per project in [start, end). Tokens are counted as the usage
    tab counts a `project:` scope: the records plus the server totals wholly inside the range.
    The cost covers the records only (a server total has no token types to price) and is None
    for a project with no priced record. The account residual is no project."""
    from .aliases import resolve_project, safe_aliases
    from .store_ops import recorded_projects

    aliases = safe_aliases(project_aliases)
    with store.read_snapshot(connection) as c:
        recorded = recorded_projects(store, c, start, end, pricing, aliases)
        totals = {k: v[0] for k, v in recorded.items()}
        costs = {k: v[1] for k, v in recorded.items() if v[1] is not None}
        for e in supplements(c)[0]:
            if residual(e) or not (start <= e['start'] and e['end'] <= end):
                continue
            name = resolve_project(e['project'], aliases)
            totals[name] = totals.get(name, 0) + e['tokens']
    return totals, costs


def _ranked(totals: Any, denominator: Any, costs: Any = None, cost_total: Any = None) -> Any:
    """The top entries by tokens, each with its estimated cost and share of the period's cost
    where it has one."""
    top = sorted(((k, v) for k, v in totals.items() if v > 0), key=lambda kv: (-kv[1], kv[0]))[:TOP]
    ranked = []
    for name, tokens in top:
        cost = (costs or {}).get(name)
        ranked.append(
            dict(
                name=name,
                tokens=tokens,
                share=tokens / denominator * 100 if denominator else None,
                cost=cost,
                cost_share=cost / cost_total * 100 if cost is not None and cost_total else None,
            )
        )
    return ranked


def _models(usage: Any) -> tuple[Any, Any, Any]:
    """Models over every service, so a row equals the usage tab's `model:` scope. A model's
    cost is the sum over the services that priced it."""
    totals, routes, costs = {}, {}, {}
    for row in usage['rows']:
        if row['model'] == RESIDUAL:
            continue
        tokens = token_total(row)
        totals[row['model']] = totals.get(row['model'], 0) + tokens
        if row.get('est_cost') is not None:
            costs[row['model']] = costs.get(row['model'], 0.0) + row['est_cost']
        # The service that carried most of the model's use names its color.
        if tokens >= routes.get(row['model'], ('', -1))[1]:
            routes[row['model']] = (row['route'], tokens)
    return totals, {model: route for model, (route, _) in routes.items()}, costs


def _cost_facts(models: Any, costs: Any, tokens: Any, cost_total: Any) -> list[Any]:
    """The model whose share of the estimated cost most exceeds its share of the tokens."""
    if not tokens or not cost_total:
        return []
    gaps = [
        (costs[name] / cost_total * 100, total / tokens * 100, name)
        for name, total in models.items()
        if costs.get(name)
    ]
    gaps = [g for g in gaps if g[0] >= COST_SHARE_FLOOR and g[0] - g[1] >= COST_SHARE_GAP]
    if not gaps:
        return []
    cost_share, token_share, name = max(gaps, key=lambda g: g[0] - g[1])
    return [dict(kind='cost_share', model=name, cost_share=cost_share, token_share=token_share, cost=costs[name])]


def _recent(usage: Any, now: Any) -> tuple[Any, Any]:
    days = [p['time'][:10] for p in usage['series']]
    services = {}
    for i, point in enumerate(usage['series']):
        for label, values in point['values'].items():
            services.setdefault(label, [0] * len(days))[i] += token_total(values)
    per_day = [sum(v[i] for v in services.values()) for i in range(len(days))]
    reconciliation = usage.get('reconciliation') or {}
    return dict(
        start=usage['start'],
        end_exclusive=usage['end_exclusive'],
        days=days,
        tokens=token_total(usage['totals']),
        unallocated_tokens=reconciliation.get('unallocated_tokens', 0),
        active_days=sum(1 for v in per_day if v > 0),
        unpriced_tokens=usage['totals'].get('unpriced'),
        cost_coverage=usage['cost'].get('coverage'),
        services=[
            dict(route=k, tokens=sum(v), values=v)
            for k, v in sorted(services.items(), key=lambda kv: -sum(kv[1]))
            if sum(v)
        ],
    ), per_day


def _month(store: Any, *, connection: Any = None) -> dict[str, Any] | None:
    """The last settled month's list-price value against what its subscriptions cost."""
    from .monthly import recent

    months = recent(store, 1, connection=connection)
    if not months:
        return None
    month = months[0]
    subs = month.get('subscriptions') or []
    priced = [s for s in subs if s.get('value') is not None]
    price = (
        sum(s['monthly_usd'] for s in subs) if subs and all(s.get('monthly_usd') is not None for s in subs) else None
    )
    value = sum(s['value'] for s in priced) if priced else None
    return dict(
        month=month['month'],
        partial=month.get('partial', False),
        price=price,
        value=value,
        ratio=value / price if value is not None and price else None,
        subscriptions=[
            dict(
                route=s['route'],
                label=s.get('label'),
                monthly_usd=s['monthly_usd'],
                value=s.get('value'),
                ratio=s.get('ratio'),
                tokens=s.get('tokens'),
            )
            for s in subs
        ],
    )


def current_month_summary(
    store: Any,
    now: Any,
    *,
    pricing: Any = None,
    subscriptions: Any = None,
    ended: Any = None,
    names: Any = None,
    price_history: Any = None,
    connection: Any = None,
) -> dict[str, Any] | None:
    """Observed subscription value for the running KST calendar month (no forecast)."""
    from .monthly import active_prices, month_start, shift
    from .subscriptions import clean_history

    start = month_start(now)
    # Callers with only route names have no end dates to support a current-month charge.
    end_dates = ended if isinstance(ended, dict) else dict.fromkeys(ended or ())
    subscriptions, ended_set = active_prices(start, subscriptions, end_dates)
    if not subscriptions:
        return None
    end = shift(start, 1)
    days_in_month = (end.date() - start.date()).days
    elapsed_days = max(1, min(days_in_month, (datetime.fromtimestamp(now, KST).date() - start.date()).days + 1))
    history = {r: e for r, e in clean_history(price_history).items() if r in subscriptions}
    usage = store.usage(
        period='custom',
        start=_day(start),
        end=_day(end - timedelta(days=1)),
        granularity='day',
        group='route',
        pricing=pricing,
        subscriptions=subscriptions,
        ended=ended_set,
        names=names,
        price_history=history,
        sections='core',
        now=now,
        origins=False,
        include_extras=False,
        include_live=False,
        include_prior=False,
        connection=connection,
    )
    subs = []
    for s in usage.get('subscriptions') or []:
        eff = s.get('effective_usd')
        if not eff:
            continue
        val = s.get('period_cost')
        entry = dict(
            route=s['route'],
            label=(names or {}).get(s['route']) or None,
            monthly_usd=eff,
            list_usd=s.get('monthly_usd'),
            value=val,
            ratio=val / eff if val is not None and eff else None,
            tokens=s.get('period_tokens'),
        )
        if s.get('price_segments'):
            entry['price_segments'] = [
                {k: p[k] for k in ('start', 'end', 'monthly_usd', 'cost')} for p in s['price_segments']
            ]
        subs.append(entry)
    if not subs:
        return None
    priced = [s for s in subs if s.get('value') is not None]
    price = sum(s['monthly_usd'] for s in subs)
    value = sum(s['value'] for s in priced) if priced else None
    return dict(
        month=start.strftime('%Y-%m'),
        start=_day(start),
        end=_day(end - timedelta(days=1)),
        days_elapsed=elapsed_days,
        days_in_month=days_in_month,
        partial=True,
        price=price or None,
        value=value,
        ratio=value / price if value is not None and price else None,
        subscriptions=subs,
    )


def _window(row: Any) -> dict[str, Any]:
    """A quota window as the page names it: route, bucket and the labels recorded with it."""
    return {k: row[k] for k in ('route', 'bucket', 'display_name', 'account_label') if row.get(k) is not None}


def week_facts(report: Any) -> Any:
    """Quota exhaustion, time spent at 0% and the largest service change of a stored week. The
    개요 tab reads the latest week's; the reports tab shows each week's above its tables."""
    if not report:
        return []
    streaks = {(q['route'], q['bucket']): q.get('streak', 0) for q in report.get('quota_use') or []}
    facts = [
        dict(
            kind='exhausted',
            week=report['start'],
            **_window(e),
            count=e['count'],
            streak=streaks.get((e['route'], e['bucket']), 0),
        )
        for e in sorted(report.get('exhausted') or [], key=lambda e: -e['count'])[:2]
    ]
    zero = max(
        (q for q in report.get('quota_use') or [] if (q.get('zero_hours') or 0) >= 1),
        key=lambda q: q['zero_hours'],
        default=None,
    )
    if zero:
        facts.append(dict(kind='zero_hours', week=report['start'], **_window(zero), hours=zero['zero_hours']))
    total = (report.get('totals') or {}).get('tokens') or 0
    moved = [
        r
        for r in report.get('routes') or []
        if r.get('change_pct') is not None
        and total
        and r['tokens'] / total * 100 >= SERVICE_SHARE_FLOOR
        and abs(r['change_pct']) >= SERVICE_CHANGE_PCT
    ]
    if moved:
        r = max(moved, key=lambda r: abs(r['change_pct']))
        facts.append(
            dict(
                kind='service_change',
                week=report['start'],
                route=r['route'],
                change_pct=r['change_pct'],
                tokens=r['tokens'],
            )
        )
    return facts


def _usage_facts(recent: Any, per_day: Any, heatmap: Any) -> Any:
    facts = []
    active = [v for v in per_day if v > 0]
    if len(active) >= 7:
        average = sum(active) / len(active)
        peak = max(range(len(per_day)), key=lambda i: per_day[i])
        if average and per_day[peak] / average >= PEAK_DAY_RATIO:
            facts.append(
                dict(kind='peak_day', day=recent['days'][peak], tokens=per_day[peak], ratio=per_day[peak] / average)
            )
    hours = [0] * 24
    for cell in heatmap or []:
        hours[cell['hour']] += cell['tokens'] or 0
    whole = sum(hours)
    if whole:
        start = max(range(22), key=lambda h: sum(hours[h : h + 3]))
        share = sum(hours[start : start + 3]) / whole * 100
        if share >= PEAK_HOURS_SHARE:
            facts.append(dict(kind='peak_hours', start_hour=start, end_hour=start + 3, share=share))
    return facts


def _subscription_facts(prices: Any, usage: Any, month: Any) -> Any:
    """Subscriptions with no record in the 30 days, and last month's lowest value against price."""
    facts = []
    tokens = {}
    for row in usage['rows']:
        tokens[row['route']] = tokens.get(row['route'], 0) + token_total(row)
    if usage.get('claude_split') is not None:
        # Several Claude accounts: each is its own subscription, as the usage tab values them.
        # The service total is no account's use, least of all an idle original account's.
        tokens.pop('claude-code', None)
        for part in usage['claude_split']:
            tokens[part['account']] = part['tokens']
    if usage.get('antigravity_split') is not None:
        # Several Antigravity accounts: each is its own subscription, as the usage tab values them.
        tokens.pop('antigravity', None)
        for part in usage['antigravity_split']:
            tokens[part['account']] = part['tokens']
    missing = {gap['route'] for gap in usage.get('unavailable_routes') or []}
    for route, price in sorted((prices or {}).items()):
        if price and not tokens.get(route):
            facts.append(dict(kind='idle_subscription', route=route, monthly_usd=price, collected=route not in missing))
    low = min(
        (s for s in (month or {}).get('subscriptions') or [] if s.get('ratio') is not None and s['ratio'] < 1),
        key=lambda s: s['ratio'],
        default=None,
    )
    if low:
        facts.append(
            dict(
                kind='value_below_price',
                month=month['month'],
                route=low['route'],
                label=low.get('label'),
                ratio=low['ratio'],
                value=low['value'],
                monthly_usd=low['monthly_usd'],
            )
        )
    return facts


def build(
    store: Any,
    now: Any = None,
    *,
    pricing: Any = None,
    subscriptions: Any = None,
    ended: Any = None,
    names: Any = None,
    project_aliases: Any = None,
    price_history: Any = None,
) -> dict[str, Any]:
    """Use all configured fees for settlement, but only active ones for idle subscription facts."""
    from .reports import recent as reports

    now = now or time.time()
    midnight = datetime.fromtimestamp(now, KST).replace(hour=0, minute=0, second=0, microsecond=0)
    monday = midnight - timedelta(days=midnight.weekday())
    span = dict(
        group='route',
        pricing=pricing,
        sections='core',
        now=now,
        ended=ended,
        names=names,
        origins=False,
        include_extras=False,
        project_aliases=project_aliases,
    )
    # The four periods, evidence, source status and settled reports must all
    # describe the same committed collection, even when a writer finishes midway.
    # Covers the last 30 days, the whole current month (up to 31 days)
    # and both prior periods used on the today/week cards.
    since = min(midnight.replace(day=1), midnight - timedelta(days=29))
    with store.read_snapshot() as connection, held(since=since.timestamp()):
        span['connection'] = connection
        today = store.usage(period='today', granularity='hour', include_live=False, **span)
        week = store.usage(
            period='custom',
            start=_day(monday),
            end=_day(monday + timedelta(days=6)),
            granularity='day',
            include_live=False,
            **span,
        )
        last30 = store.usage(period='30d', granularity='day', include_prior=False, **span)
        projects, project_costs = _projects(
            store,
            stamp(last30['start']),
            stamp(last30['end_exclusive']),
            pricing,
            project_aliases=project_aliases,
            connection=connection,
        )
        current_month = current_month_summary(
            store,
            now,
            pricing=pricing,
            subscriptions=subscriptions,
            ended=ended,
            names=names,
            price_history=price_history,
            connection=connection,
        )
        month = _month(store, connection=connection)
        report = (reports(store, 1, connection=connection) or [None])[0]
    recent, per_day = _recent(last30, now)
    models, model_routes, model_costs = _models(last30)
    cost_total = (last30.get('cost') or {}).get('period')
    recent['cost'] = cost_total
    active = {route: price for route, price in (subscriptions or {}).items() if route not in (ended or ())}
    facts = (
        week_facts(report)
        + _cost_facts(models, model_costs, recent['tokens'], cost_total)
        + _subscription_facts(active, last30, month)
        + _usage_facts(recent, per_day, last30.get('heatmap'))
    )
    return dict(
        generated=now,
        collected_at=last30.get('collected_at'),
        records=record_status(last30['sources'], last30.get('collected_at')),
        today=_period(today, now),
        week=_period(week, now),
        recent=recent,
        models=[
            {**m, 'route': model_routes.get(m['name'])}
            for m in _ranked(models, recent['tokens'], model_costs, cost_total)
        ],
        projects=_ranked(
            {k: v for k, v in projects.items() if k != RESIDUAL}, recent['tokens'], project_costs, cost_total
        ),
        month=month,
        current_month=current_month,
        facts=facts[:FACTS],
    )
