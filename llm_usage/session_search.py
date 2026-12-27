"""Search the complete scoped session set. Only the displayed page needs full price details."""

from collections import defaultdict
from datetime import datetime
from functools import lru_cache
from typing import Any

from .aliases import resolve_project, safe_aliases
from .insights import TOTAL_SQL
from .pricing import estimate, rate_for
from .reconciliation import add, matches, supplements
from .store import TOKENS, Store
from .store_ops import session_window

PAGE_SIZE = 50
SORTS = {
    'tokens': f'SUM({TOTAL_SQL})',
    'requests': 'SUM(requests)',
    'last_ts': 'MAX(ts)',
    'cost': """SUM(session_cost(model,date(ts,'unixepoch','+9 hours'),uncached_input,cached_input,output,cache_creation,cache_creation_5m,cache_creation_1h))""",
}
ROUTES = {
    'codex': 'OpenAI / Codex',
    'claude-code': 'Anthropic / Claude Code',
    'antigravity': 'Google / Antigravity',
    'devin': 'Cognition / Devin',
    'opencode-go': 'OpenCode Go',
}


def _timestamp(value: str) -> float:
    moment = datetime.fromisoformat(value)
    if moment.tzinfo is None:
        raise ValueError('missing timezone')
    return moment.timestamp()


def _functions(c: Any, query: str, kind: str, aliases: Any, pricing: Any) -> Any:
    @lru_cache(maxsize=2048)
    def rate(model: str, day: str) -> Any:
        return rate_for(model, pricing, day) if pricing else None

    def cost(model: str, day: str, *values: int) -> float | None:
        prices = rate(model, day)
        fields = (*TOKENS[:4], 'cache_creation_5m', 'cache_creation_1h')
        return estimate(dict(zip(fields, values, strict=True)), prices) if prices else None

    def includes(sid: str, project: Any, route: str, role: Any) -> bool:
        if kind and (role or 'main') != kind:
            return False
        return not query or any(
            query in label.casefold()
            for label in (sid, resolve_project(project, aliases), project or '', route, ROUTES.get(route, ''))
        )

    c.create_function('session_match', 4, includes, deterministic=True)
    c.create_function('session_cost', 8, cost, deterministic=True)
    return includes


def _page_rows(
    store: Store, c: Any, start: float, end: float, scope: Any, aliases: Any, pricing: Any, ids: list[str], extras: Any
) -> list[dict[str, Any]]:
    rows = store.session_rows(c, start, end, pricing, scope, ids, project_aliases=aliases)
    output = []
    for sid in ids:
        row = rows.get(sid)
        for item in extras.get(sid, ()):
            if row is None:
                row = dict(
                    session=sid,
                    route=item['route'],
                    project=resolve_project(item['project'], aliases),
                    kind='unattributed',
                    requests=0,
                    cost=None,
                    first_ts=item['start'],
                    last_ts=item['end'],
                    **dict.fromkeys(TOKENS, 0),
                )
            add(row, item)
            if item['route'] == 'claude-code':
                row['accounts'] = sorted(set(row.get('accounts') or []) | {item.get('account') or 'claude-code'})
        if row is not None:
            output.append(row)
    return output


def _candidates(
    store: Store, c: Any, span: tuple[float, float], scope: Any, aliases: Any, pricing: Any, options: Any, sort: str
) -> tuple[dict, dict]:
    query = options.get('q', '').strip().casefold()
    kind = options.get('kind', '')
    if len(query) > 200 or kind not in ('', 'main', 'sub', 'fork', 'advisor', 'unattributed'):
        raise ValueError('bad session filter')
    start, end = span
    table, where, args = session_window(store, c, start, end, scope, aliases)
    score = 'MAX(last_ts)' if sort == 'last_ts' and table == 'session_daily' else SORTS[sort]
    includes = _functions(c, query, kind, aliases, pricing)
    match = 'MAX(session_match(session,project,route,agent_kind))' if query or kind else '1'
    # Match at session level so an ID crossing projects retains the totals of the selected scope.
    sql = f'SELECT session,{score},{match} FROM {table} WHERE {where} AND session IS NOT NULL GROUP BY session'
    ranks = {sid: (value, found) for sid, value, found in c.execute(sql, args)}
    extras: dict[str, list] = defaultdict(list)
    for row in supplements(c)[0]:
        sid = row['session']
        if not sid or not start <= row['start'] <= row['end'] <= end or not matches(row, scope, aliases):
            continue
        extras[sid].append(row)
        value, found = ranks.get(sid, ({'last_ts': row['end'], 'cost': None}.get(sort, 0), False))
        if sort == 'tokens':
            value += row['tokens']
        ranks[sid] = (value, found or includes(sid, row['project'], row['route'], 'unattributed'))
    return ranks, extras


def page(store: Store, options: Any, pricing: Any, project_aliases: Any) -> dict[str, Any]:
    start = _timestamp(options.get('start', ''))
    end = _timestamp(options.get('end_exclusive', ''))
    direction = options.get('dir', 'desc')
    sort = options.get('sort', 'tokens')
    index = int(options.get('page', '1'))
    if end <= start or direction not in ('asc', 'desc') or sort not in SORTS or index < 1:
        raise ValueError('bad session page')
    scope = options.get('scope') or None
    aliases = safe_aliases(project_aliases)
    with store.connect() as c:
        c.execute('BEGIN')
        ranks, extras = _candidates(store, c, (start, end), scope, aliases, pricing, options, sort)
        ids = [sid for sid, (_, found) in ranks.items() if found]
        sign = 1 if direction == 'asc' else -1
        # The local preview and full-history search both sort unknown costs below a real zero.
        ids.sort(key=lambda sid: (sign * (-1 if ranks[sid][0] is None else ranks[sid][0]), sid))
        offset = (index - 1) * PAGE_SIZE
        rows = _page_rows(store, c, start, end, scope, aliases, pricing, ids[offset : offset + PAGE_SIZE], extras)
        return dict(
            items=rows,
            matched=len(ids),
            total=len(ranks),
            page=index,
            page_size=PAGE_SIZE,
            collected_at=store.state(c, 'last_local'),
        )
