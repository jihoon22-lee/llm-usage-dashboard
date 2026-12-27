"""Personal subscription use over a KST calendar window, up to the time of the query."""

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from functools import lru_cache
from typing import Any

from .aliases import resolve_project, safe_aliases
from .api_types import UtilizationResponse, UtilizationRow
from .config import account_names, ended_routes
from .db.schema import ACCOUNT_SQL, KST, METRICS, time_segments
from .insights import token_total
from .pricing import estimate, rate_for
from .reconciliation import held, supplements
from .reports import _names, quota_covered_from, quota_rows
from .subscriptions import MONTH_DAYS, clean_history, segments, weighted
from .util import is_finite_number


@dataclass
class _Activity:
    days: set[str] = field(default_factory=set)
    models: Counter[str] = field(default_factory=Counter)
    projects: Counter[str] = field(default_factory=Counter)
    cost: float | None = None
    unpriced: int = 0
    supplement: int = 0


def _activity(c: Any, table: str, start: float, end: float, pricing: Any, aliases: Any) -> dict[str, _Activity]:
    items: dict[str, _Activity] = defaultdict(_Activity)
    sums = ','.join(f'SUM({key}) AS {key}' for key in METRICS)

    @lru_cache(maxsize=2048)
    def price(model: str, day: str) -> Any:
        return rate_for(model, pricing, day)

    for source, lo, hi in time_segments(start, end, table):
        for row in c.execute(
            f"""SELECT {ACCOUNT_SQL} AS service,date(ts,'unixepoch','+9 hours') AS day,model,project,{sums}
                FROM {source} WHERE ts>=? AND ts<? GROUP BY 1,2,3,4""",
            (lo, hi),
        ):
            activity = items[row['service']]
            activity.days.add(row['day'])
            values = dict(row)
            tokens = token_total(values)
            activity.models[row['model']] += tokens
            activity.projects[resolve_project(row['project'], aliases)] += tokens
            rate = price(row['model'], row['day'])
            if rate:
                activity.cost = (activity.cost or 0) + estimate(values, rate)
            else:
                activity.unpriced += tokens
    # An interval total cannot establish use on a particular day or disclose its token mix.
    for item in supplements(c)[0]:
        if start <= item['start'] and item['end'] <= end:
            activity = items[item.get('account') or item['route']]
            activity.supplement += item['tokens']
            activity.unpriced += item['tokens']
    return items


def _top(counts: Counter[str]) -> list[dict[str, Any]]:
    return [dict(name=key, tokens=value) for key, value in counts.most_common(3) if value]


def build(store: Any, days: int, pricing: Any, config: Any, now: datetime | None = None) -> UtilizationResponse:
    if days not in (7, 30, 90):
        raise ValueError('invalid duration')
    until = now or datetime.now(KST)
    since = until.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=days - 1)
    start, end = since.timestamp(), until.timestamp()
    prices = config.get('subscription_prices') or {}
    history = clean_history(config.get('subscription_price_history'))
    ended = ended_routes(config)
    with held(), store.connect() as c:
        c.execute('BEGIN')
        usage = _activity(c, store.table, start, end, pricing, safe_aliases(config.get('project_aliases')))
        earlier = {
            row[0] for row in c.execute(f'SELECT DISTINCT {ACCOUNT_SQL} FROM {store.table} WHERE ts<?', (start,))
        }
        quota_start = quota_covered_from(store, c, start)
        quotas = quota_rows(c, quota_start, end) if quota_start < end else []
        _, names = _names(c)
        names.update(account_names(config))
        checked = store.state(c, 'last_local')

    active = (usage.keys() | prices.keys() | {row['route'] for row in quotas}) - ended
    rows = []
    for route in sorted(active):
        observed = usage.get(route, _Activity())
        monthly = prices.get(route)
        if monthly is None or not is_finite_number(monthly) or monthly < 0:
            monthly = None
        fee = weighted(segments(monthly, history.get(route), start, end)) if monthly is not None else None
        prorated = fee * (end - start) / 86400 / MONTH_DAYS if fee is not None else None
        ratio = None
        if route in earlier and prorated and observed.cost is not None and not observed.unpriced:
            ratio = observed.cost / prorated
        rows.append(
            UtilizationRow(
                route=route,
                label=names.get(route),
                active_days=len(observed.days) if observed.days else None,
                recorded_tokens=sum(observed.models.values()),
                supplemental_tokens=observed.supplement,
                period_cost=observed.cost,
                unpriced_tokens=observed.unpriced,
                history_before=route in earlier,
                period_fee=prorated,
                ratio=ratio,
                models=_top(observed.models),
                projects=_top(observed.projects),
                windows=[q for q in quotas if q['route'] == route],
            )
        )
    rows.sort(key=lambda r: -(r['recorded_tokens'] + r['supplemental_tokens']))
    return UtilizationResponse(
        days=days, start=start, end_exclusive=end, quota_from=quota_start, collected_at=checked, rows=rows
    )
