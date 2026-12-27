"""Detail queries and live operational status helpers extracted from Store."""

from typing import Any

from datetime import datetime, timedelta
import json
from pathlib import Path

from .pricing import price_band_sql, rounded_cost


def recorded_projects(
    store: Any, c: Any, start: float, end: float | None, pricing: Any, aliases: Any
) -> dict[str, tuple[int, float | None, int]]:
    """Reusable per-project totals before applying live account supplements."""
    from .aliases import resolve_project
    from .insights import token_total
    from .pricing import estimate, rate_for
    from .store import METRICS

    def query() -> dict[str, tuple[int, float | None, int]]:
        sums = ','.join(f'SUM({k}) AS {k}' for k in METRICS)
        bounds = 'ts>=?' if end is None else 'ts>=? AND ts<?'
        args = (start,) if end is None else (start, end)
        result: dict[str, tuple[int, float | None, int]] = {}
        for row in c.execute(
            f"""SELECT project,model,{price_band_sql(c, pricing)} AS day,{sums}
                FROM {store.table} WHERE {bounds} GROUP BY 1,2,3""",
            args,
        ):
            label = resolve_project(row['project'], aliases)
            used, cost, priced = result.get(label, (0, None, 0))
            values = dict(row)
            tokens = token_total(values)
            rate = rate_for(row['model'], pricing, row['day']) if pricing else None
            if rate:
                cost = (cost or 0) + estimate(values, rate)
                priced += tokens
            result[label] = (used + tokens, cost, priced)
        return result

    if not c.in_transaction or c.total_changes:
        return query()
    key = (
        store.table,
        store.state(c, 'event_revision'),
        store.state(c, 'data_version'),
        start,
        end,
        json.dumps(pricing, sort_keys=True) if pricing else None,
        tuple(sorted(aliases.items())),
    )
    return store._remember(store._project_cache, key, query)


def project_month(store: Any, c: Any, now: Any, pricing: Any = None, project_aliases: Any = None) -> dict[str, Any]:
    """Month-to-date (KST calendar month) tokens and estimated cost per project.

    cost is None when no token of the project has a rate; priced_share tells how
    much of the tokens the cost covers."""
    from .aliases import resolve_project, safe_aliases
    from .reconciliation import supplements
    from .store import KST

    aliases = safe_aliases(project_aliases)
    now = now if isinstance(now, datetime) else datetime.fromtimestamp(now, KST)
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    recorded = recorded_projects(store, c, start.timestamp(), None, pricing, aliases)
    additions, _ = supplements(c)
    residual = 0
    for r in additions:
        if r['start'] >= start.timestamp() and r['end'] <= now.timestamp():
            # The Codex account residual belongs to no project; it is kept apart.
            if r['source'] == 'codex-account':
                residual += r['tokens']
                continue
            label = resolve_project(r['project'], aliases)
            used, cost, priced = recorded.get(label, (0, None, 0))
            recorded[label] = (used + r['tokens'], cost, priced)
    projects = {
        label: dict(
            tokens=used,
            cost=rounded_cost(cost) if priced and cost is not None else None,
            priced_share=priced / used * 100 if used else None,
        )
        for label, (used, cost, priced) in recorded.items()
    }
    return dict(month=start.strftime('%Y-%m'), projects=projects, residual_tokens=residual)


def _apply_project_supplements(
    extra: Any,
    project: Any,
    aliases: Any,
    now: Any,
    start: Any,
    month_start: Any,
    month: Any,
    models: Any,
    daily: Any,
    sessions: Any,
) -> Any:
    from .aliases import resolve_project
    from .store import KST

    by_session = {r['session']: r for r in sessions}
    unallocated = []
    for e in extra:
        if (
            e['source'] == 'codex-account'
            or resolve_project(e['project'], aliases) != project
            or e['end'] > now.timestamp()
        ):
            continue
        if e['start'] >= month_start.timestamp():
            month['tokens'] += e['tokens']
        if e['start'] < start.timestamp():
            continue
        m = models.setdefault(
            (e['route'], e['model'] or 'unknown'),
            dict(route=e['route'], model=e['model'] or 'unknown', tokens=0, requests=0, cost=None),
        )
        m['tokens'] += e['tokens']
        begin = datetime.fromtimestamp(e['start'], KST).date().isoformat()
        finish = datetime.fromtimestamp(e['end'] - 0.000001, KST).date().isoformat()
        if begin == finish:
            d = daily.setdefault(begin, dict(day=begin, tokens=0, requests=0))
            d['tokens'] += e['tokens']
        else:
            unallocated.append(dict(start=e['start'], end=e['end'], tokens=e['tokens']))
        if e['session']:
            session = by_session.get(e['session'])
            if session is None:
                session = by_session[e['session']] = dict(
                    session=e['session'],
                    route=e['route'],
                    tokens=0,
                    requests=0,
                    first_ts=e['start'],
                    last_ts=e['end'],
                )
                sessions.append(session)
            session['tokens'] += e['tokens']
            session['first_ts'] = min(session['first_ts'], e['start'])
            session['last_ts'] = max(session['last_ts'], e['end'])
    return unallocated


def project_detail(
    store: Any,
    project: Any,
    now: Any,
    pricing: Any = None,
    days: int = 30,
    budget: Any = None,
    project_aliases: Any = None,
) -> dict[str, Any]:
    """One project over the last `days` KST days: models, daily use, busiest sessions,
    and this month so far with a straight-line month-end projection (and the budget
    share when a budget is given). '미분류' is the bucket of records with no project."""
    from .aliases import project_filter, safe_aliases
    from .insights import token_total
    from .pricing import estimate, rate_for
    from .reconciliation import supplements
    from .store import KST, METRICS, PROJECTION_FROM_DAY

    aliases = safe_aliases(project_aliases)
    clause, raw_names = project_filter(project, aliases)
    now = now if isinstance(now, datetime) else datetime.fromtimestamp(now, KST)
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    start = midnight - timedelta(days=days - 1)
    month_start = midnight.replace(day=1)
    sums = ','.join(f'COALESCE(SUM({k}),0) AS {k}' for k in METRICS)
    where = f' WHERE {clause} AND ts>=?'
    models, daily, month = {}, {}, dict(tokens=0, cost=0.0, priced=0)
    with store.connect() as c:
        c.execute('BEGIN')
        for r in c.execute(
            "SELECT route,model,date(ts,'unixepoch','+9 hours') AS day,"
            + sums
            + ','
            + store.rcount
            + ' FROM '
            + store.table
            + where
            + ' GROUP BY route,model,day',
            (*raw_names, min(start, month_start).timestamp()),
        ):
            row = dict(r)
            tokens = token_total(row)
            rate = rate_for(row['model'], pricing, row['day']) if pricing else None
            part = estimate(row, rate) if rate else None
            if row['day'] >= month_start.strftime('%Y-%m-%d'):
                month['tokens'] += tokens
                if part is not None:
                    month['cost'] += part
                    month['priced'] += tokens
            if row['day'] < start.strftime('%Y-%m-%d'):
                continue
            m = models.setdefault(
                (row['route'], row['model']),
                dict(route=row['route'], model=row['model'], tokens=0, requests=0, cost=None),
            )
            m['tokens'] += tokens
            m['requests'] += row['requests']
            if part is not None:
                m['cost'] = (m['cost'] or 0) + part
            d = daily.setdefault(row['day'], dict(day=row['day'], tokens=0, requests=0))
            d['tokens'] += tokens
            d['requests'] += row['requests']
        sessions_table = 'session_daily' if store.has_session_rollup(c) else 'events'
        ts_cols = 'MIN(first_ts),MAX(last_ts)' if sessions_table == 'session_daily' else 'MIN(ts),MAX(ts)'
        sessions = [
            dict(session=r[0], route=r[1], tokens=r[2], requests=r[3], first_ts=r[4], last_ts=r[5])
            for r in c.execute(
                f'SELECT session,MAX(route),SUM(uncached_input+cached_input+output+cache_creation),SUM(requests),{ts_cols} FROM {sessions_table}'
                + where
                + ' AND session IS NOT NULL GROUP BY session ORDER BY 3 DESC',
                (*raw_names, start.timestamp()),
            )
        ]
        extra, _ = supplements(c)
    unallocated = _apply_project_supplements(
        extra, project, aliases, now, start, month_start, month, models, daily, sessions
    )
    sessions = sorted(sessions, key=lambda r: (-r['tokens'], r['session']))[:10]
    elapsed = now.day
    days_in_month = ((month_start.replace(day=28) + timedelta(days=4)).replace(day=1) - month_start).days
    cost = month['cost'] if month['priced'] else None
    early = elapsed < PROJECTION_FROM_DAY
    projection = dict(
        month=month_start.strftime('%Y-%m'),
        days_elapsed=elapsed,
        days_in_month=days_in_month,
        tokens=month['tokens'],
        cost=rounded_cost(cost) if cost is not None else None,
        projected_tokens=None if early else month['tokens'] / elapsed * days_in_month,
        projected_cost=rounded_cost(cost / elapsed * days_in_month) if cost is not None and not early else None,
        projected_from_day=PROJECTION_FROM_DAY,
        priced_share=month['priced'] / month['tokens'] * 100 if month['tokens'] else None,
    )
    if budget:
        from .notify import budget_level

        _, projection['budget_ratio'] = budget_level(dict(tokens=month['tokens'], cost=cost), budget)
        projection['projected_budget_ratio'] = (
            None
            if early
            else budget_level(dict(tokens=projection['projected_tokens'], cost=projection['projected_cost']), budget)[1]
        )
        projection['budget'] = budget
    for m in models.values():
        m['cost'] = rounded_cost(m['cost']) if m['cost'] is not None else None
    return dict(
        project=project,
        aliases=sorted(n for n in raw_names if n != project),
        days=days,
        start=start.strftime('%Y-%m-%d'),
        unallocated_intervals=unallocated,
        models=sorted(models.values(), key=lambda m: -m['tokens']),
        daily=[daily[k] for k in sorted(daily)],
        sessions=sessions,
        month=projection,
    )


def _merge_group(groups: dict, key: tuple, row: Any) -> None:
    """Combine SQL partials using the same SUM/MIN/MAX as the original query."""
    from .store import METRICS

    if key not in groups:
        groups[key] = dict(row)
        return
    item = groups[key]
    for field in (*METRICS, 'requests'):
        item[field] += row[field]
    item['first_ts'] = min(item['first_ts'], row['first_ts'])
    for field in ('last_ts', 'project', 'kind', 'route'):
        if row[field] is not None and (item[field] is None or row[field] > item[field]):
            item[field] = row[field]


def _is_kst_midnight(ts: float) -> bool:
    return (ts + 32400) % 86400 == 0


def _can_use_session_rollup(cls_or_store: Any, c: Any, start: float, end: float) -> bool:
    if not (_is_kst_midnight(start) and _is_kst_midnight(end)):
        return False
    if not isinstance(cls_or_store, type) and hasattr(cls_or_store, 'has_session_rollup'):
        return bool(cls_or_store.has_session_rollup(c))
    import json

    row = c.execute("SELECT data FROM state WHERE key='session_rollup_version'").fetchone()
    return bool(row and json.loads(row[0]) == 1)


def session_window(
    cls: Any, c: Any, start: float, end: float, scope: Any, aliases: Any
) -> tuple[str, str, tuple[Any, ...]]:
    """Use the daily grain only for complete KST days. Partial edges require events."""
    scope_sql, scope_args = cls._parse_scope(scope, aliases)
    source = 'session_daily' if _can_use_session_rollup(cls, c, start, end) else 'events'
    return source, 'ts>=? AND ts<?' + scope_sql, (start, end, *scope_args)


def _session_breakdown(cls: Any, c: Any, start: float, end: float, scope: Any, aliases: Any, ids: Any = None) -> dict:
    """Build the price grains only for the requested page of session IDs."""
    from .store import METRICS

    table, where, args = session_window(cls, c, start, end, scope, aliases)
    if ids is not None:
        if not ids:
            return {}
        where += ' AND session IN (' + ','.join('?' for _ in ids) + ')'
        args = (*args, *ids)
    sums = ','.join(f'SUM({k}) AS {k}' for k in METRICS)
    ts_expr = (
        'MIN(first_ts) AS first_ts,MAX(last_ts) AS last_ts'
        if table == 'session_daily'
        else 'MIN(ts) AS first_ts,MAX(ts) AS last_ts'
    )
    sessions: dict = {}
    for row in c.execute(
        "SELECT session,model,date(ts,'unixepoch','+9 hours') AS day,"
        + cls.ACCOUNT_SQL
        + f''' AS account, MAX(route) AS route,project,MAX(agent_kind) AS kind,
            {ts_expr},SUM(requests) AS requests,'''
        + sums
        + f' FROM {table} WHERE '
        + where
        + ' AND session IS NOT NULL GROUP BY session,model,day,4,project',
        args,
    ):
        _merge_group(sessions, (row['session'], row['model'], row['day'], row['account']), row)
    return sessions


def _session_totals(groups: dict, pricing: Any, aliases: Any) -> dict:
    from .aliases import resolve_project
    from .pricing import estimate, rate_for
    from .store import METRICS

    sessions = {}
    for r in groups.values():
        proj = resolve_project(r['project'], aliases) if r['project'] and aliases else r['project']
        e = sessions.setdefault(
            r['session'],
            dict(
                session=r['session'],
                route=r['route'],
                project=proj,
                kind=r['kind'],
                first_ts=r['first_ts'],
                last_ts=r['last_ts'],
                requests=0,
                cost=None,
                accounts=[],
                **dict.fromkeys(METRICS, 0),
            ),
        )
        if r['route'] in ('claude-code', 'antigravity') and r['account'] not in e['accounts']:
            e['accounts'].append(r['account'])
        e['first_ts'] = min(e['first_ts'], r['first_ts'])
        e['last_ts'] = max(e['last_ts'], r['last_ts'])
        e['requests'] += r['requests']
        for k in METRICS:
            e[k] += r[k]
        rate = rate_for(r['model'], pricing, r['day']) if pricing else None
        if rate:
            e['cost'] = (e['cost'] or 0) + estimate(r, rate)
    for e in sessions.values():
        e['accounts'].sort()
        if e['cost'] is not None:
            e['cost'] = rounded_cost(e['cost'], 2)
    return sessions


def session_rows(
    cls,
    c: Any,
    start: Any,
    end: Any,
    pricing: Any = None,
    scope: Any = None,
    ids: Any = None,
    project_aliases: Any = None,
) -> Any:
    """Recover request-only rows, including supplemented sessions outside the top 100."""
    from .aliases import safe_aliases

    aliases = safe_aliases(project_aliases)
    groups = _session_breakdown(cls, c, start, end, scope, aliases, ids)
    return _session_totals(groups, pricing, aliases)


def sessions_and_projects(cls: Any, c: Any, start: float, end: float, pricing: Any, scope: Any, aliases: Any) -> tuple:
    from .aliases import resolve_project
    from .insights import token_total
    from .pricing import estimate, rate_for
    from .store import METRICS

    from functools import lru_cache
    from .insights import TOTAL_SQL

    table, where, args = session_window(cls, c, start, end, scope, aliases)
    # Supplemental sessions outside this shortlist are recovered by reconciliation.
    shortlist = [
        row[0]
        for row in c.execute(
            f'SELECT session FROM {table} WHERE {where} AND session IS NOT NULL GROUP BY session ORDER BY SUM({TOTAL_SQL}) DESC, session LIMIT 100',
            args,
        )
    ]
    session_count, sessionless = c.execute(
        f'SELECT COUNT(DISTINCT session),COALESCE(SUM(requests) FILTER(WHERE session IS NULL),0) FROM {table} WHERE {where}',
        args,
    ).fetchone()
    sessions = session_rows(cls, c, start, end, pricing, scope, shortlist, aliases)
    top = [sessions[key] for key in shortlist]

    # Count a session crossing two raw names once under their shared alias.
    project_sql = "COALESCE(NULLIF(project,''),'미분류')"
    if aliases:
        c.create_function('visible_project', 1, lambda raw: resolve_project(raw, aliases), deterministic=True)
        project_sql = 'visible_project(project)'
    counts = dict(
        c.execute(f'SELECT {project_sql},COUNT(DISTINCT session) FROM {table} WHERE {where} GROUP BY 1', args)
    )
    latest = 'last_ts' if table == 'session_daily' else 'ts'
    sums = ','.join(f'SUM({k}) AS {k}' for k in (*METRICS, 'requests'))
    projects = {}

    @lru_cache(maxsize=2048)
    def daily_rate(model: str, day: str) -> Any:
        return rate_for(model, pricing, day) if pricing else None

    for row in c.execute(
        f"""SELECT project,model,{price_band_sql(c, pricing)} AS day,MAX({latest}) AS last_ts,{sums}
                              FROM {table} WHERE {where} GROUP BY project,model,day ORDER BY project,model,day""",
        args,
    ):
        r = dict(row)
        label = resolve_project(r['project'], aliases)
        item = projects.setdefault(
            label,
            dict(
                project=label,
                sessions=counts[label],
                last_ts=r['last_ts'],
                requests=0,
                cost=None,
                **dict.fromkeys(METRICS, 0),
            ),
        )
        item['last_ts'] = max(item['last_ts'], r['last_ts'])
        for field in (*METRICS, 'requests'):
            item[field] += r[field]
        rate = daily_rate(r['model'], r['day'])
        if rate:
            item['cost'] = (item['cost'] or 0) + estimate(r, rate)
    for item in projects.values():
        if item['cost'] is not None:
            item['cost'] = rounded_cost(item['cost'], 2)
    return top, session_count, sessionless, sorted(projects.values(), key=token_total, reverse=True)


def _build_session_models(
    model_day: dict[tuple[str, str, str], dict[str, Any]], pricing: Any
) -> tuple[list[dict[str, Any]], float, bool]:
    from .pricing import estimate, rate_for
    from .store import METRICS

    models: list[dict[str, Any]] = []
    by_key: dict[tuple[str, str], dict[str, Any]] = {}
    cost, rated = 0.0, False
    for row in model_day.values():
        rate = rate_for(row['model'], pricing, row['day']) if pricing else None
        part = estimate(row, rate) if rate else None
        mkey = (row['route'], row['model'])
        entry = by_key.get(mkey)
        if entry is None:
            entry = dict(
                route=row['route'],
                model=row['model'],
                first_ts=row['first_ts'],
                last_ts=row['last_ts'],
                requests=0,
                cost=None,
                **dict.fromkeys(METRICS, 0),
            )
            models.append(entry)
            by_key[mkey] = entry
        entry['first_ts'] = min(entry['first_ts'], row['first_ts'])
        entry['last_ts'] = max(entry['last_ts'], row['last_ts'])
        entry['requests'] += row['requests']
        for k in METRICS:
            entry[k] += row[k]
        if part is not None:
            entry['cost'] = (entry['cost'] or 0.0) + part
            cost += part
            rated = True
    return models, cost, rated


def _build_session_hours_and_efforts(
    hour_buckets: dict[int, list[int]], effort_day: dict[tuple[str, str, Any, Any, str], dict[str, Any]], pricing: Any
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    from .insights import token_total
    from .pricing import estimate, rate_for

    hours, cache_hours = [], []
    for hr in sorted(hour_buckets):
        reqs, uncached, cached, output_t, cache_create = hour_buckets[hr]
        hour_ts = hr * 3600
        tok = uncached + cached + output_t + cache_create
        inp = uncached + cached + cache_create
        hours.append(dict(hour=hour_ts, requests=reqs, tokens=tok))
        cache_hours.append(
            dict(
                hour=hour_ts,
                requests=reqs,
                tokens=tok,
                uncached_input=uncached,
                cached_input=cached,
                cache_creation=cache_create,
                output=output_t,
                cache_share=round(cached / inp * 100, 2) if inp else None,
                avg_context=round(inp / reqs) if reqs else None,
            )
        )
    efforts_map: dict[tuple[Any, ...], dict[str, Any]] = {}
    for row in effort_day.values():
        ekey = (row['route'], row['model'], row['effort'], row['speed'])
        entry = efforts_map.setdefault(
            ekey,
            dict(
                route=row['route'],
                model=row['model'],
                effort=row['effort'],
                speed=row['speed'],
                requests=0,
                tokens=0,
                output=0,
                reasoning=0,
                cost=None,
            ),
        )
        entry['requests'] += row['requests']
        entry['tokens'] += token_total(row)
        entry['output'] += row['output']
        entry['reasoning'] += row['reasoning']
        rate = rate_for(row['model'], pricing, row['day']) if pricing else None
        if rate:
            entry['cost'] = (entry['cost'] or 0.0) + estimate(row, rate)
    efforts = sorted(
        ({**e, 'cost': rounded_cost(e['cost']) if e['cost'] is not None else None} for e in efforts_map.values()),
        key=lambda e: (-e['tokens'], e['route'], e['model'], e['effort'] or '', e['speed'] or ''),
    )
    return hours, cache_hours, efforts


def _build_session_tree(raw_events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    parent_lookup = {ev['id']: (ev['agent_kind'] or 'main', ev['route'], ev['model']) for ev in raw_events}
    roots: dict[tuple[Any, ...], dict[str, Any]] = {}
    children_by_parent: dict[tuple[Any, ...], dict[tuple[Any, ...], dict[str, Any]]] = {}
    fields = ('requests', 'advisor_calls', 'uncached_input', 'cached_input', 'cache_creation', 'output', 'reasoning')
    for ev in raw_events:
        pid = ev['parent_id']
        nkey = (ev['agent_kind'] or ('advisor' if pid else 'main'), ev['route'], ev['model'])
        bucket_map = children_by_parent.setdefault(parent_lookup[pid], {}) if pid and pid in parent_lookup else roots
        node = bucket_map.setdefault(
            nkey, dict(kind=nkey[0], route=nkey[1], model=nkey[2], tokens=0, **dict.fromkeys(fields, 0))
        )
        for f in fields:
            node[f] += ev[f] or 0
        node['tokens'] += (
            (ev['uncached_input'] or 0) + (ev['cached_input'] or 0) + (ev['output'] or 0) + (ev['cache_creation'] or 0)
        )

    def _finish(node: Any, kids: Any = ()) -> dict[str, Any]:
        inp = node['uncached_input'] + node['cached_input'] + node['cache_creation']
        return dict(
            kind=node['kind'],
            route=node['route'],
            model=node['model'],
            requests=node['requests'],
            advisor_calls=node['advisor_calls'],
            tokens=node['tokens'],
            output=node['output'],
            reasoning=node['reasoning'],
            cache_share=round(node['cached_input'] / inp * 100, 2) if inp else None,
            children=list(kids),
        )

    return [
        _finish(
            rnode,
            [
                _finish(cn)
                for _, cn in sorted(children_by_parent.get(rkey, {}).items(), key=lambda kv: (-kv[1]['tokens'], kv[0]))
            ],
        )
        for rkey, rnode in sorted(roots.items(), key=lambda kv: (-kv[1]['tokens'], kv[0]))
    ]


def _build_session_views(
    raw_events: list[dict[str, Any]], pricing: Any
) -> tuple[
    list[dict[str, Any]],
    float,
    bool,
    Any,
    Any,
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
]:
    """Build models, meta, hourly cache series, effort breakdown, and call tree in a single pass."""
    from .store import KST, METRICS

    model_day: dict[tuple[str, str, str], dict[str, Any]] = {}
    hour_buckets: dict[int, list[int]] = {}
    effort_day: dict[tuple[str, str, Any, Any, str], dict[str, Any]] = {}
    project: Any = None
    kind: Any = None

    for ev in raw_events:
        ts = ev['ts']
        day = datetime.fromtimestamp(ts, KST).strftime('%Y-%m-%d')
        reqs = ev['requests'] or 0
        if ev['project'] is not None and (project is None or ev['project'] > project):
            project = ev['project']
        if ev['agent_kind'] is not None and (kind is None or ev['agent_kind'] > kind):
            kind = ev['agent_kind']

        md = model_day.setdefault(
            (ev['route'], ev['model'], day),
            dict(
                route=ev['route'],
                model=ev['model'],
                day=day,
                first_ts=ts,
                last_ts=ts,
                requests=0,
                **dict.fromkeys(METRICS, 0),
            ),
        )
        md['first_ts'] = min(md['first_ts'], ts)
        md['last_ts'] = max(md['last_ts'], ts)
        md['requests'] += reqs
        for k in METRICS:
            md[k] += ev[k] or 0

        hb = hour_buckets.setdefault(int(ts / 3600), [0, 0, 0, 0, 0])
        hb[0] += reqs
        hb[1] += ev['uncached_input'] or 0
        hb[2] += ev['cached_input'] or 0
        hb[3] += ev['output'] or 0
        hb[4] += ev['cache_creation'] or 0

        ed = effort_day.setdefault(
            (ev['route'], ev['model'], ev['effort'], ev['speed'], day),
            dict(
                route=ev['route'],
                model=ev['model'],
                effort=ev['effort'],
                speed=ev['speed'],
                day=day,
                requests=0,
                **dict.fromkeys(METRICS, 0),
            ),
        )
        ed['requests'] += reqs
        for k in METRICS:
            ed[k] += ev[k] or 0

    models, cost, rated = _build_session_models(model_day, pricing)
    hours, cache_hours, efforts = _build_session_hours_and_efforts(hour_buckets, effort_day, pricing)
    tree = _build_session_tree(raw_events)
    return models, cost, rated, project, kind, hours, cache_hours, efforts, tree


def session_detail(store: Any, session: Any, pricing: Any = None) -> Any:
    """One session's models, hourly activity and cache share; no message content exists here."""
    from .insights import token_total
    from .reconciliation import add, supplements
    from .store import METRICS

    cols = ','.join(METRICS)
    with store.connect() as c:
        c.execute('BEGIN')
        raw_events = [
            dict(r)
            for r in c.execute(
                f'SELECT id,parent_id,ts,route,model,project,agent_kind,effort,speed,requests,{cols} '
                'FROM events WHERE session=? ORDER BY ts,id',
                (session,),
            )
        ]
        has_evidence = (
            c.execute('SELECT 1 FROM usage_evidence WHERE session=? LIMIT 1', (session,)).fetchone() is not None
        )
        if not raw_events:
            if not has_evidence:
                return dict(session=session, models=[], hours=[], cache_hours=[], efforts=[], tree=[])
            evidence = c.execute(
                'SELECT * FROM usage_evidence WHERE session=? ORDER BY end DESC LIMIT 1', (session,)
            ).fetchone()
            models = [
                dict(
                    route=evidence['route'],
                    model=evidence['model'] or 'unknown',
                    first_ts=evidence['start'],
                    last_ts=evidence['end'],
                    requests=0,
                    cost=None,
                    **dict.fromkeys(METRICS, 0),
                )
            ]
            cost, rated, project, kind = 0.0, False, None, None
            hours, cache_hours, efforts, tree = [], [], [], []
        else:
            models, cost, rated, project, kind, hours, cache_hours, efforts, tree = _build_session_views(
                raw_events, pricing
            )
        extra, _ = supplements(c) if has_evidence else ([], [])
    totals = {k: sum(m[k] for m in models) for k in METRICS}
    for m in models:
        m['cost'] = rounded_cost(m['cost']) if m['cost'] is not None else None
    data = dict(
        session=session,
        project=project,
        kind=kind,
        first_ts=min(m['first_ts'] for m in models),
        last_ts=max(m['last_ts'] for m in models),
        requests=sum(m['requests'] for m in models),
        totals=totals,
        cache_share=None,
        cost=rounded_cost(cost) if rated else None,
        models=sorted(models, key=lambda m: -token_total(m)),
        hours=hours,
        cache_hours=cache_hours,
        efforts=efforts,
        tree=tree,
        unallocated_intervals=[],
    )
    for e in extra:
        if e['session'] != session:
            continue
        add(data['totals'], e)
        model_entry: dict[str, Any] | None = next(
            (item for item in data['models'] if item['route'] == e['route'] and item['model'] == e['model']), None
        )
        if model_entry is None:
            model_entry = dict(
                route=e['route'],
                model=e['model'] or 'unknown',
                requests=0,
                cost=None,
                first_ts=e['start'],
                last_ts=e['end'],
                **dict.fromkeys(METRICS, 0),
            )
            data['models'].append(model_entry)
        add(model_entry, e)
        lo, hi = int(e['start'] // 3600) * 3600, int((e['end'] - 0.000001) // 3600) * 3600
        if lo == hi:
            hour_entry: dict[str, Any] | None = next((item for item in hours if item['hour'] == lo), None)
            if hour_entry is None:
                hour_entry = dict(hour=lo, requests=0, tokens=0)
                hours.append(hour_entry)
            hour_entry['tokens'] += e['tokens']
        else:
            data['unallocated_intervals'].append(dict(start=e['start'], end=e['end'], tokens=e['tokens']))
    data['models'].sort(key=lambda m: -token_total(m))
    hours.sort(key=lambda h: h['hour'])
    inputs = sum(data['totals'][k] for k in ('uncached_input', 'cached_input', 'cache_creation'))
    data['cache_share'] = data['totals']['cached_input'] / inputs * 100 if inputs else None
    return data


def storage_row(store: Any, checked: Any = None) -> dict[str, Any]:
    """Database, WAL and backup sizes, so growth is visible before it is a problem."""
    from .backup import list_backups

    def size(path: Any) -> int:
        try:
            return Path(path).stat().st_size
        except OSError:
            return 0

    database = size(store.path)
    wal = size(store.path + '-wal')
    backups = list_backups(Path(store.path).parent / 'backups')
    kept = sum(size(p) for p in backups)
    return dict(
        name='데이터베이스',
        checked=checked,
        status='ok',
        detail=f'DB {database / 1e6:.0f}MB · WAL {wal / 1e6:.0f}MB · 백업 {len(backups)}개 {kept / 1e6:.0f}MB',
    )


def _verify_source_row(verify: Any, now_ts: Any, stale: Any) -> dict[str, Any]:
    if not verify:
        return dict(name='원본 대조', checked=None, status='unavailable', detail='아직 실행되지 않음')
    from .verify import VERIFY_FORMAT, partial

    if 'format' in verify and verify['format'] != VERIFY_FORMAT:
        return dict(
            name='원본 대조', checked=verify.get('ts'), status='unavailable', detail='이전 형식의 결과 · 다음 대조 대기'
        )

    bad = not verify.get('ok')
    sections = ('antigravity', 'devin', 'codex_original', 'claude', 'opencode', 'aside')
    misses = sum((verify.get(s) or {}).get('missing_events', 0) for s in sections)
    mismatch = verify.get('codex', {}).get('mismatches', 0) + sum(
        (verify.get(s) or {}).get('mismatched_events', 0) for s in sections
    )
    errors = sum(
        (verify.get(s) or {}).get(k, 0)
        for s in sections
        for k in ('source_errors', 'source_conflicts', 'alias_errors', 'output_split_errors')
    )
    incomplete = partial(verify)
    status = (
        'error'
        if bad
        else 'stale'
        if now_ts - verify.get('ts', 0) > 86400 + stale
        else 'partial'
        if incomplete
        else 'ok'
    )
    rollup_note = (
        ' · 시간별 집계가 원본과 달라 다시 계산함' if (verify.get('rollup') or {}).get('matches') is False else ''
    )
    detail = verify.get('error') or (
        f'누락 {misses}건 · 불일치 {mismatch}건 · 오류 {errors}건{rollup_note}'
        if bad
        else '확인 가능한 원본과 일치 · 미수집·해석 불가·과거 원본 부족 또는 세부값 상충이 있어 일부만 확인됨'
        if incomplete
        else '원본과 일치'
    )
    if incomplete and not bad:
        for field, label, unit in (
            ('unavailable_sources', '원본 부재', '곳'),
            ('pending_files', '수집 대기 파일', '개'),
            ('pending_records', '수집 대기 기록', '건'),
            ('unreadable_records', '해석 불가', '건'),
            ('retained_without_current_source', '원본 없는 보관 기록', '건'),
        ):
            count = sum((verify.get(s) or {}).get(field, 0) for s in sections)
            if count:
                detail += f' · {label} {count:,}{unit}'
    return dict(name='원본 대조', checked=verify.get('ts'), status=status, detail=detail)


def live_sources(store: Any, c: Any, now_ts: Any) -> Any:
    """Source freshness and availability change with wall time, so they are
    computed on every call instead of being cached with the body."""
    from .store import ONE_TIME_SOURCES, STATUS_LINE_SOURCES

    health = dict(c.execute('SELECT name,last_success FROM source_health').fetchall())
    sources = [dict(r, last_success=health.get(r['name'])) for r in c.execute('SELECT * FROM sources ORDER BY name')]
    stale = store.thresholds['stale_seconds']
    collector = store.state(c, 'collector', {})
    sources.append(
        dict(
            name='수집기',
            checked=collector.get('checked'),
            status='ok'
            if collector.get('checked') and now_ts - collector['checked'] <= stale
            else 'stale'
            if collector.get('checked')
            else 'unavailable',
            detail=collector.get('status') or '기록 없음',
        )
    )
    backup = store.state(c, 'backup', {})
    if backup:
        fresh = now_ts - backup.get('ts', 0) <= 86400 + stale
        warning = ' · 게시 후 정리 확인 필요' if backup.get('cleanup_error') else ''
        sources.append(
            dict(
                name='일일 백업',
                checked=backup.get('ts'),
                status='error' if not backup.get('ok') else 'stale' if not fresh else 'partial' if warning else 'ok',
                detail=backup.get('error')
                or f"{backup.get('file', '')} · {backup.get('size', 0) / 1e6:.0f}MB{warning}",
            )
        )
    else:
        sources.append(dict(name='일일 백업', checked=None, status='unavailable', detail='아직 실행되지 않음'))
    sources.append(_verify_source_row(store.state(c, 'verify', {}), now_ts, stale))
    sources.append(store.storage_row(store.state(c, 'last_local')))
    ops_rows = {'수집기', '일일 백업', '원본 대조', '데이터베이스'}
    for source in sources:
        name = source.get('name') or ''
        if name in ops_rows or name in ONE_TIME_SOURCES:
            continue
        source_stale = max(1800, stale) if name.split(':')[0] in ('claude-credits', 'claude-resets') else stale
        if name == 'codex-consumption-daily':
            source_stale = max(source_stale, 7200)
        elif name in ('codex-activity', 'codex-consumption-threads'):
            source_stale = max(source_stale, 1800)
        if source['status'] == 'ok' and now_ts - source['checked'] > source_stale:
            source['status'] = 'stale'
        if (
            (name in STATUS_LINE_SOURCES or name.startswith(('claude-code:', 'antigravity:')))
            and source['status'] == 'stale'
            and source.get('checked')
            and now_ts - source['checked'] > 86400
        ):
            source.update(
                status='idle',
                detail=' · '.join(
                    filter(
                        None,
                        [
                            source.get('detail'),
                            '최근 24시간 상태줄 수신 없음 · 터미널(TUI) 실행 중에만 수신 · 한도는 계정/앱 조회로 표시',
                        ],
                    )
                ),
            )
    from .record_health import mark_inputs

    mark_inputs(store, c, sources)
    return sources


def usage_live(store: Any, c: Any, rows: Any, now: Any) -> tuple[Any, Any]:
    now_ts = now.timestamp()
    sources = live_sources(store, c, now_ts)
    unavailable_routes = [
        dict(route=source['name'].removesuffix('-records'), detail=source['detail'])
        for source in sources
        if source['name'].endswith('-records')
        and source['status'] == 'unavailable'
        and not any(row['route'] == source['name'].removesuffix('-records') for row in rows)
    ]
    observation = next((s for s in sources if s['name'] == 'antigravity-tokens'), None)
    for gap in unavailable_routes:
        if gap['route'] == 'antigravity' and observation and observation['status'] == 'partial':
            gap.update(
                observed=True,
                observation_checked=observation['checked'],
                observation_stale=now_ts - observation['checked'] > store.thresholds['stale_seconds'],
            )
    return sources, unavailable_routes
