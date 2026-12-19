"""Cost & subscription what-if simulator: partial model substitution and sub vs API comparison."""

from typing import Any

from datetime import datetime, timedelta
import math
import time

from .aliases import raw_names_for, safe_aliases
from .antigravity_accounts import is_antigravity
from .claude_accounts import is_claude
from .db.schema import KST, METRICS, calendar_buckets
from .insights import token_total
from .pricing import estimate, rate_for
from .subscriptions import MONTH_DAYS

MAX_SUBSTITUTIONS = 20


def _period_bounds(store: Any, c: Any, period: Any, start: Any, end: Any, now: Any) -> tuple[Any, Any]:
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    if period == '1h':
        cutoff = int(now.timestamp())
        b = datetime.fromtimestamp(cutoff, KST)
        return b - timedelta(hours=1), b
    if period == 'today':
        return midnight, midnight + timedelta(days=1)
    if period in ('7d', '14d', '30d', '90d'):
        days = int(period[:-1])
        return midnight - timedelta(days=days - 1), midnight + timedelta(days=1)
    if period == 'month':
        return midnight.replace(day=1), midnight + timedelta(days=1)
    if period == 'all':
        first = c.execute(f'SELECT MIN(ts) FROM {store.table}').fetchone()[0]
        if first is None:
            return midnight, midnight + timedelta(days=1)
        a = datetime.fromtimestamp(first, KST).replace(hour=0, minute=0, second=0, microsecond=0)
        return a, midnight + timedelta(days=1)
    if period == 'custom' and start and end:
        a = datetime.strptime(start, '%Y-%m-%d').replace(tzinfo=KST)
        b = datetime.strptime(end, '%Y-%m-%d').replace(tzinfo=KST) + timedelta(days=1)
        calendar_buckets(a, b, 'day')  # validates end > start and bounded span
        return a, b
    raise ValueError('기간이 올바르지 않습니다.')


def _scope_clause(store: Any, scope: Any, aliases: Any) -> tuple[Any, Any]:
    if not scope:
        return '', ()
    kind, _, value = scope.partition(':')
    if kind not in store.SCOPE_KINDS or not value:
        raise ValueError('범위가 올바르지 않습니다.')
    if kind == 'project' and aliases:
        names = raw_names_for(value, aliases)
        if not names:
            return ' AND 1=0', ()
        placeholders = ','.join('?' for _ in names)
        return f' AND {store.SCOPE_KINDS[kind]} IN ({placeholders})', tuple(names)
    return ' AND ' + store.SCOPE_KINDS[kind] + '=?', (value,)


def validate_substitutions(items: Any, model_re: Any) -> Any:
    """Validate [{from_model, to_model, ratio}] list with per-source total ratio <= 1.0."""
    if items is None:
        return []
    if not isinstance(items, list) or len(items) > MAX_SUBSTITUTIONS:
        raise ValueError('모델 대체 규칙은 최대 20개까지 지정할 수 있습니다.')
    clean = []
    totals = {}
    for entry in items:
        if not isinstance(entry, dict):
            raise ValueError('모델 대체 규칙 형식이 올바르지 않습니다.')
        src = entry.get('from_model')
        dst = entry.get('to_model')
        ratio = entry.get('ratio')
        if (
            not isinstance(src, str)
            or not model_re.fullmatch(src)
            or not isinstance(dst, str)
            or not model_re.fullmatch(dst)
        ):
            raise ValueError('대체 대상 모델 이름을 확인하세요.')
        if (
            isinstance(ratio, bool)
            or not isinstance(ratio, (int, float))
            or not math.isfinite(ratio)
            or not 0.0 <= ratio <= 1.0
        ):
            raise ValueError('대체 비율은 0~1 사이여야 합니다.')
        if ratio == 0 or src == dst:
            continue
        totals[src] = totals.get(src, 0.0) + float(ratio)
        if totals[src] > 1.0001:
            raise ValueError('같은 원본 모델의 대체 비율 합계는 100%를 넘을 수 없습니다.')
        clean.append(dict(from_model=src, to_model=dst, ratio=float(ratio)))
    return clean


def _fetch_simulation_rows(
    store: Any, period: Any, start: Any, end: Any, scope_sql: Any, scope_args: Any, sub_prices: Any, now_dt: Any
) -> tuple[Any, Any, Any]:
    sums = ','.join(f'COALESCE(SUM({k}),0) AS {k}' for k in METRICS)
    with store.connect() as c:
        c.execute('BEGIN')
        a, b = _period_bounds(store, c, period, start, end, now_dt)
        table = 'events' if period == '1h' else store.table
        split_claude = any(is_claude(r) and r != 'claude-code' for r in sub_prices) or bool(
            c.execute("SELECT 1 FROM claude_accounts WHERE route<>'claude-code' LIMIT 1").fetchone()
        )
        split_agy = any(is_antigravity(r) and r != 'antigravity' for r in sub_prices) or bool(
            c.execute("SELECT 1 FROM antigravity_accounts WHERE route<>'antigravity' LIMIT 1").fetchone()
        )
        split_routes = [r for r, on in (('claude-code', split_claude), ('antigravity', split_agy)) if on]
        route_expr = (
            f"CASE WHEN route IN ({','.join(repr(r) for r in split_routes)}) THEN COALESCE(account,route) ELSE route END"
            if split_routes
            else 'route'
        )
        rows = [
            dict(r)
            for r in c.execute(
                f"SELECT {route_expr} AS route,model,date(ts,'unixepoch','+9 hours') AS day,"
                + sums
                + ' FROM '
                + table
                + ' WHERE ts>=? AND ts<?'
                + scope_sql
                + ' GROUP BY 1,model,day',
                (a.timestamp(), b.timestamp(), *scope_args),
            )
        ]
    return a, b, rows


def _compare_sub(api_monthly: Any, sub_monthly: Any) -> dict[str, Any]:
    if api_monthly is None or sub_monthly is None:
        return dict(
            api_monthly=round(api_monthly, 2) if api_monthly is not None else None,
            subscription_monthly=round(sub_monthly, 2) if sub_monthly is not None else None,
            delta_monthly=None,
            ratio=None,
            verdict='insufficient_data',
        )
    delta = api_monthly - sub_monthly
    verdict = 'subscription_cheaper' if delta > 0.01 else 'api_cheaper' if delta < -0.01 else 'equal'
    return dict(
        api_monthly=round(api_monthly, 2),
        subscription_monthly=round(sub_monthly, 2),
        delta_monthly=round(delta, 2),
        ratio=round(api_monthly / sub_monthly, 3) if sub_monthly > 0 else None,
        verdict=verdict,
    )


def _apply_row_rules(
    row: Any,
    tokens: Any,
    base_cost: Any,
    rules: Any,
    pricing: Any,
    rule_stats: Any,
    unpriced_targets: Any,
    unpriced_routes: Any,
) -> tuple[Any, Any]:
    remaining_ratio = 1.0
    row_sim_cost = 0.0
    unpriced_shifted = 0.0
    for rule in rules:
        ratio = min(rule['ratio'], remaining_ratio)
        remaining_ratio = max(0.0, remaining_ratio - ratio)
        dst_rate = rate_for(rule['to_model'], pricing, row['day']) if pricing else None
        stat = rule_stats[(rule['from_model'], rule['to_model'])]
        stat['shifted_tokens'] += round(tokens * ratio)
        if base_cost is None:
            stat['source_priced'] = False
        else:
            stat['baseline_cost'] += base_cost * ratio
        if dst_rate:
            part_sim = estimate(row, dst_rate) * ratio
            stat['simulated_cost'] += part_sim
            row_sim_cost += part_sim
        else:
            unpriced_targets.add(rule['to_model'])
            stat['target_priced'] = False
            unpriced_routes.add(row['route'])
            unpriced_shifted += tokens * ratio
    if base_cost is not None:
        row_sim_cost += base_cost * remaining_ratio
    elif remaining_ratio > 1e-12:
        unpriced_routes.add(row['route'])
    return row_sim_cost, unpriced_shifted


def _build_route_rows(
    by_route: Any,
    sub_prices: Any,
    unpriced_baseline_routes: Any,
    unpriced_routes: Any,
    scale_to_month: Any,
    ended: set[str],
) -> Any:
    route_rows = []
    for route in sorted(set(by_route) | set(sub_prices)):
        e = by_route.get(route) or dict(tokens=0, baseline_cost=0.0, simulated_cost=0.0, priced=False)
        base_ok = e['priced'] and route not in unpriced_baseline_routes
        sim_ok = bool(e['tokens']) and route not in unpriced_routes
        route_rows.append(
            dict(
                route=route,
                ended=route in ended,
                tokens=e['tokens'],
                subscription_monthly=round(sub_prices[route], 2) if route in sub_prices else None,
                baseline_api_period=round(e['baseline_cost'], 4) if base_ok else None,
                simulated_api_period=round(e['simulated_cost'], 4) if sim_ok else None,
                baseline_api_monthly=round(e['baseline_cost'] * scale_to_month, 2) if base_ok else None,
                simulated_api_monthly=round(e['simulated_cost'] * scale_to_month, 2) if sim_ok else None,
            )
        )
    return route_rows


def _accumulate_simulation(
    rows: Any, substitutions: Any, pricing: Any
) -> tuple[Any, Any, Any, Any, Any, Any, Any, Any, Any, Any]:
    by_src = {}
    for sub in substitutions:
        by_src.setdefault(sub['from_model'], []).append(sub)
    rule_stats = {
        (s['from_model'], s['to_model']): dict(
            from_model=s['from_model'],
            to_model=s['to_model'],
            ratio=s['ratio'],
            shifted_tokens=0,
            baseline_cost=0.0,
            simulated_cost=0.0,
            target_priced=True,
            source_priced=True,
        )
        for s in substitutions
    }
    baseline_total = simulated_total = unpriced_shifted = 0.0
    priced_tokens = total_tokens = 0
    unpriced_targets, unpriced_routes, unpriced_baseline_routes = set(), set(), set()
    by_route = {}
    for row in rows:
        tokens = token_total(row)
        total_tokens += tokens
        re_entry = by_route.setdefault(
            row['route'], dict(route=row['route'], tokens=0, baseline_cost=0.0, simulated_cost=0.0, priced=False)
        )
        re_entry['tokens'] += tokens
        base_rate = rate_for(row['model'], pricing, row['day']) if pricing else None
        base_cost = estimate(row, base_rate) if base_rate else None
        if base_cost is None:
            unpriced_baseline_routes.add(row['route'])
        else:
            baseline_total += base_cost
            priced_tokens += tokens
            re_entry['baseline_cost'] += base_cost
            re_entry['priced'] = True
        row_sim_cost, part_unpriced = _apply_row_rules(
            row, tokens, base_cost, by_src.get(row['model'], ()), pricing, rule_stats, unpriced_targets, unpriced_routes
        )
        unpriced_shifted += part_unpriced
        simulated_total += row_sim_cost
        re_entry['simulated_cost'] += row_sim_cost
    return (
        baseline_total,
        simulated_total,
        priced_tokens,
        total_tokens,
        unpriced_shifted,
        unpriced_targets,
        unpriced_routes,
        unpriced_baseline_routes,
        by_route,
        rule_stats,
    )


def simulate(
    store: Any,
    *,
    period: str = '30d',
    start: Any = None,
    end: Any = None,
    scope: Any = None,
    substitutions: Any = (),
    pricing: Any = None,
    subscriptions: Any = None,
    ended: Any = None,
    project_aliases: Any = None,
    now: Any = None,
) -> dict[str, Any]:
    """Compute baseline vs substituted API cost and compare against monthly subscriptions."""
    aliases = safe_aliases(project_aliases)
    ended_set = set(ended or ())
    now_dt = datetime.fromtimestamp(now or time.time(), KST)
    scope_sql, scope_args = _scope_clause(store, scope, aliases)
    sub_prices = {
        r: float(v)
        for r, v in (subscriptions or {}).items()
        if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0
    }
    a, b, rows = _fetch_simulation_rows(store, period, start, end, scope_sql, scope_args, sub_prices, now_dt)
    elapsed_days = (min(b, now_dt) - a).total_seconds() / 86400
    if period != '1h':
        elapsed_days = max(1.0, elapsed_days)
    scale_to_month = MONTH_DAYS / elapsed_days
    (
        baseline_total,
        simulated_total,
        priced_tokens,
        total_tokens,
        unpriced_shifted_tokens,
        unpriced_targets,
        unpriced_routes,
        unpriced_baseline_routes,
        by_route,
        rule_stats,
    ) = _accumulate_simulation(rows, substitutions, pricing)
    baseline_known = bool(total_tokens) and not unpriced_baseline_routes
    baseline_monthly = baseline_total * scale_to_month if baseline_known else None
    simulation_known = bool(total_tokens) and not unpriced_routes
    simulated_monthly = simulated_total * scale_to_month if simulation_known else None
    savings_period = (baseline_total - simulated_total) if simulation_known and baseline_known else None
    savings_monthly = (
        (baseline_monthly - simulated_monthly)
        if baseline_monthly is not None and simulated_monthly is not None
        else None
    )
    savings_pct = (
        (savings_period / baseline_total * 100.0) if savings_period is not None and baseline_total > 0 else None
    )
    sub_monthly = sum(sub_prices.values()) if sub_prices else None
    sub_period = sub_monthly * (elapsed_days / MONTH_DAYS) if sub_monthly is not None else None
    # Keep the full cost of historical activity, but compare only usage covered by the
    # active plan set. An explicit scenario price can opt an ended route back in.
    excluded_ended = (ended_set & by_route.keys()) - sub_prices.keys()
    if excluded_ended:
        active_routes = [r for r in by_route if r not in excluded_ended]
        active_tokens = any(by_route[r]['tokens'] for r in active_routes)
        active_base_ok = active_tokens and not (unpriced_baseline_routes - excluded_ended)
        active_sim_ok = active_tokens and not (unpriced_routes - excluded_ended)
        compare_base_monthly = (
            sum(by_route[r]['baseline_cost'] for r in active_routes) * scale_to_month if active_base_ok else None
        )
        compare_sim_monthly = (
            sum(by_route[r]['simulated_cost'] for r in active_routes) * scale_to_month if active_sim_ok else None
        )
    else:
        compare_base_monthly = baseline_monthly
        compare_sim_monthly = simulated_monthly
    breakdown = [
        dict(
            from_model=s['from_model'],
            to_model=s['to_model'],
            ratio=s['ratio'],
            shifted_tokens=s['shifted_tokens'],
            baseline_cost=round(s['baseline_cost'], 4) if s['source_priced'] else None,
            simulated_cost=round(s['simulated_cost'], 4) if s['target_priced'] else None,
            delta_cost=round(s['simulated_cost'] - s['baseline_cost'], 4)
            if s['target_priced'] and s['source_priced']
            else None,
            target_priced=s['target_priced'],
        )
        for s in rule_stats.values()
    ]
    return dict(
        period=period,
        start=a.isoformat(),
        end_exclusive=b.isoformat(),
        elapsed_days=round(elapsed_days, 2),
        total_tokens=total_tokens,
        priced_tokens=priced_tokens,
        coverage=round(priced_tokens / total_tokens * 100.0, 2) if total_tokens else None,
        baseline_api_period=round(baseline_total, 4) if baseline_known else None,
        simulated_api_period=round(simulated_total, 4) if simulation_known else None,
        baseline_api_monthly=round(baseline_monthly, 2) if baseline_monthly is not None else None,
        simulated_api_monthly=round(simulated_monthly, 2) if simulated_monthly is not None else None,
        savings_period=round(savings_period, 4) if savings_period is not None else None,
        savings_monthly=round(savings_monthly, 2) if savings_monthly is not None else None,
        savings_pct=round(savings_pct, 2) if savings_pct is not None else None,
        subscription_monthly=round(sub_monthly, 2) if sub_monthly is not None else None,
        subscription_period=round(sub_period, 4) if sub_period is not None else None,
        baseline_vs_subscription=_compare_sub(compare_base_monthly, sub_monthly),
        simulated_vs_subscription=_compare_sub(compare_sim_monthly, sub_monthly),
        ended_routes_excluded=sorted(excluded_ended),
        by_route=_build_route_rows(
            by_route, sub_prices, unpriced_baseline_routes, unpriced_routes, scale_to_month, ended=ended_set
        ),
        breakdown=breakdown,
        unpriced_targets=sorted(unpriced_targets),
        unpriced_target_percent=100 * unpriced_shifted_tokens / total_tokens if total_tokens else None,
    )
