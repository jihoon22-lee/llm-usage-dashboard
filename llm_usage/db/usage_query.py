"""Usage aggregation, period comparison, reconciliation overlay, and cache management."""

from typing import Any, TYPE_CHECKING, ClassVar

from datetime import datetime, timedelta, UTC
import json
import math
import re
import time

from ..pricing import price_band_sql, rounded_cost
from ..antigravity_accounts import is_antigravity
from ..claude_accounts import is_claude
from .schema import (
    ACCOUNT_SQL,
    BUCKET_SQL,
    KST,
    METRICS,
    NAMED_EFFORT_ROUTES,
    PROJECTION_FROM_DAY,
    SERIES_KEYS,
    _EFFORT_SUFFIX,
    calendar_buckets,
    route_events,
    stamp,
)


class UsageMixin:
    if TYPE_CHECKING:
        table: str
        rcount: str
        _memo_cache: Any
        _usage_lock: Any
        _usage_cache: Any
        _origin_cache: Any
        _lifetime_cache: Any
        _options_cache: Any
        _prior_cache: Any

        def connect(self) -> Any: ...
        def read_snapshot(self, connection: Any = None) -> Any: ...
        def state(self, c: Any, key: Any, default: Any = None) -> Any: ...
        def save_state(self, c: Any, key: Any, value: Any) -> Any: ...
        def data_version(self, c: Any) -> Any: ...

    # Subscription accounts: one per route, Claude Code and Antigravity split by account (pending = original).
    ACCOUNT_SQL: ClassVar[str] = ACCOUNT_SQL
    GROUPS: ClassVar[dict[str, str]] = {
        'provider': 'provider',
        'route': 'route',
        'model': 'model',
        'project': "COALESCE(project,'미분류')",
        'agent': "COALESCE(agent_kind,'미분류')",
        'account': ACCOUNT_SQL,
        'effort': "COALESCE(effort,'미기록')",
    }
    SCOPE_KINDS: ClassVar[dict[str, str]] = {
        'route': 'route',
        'provider': 'provider',
        'model': 'model',
        'project': "COALESCE(project,'미분류')",
        'account': ACCOUNT_SQL,
    }
    COMPARE_SHIFTS: ClassVar[dict[str, int]] = {'week': 7, 'month': 28}
    COMPARE_LABELS: ClassVar[dict[str, str]] = {
        'previous': '직전 동일 기간',
        'week': '7일 전 동일 구간',
        'month': '28일 전 동일 구간',
    }

    def _remember(self, cache: Any, key: Any, query: Any) -> Any:
        with self._usage_lock:
            if key in cache:
                cache.move_to_end(key)
                return cache[key].copy()
        result = query()
        with self._usage_lock:
            cache[key] = result.copy()
            if len(cache) > 16:
                cache.popitem(last=False)
        return result

    def _lifetime(self, c: Any, sums: str, sql: str, args: Any) -> dict[str, Any]:
        rev = (self.state(c, 'event_revision'), self.state(c, 'data_version'))
        return self._remember(
            self._lifetime_cache,
            (rev, self.table, sql, tuple(args)),
            lambda: dict(
                c.execute(
                    'SELECT ' + sums + ',' + self.rcount + ' FROM ' + self.table + ' WHERE 1=1' + sql, args
                ).fetchone()
            ),
        )

    def _period_free(
        self, c: Any, lifetime: Any, midnight: Any, pricing: Any, sums: Any, scope_sql: str = '', scope_args: Any = ()
    ) -> tuple[Any, Any, Any, Any]:
        """Lifetime cost and the 26-week calendar ignore the selected period.

        A completed scan with no event changes keeps these calculations valid.
        """
        key = (
            tuple(lifetime.values()),
            self.state(c, 'event_revision'),
            midnight.date().isoformat(),
            json.dumps(pricing, sort_keys=True) if pricing else None,
            scope_sql + repr(scope_args),
            self.state(c, 'data_version') or 0,
        )
        with self._usage_lock:
            memo = self._memo_cache.get(key)
            if memo is not None:
                self._memo_cache.move_to_end(key)
        if memo is None:
            from ..insights import token_total
            from ..pricing import estimate, rate_for

            month = None
            if pricing:
                month_start = midnight.replace(day=1)
                days_in_month = ((month_start.replace(day=28) + timedelta(days=4)).replace(day=1) - month_start).days
                by_route = {}
                for r in c.execute(
                    "SELECT route,model,date(ts,'unixepoch','+9 hours') AS day,"
                    + sums
                    + ' FROM '
                    + self.table
                    + ' WHERE ts>=?'
                    + scope_sql
                    + ' GROUP BY route,model,day',
                    (month_start.timestamp(), *scope_args),
                ):
                    rate = rate_for(r['model'], pricing, r['day'])
                    if rate:
                        by_route[r['route']] = by_route.get(r['route'], 0) + estimate(dict(r), rate)
                if by_route:
                    month_total = sum(by_route.values())
                    elapsed = max(1, midnight.day)
                    month = dict(
                        days_elapsed=elapsed,
                        days_in_month=days_in_month,
                        cost_by_route={r: rounded_cost(v) for r, v in sorted(by_route.items())},
                        total=rounded_cost(month_total),
                        projected=rounded_cost(month_total / elapsed * days_in_month)
                        if elapsed >= PROJECTION_FROM_DAY
                        else None,
                        projected_from_day=PROJECTION_FROM_DAY,
                    )
            cal = {}
            for r in c.execute(
                "SELECT date(ts,'unixepoch','+9 hours') AS day,model,"
                + sums
                + ','
                + self.rcount
                + ' FROM '
                + self.table
                + ' WHERE ts>=?'
                + scope_sql
                + ' GROUP BY day,model',
                ((midnight - timedelta(days=181)).timestamp(), *scope_args),
            ):
                e = cal.setdefault(r['day'], dict(day=r['day'], tokens=0, requests=0, cost=0.0, rated=False))
                e['tokens'] += r['uncached_input'] + r['cached_input'] + r['output'] + r['cache_creation']
                e['requests'] += r['requests']
                if pricing:
                    rate = rate_for(r['model'], pricing, r['day'])
                    if rate:
                        e['cost'] += estimate(dict(r), rate)
                        e['rated'] = True
            calendar = [
                dict(
                    day=e['day'],
                    tokens=e['tokens'],
                    requests=e['requests'],
                    cost=rounded_cost(e['cost']) if e['rated'] else None,
                )
                for _, e in sorted(cal.items())
            ]
            cost: float = 0.0
            priced = 0
            if pricing:
                for r in c.execute(
                    "SELECT model,date(ts,'unixepoch','+9 hours') AS day,"
                    + sums
                    + ' FROM '
                    + self.table
                    + ' WHERE 1=1'
                    + scope_sql
                    + ' GROUP BY model,day',
                    scope_args,
                ):
                    rate = rate_for(r['model'], pricing, r['day'])
                    if rate:
                        cost += estimate(dict(r), rate)
                        priced += token_total(dict(r))
            memo = dict(calendar=calendar, cost=cost, priced=priced, month=month)
            with self._usage_lock:
                self._memo_cache[key] = memo
                self._memo_cache.move_to_end(key)
                while len(self._memo_cache) > 8:
                    self._memo_cache.popitem(last=False)
        return (
            [dict(day) for day in memo['calendar']],
            memo['cost'],
            memo['priced'],
            memo['month'] and dict(memo['month']),
        )

    def account_tokens(self, c: Any, route: Any, buckets: Any, checked: Any) -> None:
        """Store the account's daily totals; a running day's bucket keeps growing."""
        namespace = self.account_namespace(c, route)
        changed = False
        for b in buckets:
            if not isinstance(b, dict):
                continue
            day, tokens = b.get('startDate'), b.get('tokens')
            if (
                not isinstance(day, str)
                or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', day)
                or type(tokens) is not int
                or tokens < 0
            ):
                continue
            try:
                datetime.strptime(day, '%Y-%m-%d')
            except ValueError:
                continue
            row = c.execute(
                'SELECT tokens FROM account_token_buckets WHERE route=? AND namespace=? AND day=?',
                (route, namespace, day),
            ).fetchone()
            if row and row[0] == tokens:
                continue
            c.execute(
                'INSERT OR REPLACE INTO account_token_buckets VALUES (?,?,?,?,?)',
                (route, day, tokens, checked, namespace),
            )
            changed = True
        if changed:
            self.bump_data_version(c)
        self.save_state(c, 'account_tokens_checked:' + route + ':' + namespace, checked)

    @staticmethod
    def account_namespace(c: Any, route: Any) -> Any:
        from ..resources import account

        owner = account(c, route)
        return (owner['account_key'] or 'epoch:' + owner['epoch']) if owner else ''

    def account_gap(self, c: Any, route: Any, now: Any, days: int = 14) -> dict[str, Any] | None:
        """Account total minus the locally recorded tokens of the same route, per UTC
        day. Computed when read, so it shrinks as local collection catches up. Only
        the plain route counts: codex:<provider> traffic is not on this account."""
        since = (datetime.fromtimestamp(now, UTC) - timedelta(days=days - 1)).strftime('%Y-%m-%d')
        rows = c.execute(
            'SELECT day,tokens FROM account_token_buckets WHERE route=? AND namespace=? AND day>=? ORDER BY day',
            (route, self.account_namespace(c, route), since),
        ).fetchall()
        if not rows:
            return None
        from ..codex_usage import account_filter

        account_sql, account_args = (
            account_filter(self.account_namespace(c, route)) if route == 'codex' else ('1=1', ())
        )
        local = dict(
            c.execute(
                "SELECT date(ts,'unixepoch') AS day,SUM(uncached_input+cached_input+output+cache_creation) FROM usage_hourly"
                ' WHERE route=? AND ts>=? AND ' + account_sql + ' GROUP BY day',
                (route, stamp(since + 'T00:00:00Z'), *account_args),
            )
        )
        out = []
        for day, tokens in rows:
            mine = local.get(day, 0)
            out.append(dict(day=day, account=tokens, local=mine, gap=max(0, tokens - mine), over=max(0, mine - tokens)))
        return dict(
            route=route,
            days=out,
            total_gap=sum(d['gap'] for d in out),
            checked=self.state(c, 'account_tokens_checked:' + route + ':' + self.account_namespace(c, route)),
        )

    def bump_data_version(self, c: Any) -> None:
        """Relabel/attribute writes keep every token sum, so they bump a version."""
        self.save_state(c, 'data_version', (self.state(c, 'data_version') or 0) + 1)

    def _usage_get(self, key: Any) -> Any:
        with self._usage_lock:
            cache = self._usage_cache
            if key in cache:
                cache.move_to_end(key)
            return cache.get(key)

    USAGE_CACHE_LIMIT: ClassVar[int] = 24

    def _usage_put(self, key: Any, body: Any) -> None:
        with self._usage_lock:
            cache = self._usage_cache
            cache[key] = body
            while len(cache) > self.USAGE_CACHE_LIMIT:
                cache.popitem(last=False)

    def _origin_tokens_cached(
        self, c: Any, a: float, b: float, scope: Any, aliases: Any, recorded: Any, sig: tuple[Any, ...]
    ) -> dict[str, int]:
        from ..reconciliation import _query_origin_tokens

        key = (a, b, scope, json.dumps(aliases, sort_keys=True) if aliases else None, *sig)
        with self._usage_lock:
            hit = self._origin_cache.get(key)
            if hit is not None:
                self._origin_cache.move_to_end(key)
                return dict(hit)
        result = _query_origin_tokens(c, a, b, scope, aliases, recorded)
        with self._usage_lock:
            self._origin_cache[key] = dict(result)
            self._origin_cache.move_to_end(key)
            while len(self._origin_cache) > 32:
                self._origin_cache.popitem(last=False)
        return result

    @classmethod
    def _parse_scope(cls, scope: Any, aliases: Any) -> tuple[Any, Any]:
        from ..aliases import project_filter

        if scope is None or scope == '':
            return '', ()
        if not isinstance(scope, str):
            raise ValueError('범위가 올바르지 않습니다.')
        kind, _, value = scope.partition(':')
        if kind not in cls.SCOPE_KINDS or not value:
            raise ValueError('범위가 올바르지 않습니다.')
        if kind == 'project':
            clause, args = project_filter(value, aliases)
            return ' AND ' + clause, args
        return ' AND ' + cls.SCOPE_KINDS[kind] + '=?', (value,)

    def _filter_usage_sections(self, data: Any, sections: Any) -> Any:
        if sections == 'all':
            return data
        insight_keys = {'insights', 'sessions', 'sessions_total', 'sessionless_requests', 'projects', 'calendar'}
        if sections in ('core', 'efficiency', 'projects'):
            if sections == 'efficiency':
                insight_keys.remove('insights')
            if sections == 'projects':
                insight_keys &= {'calendar', 'insights'}
            return {k: v for k, v in data.items() if k not in insight_keys}
        shared = {
            'reconciliation',
            'period',
            'start',
            'end_exclusive',
            'timezone',
            'granularity',
            'labels',
            'series',
            'subscriptions',
            'sources',
            'scope',
            'collected_at',
        }
        return {k: v for k, v in data.items() if k in insight_keys | shared}

    def _usage_cache_key(self, c: Any, opts: Any, lifetime: Any, midnight: Any, cutoff: Any) -> tuple[Any, ...]:
        return (
            opts['period'],
            opts['start'],
            opts['end'],
            opts['granularity'],
            opts['group'],
            opts['cumulative'],
            opts['compare'],
            opts['scope'],
            opts['sections'],
            opts['value_alert_usd'],
            tuple(lifetime.values()),
            opts['summary'],
            self.state(c, 'last_local') is not None,
            self.state(c, 'event_revision'),
            self.state(c, 'data_version') or 0,
            midnight.date().isoformat(),
            cutoff,
            json.dumps(opts['pricing'], sort_keys=True) if opts['pricing'] else None,
            json.dumps(opts['subscriptions'], sort_keys=True) if opts['subscriptions'] else None,
            tuple(sorted(opts['ended'] or ())),
            json.dumps(opts['price_history'], sort_keys=True) if opts['price_history'] else None,
            json.dumps(opts['aliases'], sort_keys=True) if opts['aliases'] else None,
        )

    @staticmethod
    def usage_cutoff(period: str, as_of: Any, now: datetime) -> int | None:
        if as_of is not None and (
            period != '1h'
            or isinstance(as_of, bool)
            or not isinstance(as_of, (int, float))
            or not math.isfinite(as_of)
            or not 0 < as_of <= now.timestamp()
        ):
            raise ValueError('최근 1시간의 기준 시각이 올바르지 않습니다.')
        return int(as_of if as_of is not None else now.timestamp()) if period == '1h' else None

    def usage(
        self,
        period: str = '7d',
        start: Any = None,
        end: Any = None,
        granularity: str = 'day',
        group: str = 'provider',
        cumulative: bool = False,
        now: Any = None,
        pricing: Any = None,
        subscriptions: Any = None,
        compare: Any = None,
        scope: Any = None,
        value_alert_usd: Any = None,
        sections: str = 'all',
        as_of: Any = None,
        names: Any = None,
        ended: Any = None,
        price_history: Any = None,
        origins: bool = True,
        project_aliases: Any = None,
        *,
        include_extras: bool = True,
        include_live: bool = True,
        include_prior: bool = True,
        connection: Any = None,
    ) -> Any:
        from ..aliases import safe_aliases
        from ..antigravity_accounts import describe as describe_antigravity
        from ..claude_accounts import describe
        from ..reconciliation import apply as reconcile_usage, held, matches, supplements
        from ..signals import usage_spike

        aliases = safe_aliases(project_aliases)
        if (
            granularity not in BUCKET_SQL
            or group not in self.GROUPS
            or sections not in ('all', 'core', 'insights', 'calendar', 'efficiency', 'projects')
        ):
            raise ValueError('집계 단위가 올바르지 않습니다.')
        scope_sql, scope_args = self._parse_scope(scope, aliases)
        now = datetime.fromtimestamp(now or time.time(), KST)
        cutoff = self.usage_cutoff(period, as_of, now)
        midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
        sums = ','.join(f'COALESCE(SUM({k}),0) AS {k}' for k in METRICS)
        count = 'COALESCE(SUM(requests),0) AS requests'
        if sections == 'calendar':
            with held(), self.read_snapshot(connection) as c:
                lifetime = self._lifetime(c, sums, scope_sql, scope_args)
                collected_at = self.state(c, 'last_local')
                calendar, _, _, _ = self._period_free(c, lifetime, midnight, pricing, sums, scope_sql, scope_args)
                cal_start = (midnight - timedelta(days=181)).date().isoformat()
                cal_map = {x['day']: x for x in calendar}
                entries, _ = supplements(c)
                for e in entries:
                    if not matches(e, scope, aliases):
                        continue
                    begin = datetime.fromtimestamp(e['start'], KST)
                    finish = datetime.fromtimestamp(e['end'] - 0.000001, KST)
                    if begin.date() == finish.date() and begin.date().isoformat() >= cal_start:
                        day = begin.date().isoformat()
                        cell = cal_map.get(day)
                        if cell is None:
                            cell = dict(day=day, tokens=0, requests=0, cost=None)
                            calendar.append(cell)
                            cal_map[day] = cell
                        cell['tokens'] += e['tokens']
                calendar.sort(key=lambda x: x['day'])
            return dict(
                period=period,
                start=(midnight - timedelta(days=181)).isoformat(),
                end_exclusive=(midnight + timedelta(days=1)).isoformat(),
                timezone='Asia/Seoul',
                granularity='day',
                scope=scope,
                calendar=calendar,
                collected_at=collected_at,
            )
        opts = dict(
            period=period,
            start=start,
            end=end,
            granularity=granularity,
            group=group,
            cumulative=cumulative,
            compare=compare,
            scope=scope,
            sections=sections,
            value_alert_usd=value_alert_usd,
            pricing=pricing,
            subscriptions=subscriptions,
            ended=set(ended or ()),
            price_history=price_history,
            aliases=aliases,
            summary=not include_extras and sections == 'core',
        )
        with held(), self.read_snapshot(connection) as c:
            lifetime = self._lifetime(c, sums, scope_sql, scope_args)
            collected_at = self.state(c, 'last_local')
            key = self._usage_cache_key(c, opts, lifetime, midnight, cutoff)
            body = self._usage_get(key)
            if body is None:
                body = self._usage_body(c, opts, now, midnight, scope_sql, scope_args, sums, count, lifetime, cutoff)
                if len(body['series']) <= 5000:
                    self._usage_put(key, body)
            # Cached aggregates have fixed calendar bounds. Comparisons and
            # time-weighted subscriptions follow the clock even on a cache hit.
            prior = (
                self._prior(c, body, period, compare, now, pricing, scope_sql, scope_args, sums, count)
                if include_prior and sections != 'insights'
                else None
            )
            body = {**body, 'prior': prior if period != 'all' else None}
            if body['compare']:
                elapsed = (
                    {key: prior[key] for key in (*METRICS, 'requests', 'start', 'end_exclusive')} if prior else None
                )
                body['compare'] = {**body['compare'], 'elapsed': elapsed}
            a, b = datetime.fromisoformat(body['start']), datetime.fromisoformat(body['end_exclusive'])
            if body['insights'] is not None:
                from ..insights import usage_comparison, usage_quality

                body['insights'] = {
                    **body['insights'],
                    'quality': usage_quality(c, body['totals'], body['rows']),
                    'comparison': usage_comparison(
                        c, a, b, now, period, body['first_record'], scope_sql, scope_args, self.table, aliases
                    ),
                }
            if body['subscriptions']:
                body['subscriptions'] = self._subscription_terms(
                    c, body['subscriptions'], a, b, now, pricing, price_history, scope_sql, scope_args
                )
            origin_sig = (
                tuple(lifetime.values()),
                collected_at,
                self.state(c, 'event_revision'),
                self.state(c, 'data_version') or 0,
            )
            origin_lookup = (
                (lambda conn, lo, hi, sc, al, rec: self._origin_tokens_cached(conn, lo, hi, sc, al, rec, origin_sig))
                if origins and period != '1h'
                else None
            )
            body = reconcile_usage(
                c,
                body,
                group,
                cumulative,
                scope,
                pricing=pricing,
                calendar_start=(midnight - timedelta(days=181)).date().isoformat(),
                origins=origins,
                project_aliases=aliases,
                origin_lookup=origin_lookup,
            )
            sources, unavailable_routes = self._usage_live(c, body['rows'], now) if include_live else ([], [])
            data = {**body, 'sources': sources, 'unavailable_routes': unavailable_routes, 'collected_at': collected_at}
            # Only the interactive usage view needs these live fields. Summary
            # callers still use unavailable_routes to distinguish missing data.
            if include_extras and sections != 'insights':
                data.update(
                    spike=usage_spike(c, now.timestamp()),
                    project_month=self.project_month(c, now, pricing, project_aliases=aliases),
                    account_gap=self.account_gap(c, 'codex', now.timestamp()),
                    claude_accounts=describe(c, names),
                    antigravity_accounts=describe_antigravity(c, names),
                )
        return self._filter_usage_sections(data, sections)

    def project_month(self, c: Any, now: Any, pricing: Any = None, project_aliases: Any = None) -> Any:
        """Month-to-date (KST calendar month) tokens and estimated cost per project."""
        from .. import store_ops

        return store_ops.project_month(self, c, now, pricing=pricing, project_aliases=project_aliases)

    def project_detail(
        self,
        project: Any,
        now: Any = None,
        pricing: Any = None,
        days: int = 30,
        budget: Any = None,
        project_aliases: Any = None,
    ) -> Any:
        """One project over the last `days` KST days."""
        from .. import store_ops

        return store_ops.project_detail(
            self,
            project,
            now or time.time(),
            pricing=pricing,
            days=days,
            budget=budget,
            project_aliases=project_aliases,
        )

    @classmethod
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
        """Request-only session rows in the selected range, optionally for a bounded ID batch."""
        from .. import store_ops

        return store_ops.session_rows(
            cls, c, start, end, pricing=pricing, scope=scope, ids=ids, project_aliases=project_aliases
        )

    def session_detail(self, session: Any, pricing: Any = None) -> Any:
        """One session's models, hourly activity and cache share; no message content exists here."""
        from .. import store_ops

        return store_ops.session_detail(self, session, pricing=pricing)

    def _price_segments(
        self, c: Any, R: Any, route: Any, parts: Any, pricing: Any, scope_sql: Any, scope_args: Any
    ) -> Any:
        """Charge each side of a mid-hour price change at its own event time."""
        from ..pricing import estimate, rate_for
        from ..insights import token_total
        from .schema import time_segments

        sums = ','.join(f'COALESCE(SUM({k}),0) AS {k}' for k in METRICS)
        result = [
            dict(
                start=datetime.fromtimestamp(lo, KST).isoformat(),
                end=datetime.fromtimestamp(hi, KST).isoformat(),
                days=(hi - lo) / 86400,
                monthly_usd=usd,
                cost=None,
                tokens=0,
            )
            for lo, hi, usd in parts
        ]
        where, route_args = route_events(route)
        for e, (lo, hi, _) in zip(result, parts):
            for table, start, end in time_segments(lo, hi, R):
                for r in c.execute(
                    "SELECT model,date(ts,'unixepoch','+9 hours') AS day,"
                    + sums
                    + ' FROM '
                    + table
                    + ' WHERE '
                    + where
                    + ' AND ts>=? AND ts<?'
                    + scope_sql
                    + ' GROUP BY model,day',
                    (*route_args, start, end, *scope_args),
                ):
                    e['tokens'] += token_total(dict(r))
                    rate = rate_for(r['model'], pricing, r['day']) if pricing else None
                    if rate:
                        e['cost'] = (e['cost'] or 0) + estimate(dict(r), rate)
        return result

    def _prior_segment(
        self,
        c: Any,
        table: str,
        lo: float,
        hi: float,
        scope_sql: str,
        scope_args: Any,
        sums: str,
        count: str,
        pricing: Any,
    ) -> dict[str, Any]:
        """Reuse completed hours only. The moving fractional edge is read from events."""
        from ..pricing import estimate, rate_for

        def query() -> dict[str, Any]:
            result: dict[str, Any] = dict(requests=0, cost=None, **dict.fromkeys(METRICS, 0))
            rc = self.rcount if table == 'usage_hourly' else count
            for row in c.execute(
                f"""SELECT model,date(ts,'unixepoch','+9 hours') AS day,{sums},{rc}
                     FROM {table} WHERE ts>=? AND ts<? {scope_sql} GROUP BY model,day""",
                (lo, hi, *scope_args),
            ):
                for metric in (*METRICS, 'requests'):
                    result[metric] += row[metric]
                rate = rate_for(row['model'], pricing, row['day']) if pricing else None
                if rate:
                    result['cost'] = (result['cost'] or 0) + estimate(dict(row), rate)
            return result

        if table != 'usage_hourly':
            return query()
        key = (
            self.state(c, 'event_revision'),
            self.state(c, 'data_version'),
            lo,
            hi,
            scope_sql,
            tuple(scope_args),
            json.dumps(pricing, sort_keys=True) if pricing else None,
        )
        return self._remember(self._prior_cache, key, query)

    def _prior(
        self,
        c: Any,
        body: Any,
        period: Any,
        compare: Any,
        now: Any,
        pricing: Any,
        scope_sql: Any,
        scope_args: Any,
        sums: Any,
        count: Any,
    ) -> Any:
        """The card comparison: the window before (or the chosen comparison) cut at the same
        elapsed time. Worked out on every request, not cached with the body, so the cut
        follows the clock even when no collection pass changes the cache key."""
        from ..insights import token_total
        from .schema import time_segments

        if period == 'all' and not body['compare']:
            return None
        a, b = datetime.fromisoformat(body['start']), datetime.fromisoformat(body['end_exclusive'])
        total, first = body['totals'], body['first_record']
        mode = compare if compare in self.COMPARE_LABELS else 'previous'
        shift = self.COMPARE_SHIFTS.get(mode)
        a2 = a - timedelta(days=shift) if shift else a - (b - a)
        effective = min(b, now)
        if effective <= a:
            return None
        stop = a2 + (effective - a)
        prior = dict(
            mode=mode,
            label=self.COMPARE_LABELS[mode],
            start=a2.isoformat(),
            end_exclusive=stop.isoformat(),
            current_end=effective.isoformat(),
            running=effective < b,
            complete=True,
            current_tokens=token_total(total),
            requests=0,
            cost=None,
            **dict.fromkeys(METRICS, 0),
        )
        spent = None
        for table, lo, hi in time_segments(a2.timestamp(), stop.timestamp(), self.table):
            part = self._prior_segment(c, table, lo, hi, scope_sql, scope_args, sums, count, pricing)
            for metric in (*METRICS, 'requests'):
                prior[metric] += part[metric]
            if part['cost'] is not None:
                spent = (spent or 0) + part['cost']
        if spent is not None:
            prior['cost'] = rounded_cost(spent)
        if (token_total(prior) or token_total(total)) and not (first is not None and first <= a2.timestamp()):
            prior['complete'] = False
        return prior

    def _resolve_period_bounds(
        self,
        c: Any,
        period: Any,
        start: Any,
        end: Any,
        midnight: Any,
        cutoff: Any,
        scope: Any,
        scope_sql: Any,
        scope_args: Any,
        aliases: Any,
    ) -> tuple[Any, Any, Any]:
        first = c.execute('SELECT MIN(ts) FROM events WHERE 1=1' + scope_sql, scope_args).fetchone()[0]
        if period == 'all':
            from ..reconciliation import matches, supplements

            extra, _ = supplements(c)
            starts = [e['start'] for e in extra if matches(e, scope, aliases)]
            if starts:
                first = min([first, *starts]) if first is not None else min(starts)
        if period == '1h':
            b = datetime.fromtimestamp(cutoff, KST)
            return first, b - timedelta(hours=1), b
        if period == 'custom':
            return (
                first,
                datetime.strptime(start, '%Y-%m-%d').replace(tzinfo=KST),
                datetime.strptime(end, '%Y-%m-%d').replace(tzinfo=KST) + timedelta(days=1),
            )
        if period in ('today', '7d', '30d', 'all'):
            a = (
                datetime.fromtimestamp(first, KST).replace(hour=0, minute=0, second=0, microsecond=0)
                if first and period == 'all'
                else midnight - timedelta(days={'today': 0, '7d': 6, '30d': 29, 'all': 0}[period])
            )
            return first, a, midnight + timedelta(days=1)
        raise ValueError('기간이 올바르지 않습니다.')

    def _query_heatmap(
        self, c: Any, R: Any, rcount: Any, sums: Any, a: Any, b: Any, scope_sql: Any, scope_args: Any, pricing: Any
    ) -> list[Any]:
        from ..pricing import estimate, rate_for

        if not pricing:
            from ..insights import TOTAL_SQL

            return [
                dict(row)
                for row in c.execute(
                    "SELECT CAST(strftime('%w',ts,'unixepoch','+9 hours') AS INTEGER) AS dow,"
                    "CAST(strftime('%H',ts,'unixepoch','+9 hours') AS INTEGER) AS hour,"
                    f"SUM({TOTAL_SQL}) AS tokens,{rcount},NULL AS cost FROM {R} "
                    f"WHERE ts>=? AND ts<? {scope_sql} GROUP BY dow,hour ORDER BY dow,hour",
                    (a.timestamp(), b.timestamp(), *scope_args),
                )
            ]
        cells = {}
        for r in c.execute(
            "SELECT CAST(strftime('%w',ts,'unixepoch','+9 hours') AS INTEGER) AS dow,"
            "CAST(strftime('%H',ts,'unixepoch','+9 hours') AS INTEGER) AS hour,"
            f"model,{price_band_sql(c, pricing)} AS day,"
            + sums
            + ','
            + rcount
            + ' FROM '
            + R
            + ' WHERE ts>=? AND ts<?'
            + scope_sql
            + ' GROUP BY dow,hour,model,day',
            (a.timestamp(), b.timestamp(), *scope_args),
        ):
            e = cells.setdefault(
                (r['dow'], r['hour']),
                dict(dow=r['dow'], hour=r['hour'], tokens=0, requests=0, cost=0.0, rated=False),
            )
            e['tokens'] += r['uncached_input'] + r['cached_input'] + r['output'] + r['cache_creation']
            e['requests'] += r['requests']
            if pricing:
                rate = rate_for(r['model'], pricing, r['day'])
                if rate:
                    e['cost'] += estimate(dict(r), rate)
                    e['rated'] = True
        return [
            dict(
                dow=e['dow'],
                hour=e['hour'],
                tokens=e['tokens'],
                requests=e['requests'],
                cost=rounded_cost(e['cost']) if e['rated'] else None,
            )
            for _, e in sorted(cells.items())
        ]

    def _query_buckets(
        self,
        c: Any,
        R: Any,
        rcount: Any,
        sums: Any,
        granularity: Any,
        group: Any,
        a: Any,
        b: Any,
        scope_sql: Any,
        scope_args: Any,
        pricing: Any,
        aliases: Any,
        shift_seconds: int = 0,
    ) -> list[Any]:
        from ..aliases import resolve_project
        from ..insights import token_total
        from ..pricing import estimate, rate_for

        bucket_sql = BUCKET_SQL[granularity]
        if shift_seconds:
            # Align calendar buckets but keep the original day for historical prices.
            bucket_sql = re.sub(r'\bts\b', f'(ts+{int(shift_seconds)})', bucket_sql)
        buckets = {}
        for r in c.execute(
            'SELECT '
            + bucket_sql
            + ' AS bucket,'
            + self.GROUPS[group]
            + " AS label,model,date(ts,'unixepoch','+9 hours') AS day,"
            + sums
            + ','
            + rcount
            + ' FROM '
            + R
            + ' WHERE ts>=? AND ts<?'
            + scope_sql
            + ' GROUP BY bucket,label,model,day',
            (a.timestamp(), b.timestamp(), *scope_args),
        ):
            blabel = resolve_project(r['label'], aliases) if group == 'project' and aliases else r['label']
            e = buckets.setdefault(
                (r['bucket'], blabel), dict(requests=0, cost=0.0, unpriced=0, **dict.fromkeys(METRICS, 0))
            )
            for k in METRICS:
                e[k] += r[k]
            e['requests'] += r['requests']
            rate = rate_for(r['model'], pricing, r['day']) if pricing else None
            if rate:
                e['cost'] += estimate(dict(r), rate)
            else:
                e['unpriced'] += token_total(dict(r))
        return [dict(bucket=k[0], label=k[1], **v) for k, v in buckets.items()]

    def _query_compare(
        self,
        c: Any,
        R: Any,
        rcount: Any,
        sums: Any,
        granularity: Any,
        group: Any,
        compare: Any,
        a: Any,
        b: Any,
        cumulative: bool,
        scope_sql: Any,
        scope_args: Any,
        pricing: Any,
        aliases: Any,
        intervals: Any,
    ) -> dict[str, Any]:
        shift = self.COMPARE_SHIFTS.get(compare)
        a2, b2 = (a - timedelta(days=shift), b - timedelta(days=shift)) if shift else (a - (b - a), a)
        delta = a - a2
        buckets = self._query_buckets(
            c,
            R,
            rcount,
            sums,
            granularity,
            group,
            a2,
            b2,
            scope_sql,
            scope_args,
            pricing,
            aliases,
            int(delta.total_seconds()),
        )
        _, series = self._build_series(buckets, intervals, a, b, cumulative)
        cmp_series = [
            dict(time=point['time'], compared_time=(begin - delta).isoformat(), values=point['values'])
            for (begin, _), point in zip(intervals, series)
        ]
        return dict(
            mode=compare,
            label=self.COMPARE_LABELS[compare],
            start=a2.isoformat(),
            end_exclusive=b2.isoformat(),
            series=cmp_series,
        )

    def _query_scope_options(self, c: Any, aliases: Any) -> Any:
        from ..aliases import resolve_project

        scope_options = {
            kind: [
                r[0]
                for r in c.execute(
                    'SELECT '
                    + expr
                    + ' AS v,'
                    + self.rcount.replace(' AS requests', '')
                    + ' AS n FROM '
                    + self.table
                    + ' GROUP BY v ORDER BY n DESC,v LIMIT 50'
                )
            ]
            for kind, expr in self.SCOPE_KINDS.items()
        }
        if aliases and 'project' in scope_options:
            scope_options['project'] = list(
                dict.fromkeys(resolve_project(v, aliases) for v in scope_options['project'])
            )
        claude_opts = [v for v in scope_options['account'] if is_claude(v)]
        agy_opts = [v for v in scope_options['account'] if is_antigravity(v)]
        acct_opts = [*(claude_opts if len(claude_opts) >= 2 else []), *(agy_opts if len(agy_opts) >= 2 else [])]
        if acct_opts:
            scope_options['account'] = acct_opts
        else:
            scope_options.pop('account')
        return scope_options

    def _compute_cost_summary(
        self,
        c: Any,
        R: Any,
        sums: Any,
        a: Any,
        b: Any,
        scope_sql: Any,
        scope_args: Any,
        pricing: Any,
        rows: Any,
        total: Any,
        lifetime: Any,
        lifetime_cost: Any,
        lifetime_priced: Any,
    ) -> Any:
        from ..insights import token_total
        from ..pricing import COST_PARTS, cache_estimated_tokens, estimate, estimate_parts, rate_for

        cost: dict[str, Any] = {
            'period': None,
            'lifetime': None,
            'coverage': None,
            'lifetime_coverage': None,
            'cache_savings': None,
            'cache_estimated_tokens': 0,
            'by_type': None,
        }
        if not pricing:
            for row in [total, *rows]:
                row['unpriced'] = token_total(row)
            return cost
        priced = 0
        savings = 0.0
        by_type = dict.fromkeys(COST_PARTS, 0.0)
        cost_by_row = {}
        priced_by_row = {}
        for r in c.execute(
            "SELECT provider,route,model,date(ts,'unixepoch','+9 hours') AS day,"
            + sums
            + ' FROM '
            + R
            + ' WHERE ts>=? AND ts<?'
            + scope_sql
            + ' GROUP BY provider,route,model,day',
            (a.timestamp(), b.timestamp(), *scope_args),
        ):
            rate = rate_for(r['model'], pricing, r['day'])
            if rate:
                amount = token_total(dict(r))
                priced += amount
                cost['cache_estimated_tokens'] += cache_estimated_tokens(dict(r), rate)
                key = (r['provider'], r['route'], r['model'])
                priced_by_row[key] = priced_by_row.get(key, 0) + amount
                cost_by_row[key] = cost_by_row.get(key, 0) + estimate(dict(r), rate)
                for part, value in estimate_parts(dict(r), rate).items():
                    by_type[part] += value
                savings += r['cached_input'] * (rate['input'] - rate.get('cached', rate['input'])) / 1e6
        total['unpriced'] = token_total(total) - priced
        for row in rows:
            key = (row['provider'], row['route'], row['model'])
            row['est_cost'] = cost_by_row.get(key)
            row['unpriced'] = token_total(row) - priced_by_row.get(key, 0)
        if priced:
            cost['period'] = sum(cost_by_row.values())
            cost['cache_savings'] = rounded_cost(savings)
            cost['by_type'] = {part: rounded_cost(value) for part, value in by_type.items()}
        if token_total(total):
            cost['coverage'] = priced / token_total(total) * 100
        if lifetime_priced:
            cost['lifetime'] = lifetime_cost
            if token_total(lifetime):
                cost['lifetime_coverage'] = lifetime_priced / token_total(lifetime) * 100
        return cost

    def _query_efforts(
        self, c: Any, R: Any, rcount: Any, sums: Any, a: Any, b: Any, scope_sql: Any, scope_args: Any, pricing: Any
    ) -> Any:
        from ..insights import token_total
        from ..pricing import estimate, rate_for

        efforts = {}
        for r in c.execute(
            "SELECT route,model,effort,date(ts,'unixepoch','+9 hours') AS day,"
            + sums
            + ','
            + rcount
            + ' FROM '
            + R
            + ' WHERE ts>=? AND ts<?'
            + scope_sql
            + ' GROUP BY route,model,effort,day',
            (a.timestamp(), b.timestamp(), *scope_args),
        ):
            row = dict(r)
            name = _EFFORT_SUFFIX.sub('', row['model']) if row['route'] in NAMED_EFFORT_ROUTES else row['model']
            e = efforts.setdefault(
                (row['route'], name, row['effort']),
                dict(
                    route=row['route'],
                    model=name,
                    effort=row['effort'],
                    requests=0,
                    tokens=0,
                    output=0,
                    reasoning=0,
                    reasoning_observed=0,
                    cost=None,
                ),
            )
            e['requests'] += row['requests']
            e['tokens'] += token_total(row)
            for k in ('output', 'reasoning', 'reasoning_observed'):
                e[k] += row[k]
            rate = rate_for(row['model'], pricing, row['day']) if pricing else None
            if rate:
                e['cost'] = (e['cost'] or 0) + estimate(row, rate)
        return sorted(efforts.values(), key=lambda e: (-e['tokens'], e['route'], e['model'], e['effort'] or ''))

    def _query_account_split(
        self,
        c: Any,
        R: Any,
        rcount: Any,
        sums: Any,
        base_route: Any,
        a: Any,
        b: Any,
        scope_sql: Any,
        scope_args: Any,
        pricing: Any,
    ) -> Any:
        from ..insights import token_total
        from ..pricing import estimate, rate_for

        split = {}
        for r in c.execute(
            'SELECT '
            + self.ACCOUNT_SQL
            + " AS account,model,date(ts,'unixepoch','+9 hours') AS day,"
            + sums
            + ','
            + rcount
            + ' FROM '
            + R
            + ' WHERE route=? AND ts>=? AND ts<?'
            + scope_sql
            + ' GROUP BY 1,2,3',
            (base_route, a.timestamp(), b.timestamp(), *scope_args),
        ):
            e = split.setdefault(r['account'], dict(account=r['account'], tokens=0, requests=0, cost=None))
            e['tokens'] += token_total(dict(r))
            e['requests'] += r['requests']
            rate = rate_for(r['model'], pricing, r['day']) if pricing else None
            if rate:
                e['cost'] = (e['cost'] or 0) + estimate(dict(r), rate)
        return sorted(split.values(), key=lambda e: (-e['tokens'], e['account']))

    def _compute_subscriptions(
        self,
        c: Any,
        R: Any,
        rcount: Any,
        sums: Any,
        period: Any,
        a: Any,
        b: Any,
        scope_sql: Any,
        scope_args: Any,
        pricing: Any,
        subscriptions: Any,
        ended: Any,
        rows: Any,
    ) -> tuple[Any, Any, Any]:
        from ..insights import token_total

        claude_routes = [r[0] for r in c.execute('SELECT route FROM claude_accounts')]
        agy_routes = [r[0] for r in c.execute('SELECT route FROM antigravity_accounts')]
        separate_claude = any(route != 'claude-code' for route in claude_routes)
        separate_agy = any(route != 'antigravity' for route in agy_routes)
        claude_split = (
            self._query_account_split(c, R, rcount, sums, 'claude-code', a, b, scope_sql, scope_args, pricing)
            if separate_claude and period != '1h'
            else None
        )
        antigravity_split = (
            self._query_account_split(c, R, rcount, sums, 'antigravity', a, b, scope_sql, scope_args, pricing)
            if separate_agy and period != '1h'
            else None
        )
        subs = []
        if not ((subscriptions or separate_claude or separate_agy) and period != '1h'):
            return subs, claude_split, antigravity_split
        by_route, tokens_by_route = {}, {}
        for row in rows:
            tokens_by_route[row['route']] = tokens_by_route.get(row['route'], 0) + token_total(row)
            if row.get('est_cost') is not None:
                by_route[row['route']] = by_route.get(row['route'], 0) + row['est_cost']
        for base_route, acct_split in (('claude-code', claude_split), ('antigravity', antigravity_split)):
            if acct_split is not None:
                by_route.pop(base_route, None)
                tokens_by_route.pop(base_route, None)
                for e in acct_split:
                    tokens_by_route[e['account']] = e['tokens']
                    if e['cost'] is not None:
                        by_route[e['account']] = e['cost']
        prices = dict(subscriptions or {})
        for sep, route_list in ((separate_claude, claude_routes), (separate_agy, agy_routes)):
            if sep:
                for route in route_list:
                    if route not in ended:
                        prices.setdefault(route, None)
        for route, monthly in prices.items():
            if monthly is not None and (not isinstance(monthly, (int, float)) or monthly < 0):
                continue
            subs.append(
                dict(
                    route=route,
                    monthly_usd=monthly,
                    period_cost=by_route.get(route),
                    period_tokens=tokens_by_route.get(route, 0),
                )
            )
        return subs, claude_split, antigravity_split

    def _subscription_terms(
        self,
        c: Any,
        subs: Any,
        a: datetime,
        b: datetime,
        now: datetime,
        pricing: Any,
        price_history: Any,
        scope_sql: Any,
        scope_args: Any,
    ) -> list[Any]:
        from ..subscriptions import MONTH_DAYS, clean_history, segments, weighted

        history = clean_history(price_history)
        lo, hi = a.timestamp(), min(b, now).timestamp()
        days = max(1, (hi - lo) / 86400)
        result = []
        for sub in subs:
            route, monthly, est = sub['route'], sub['monthly_usd'], sub['period_cost']
            parts = segments(monthly, history.get(route), lo, hi) if monthly is not None else []
            result.append(
                dict(
                    **sub,
                    monthly_equiv=est * MONTH_DAYS / days if est is not None else None,
                    effective_usd=weighted(parts) if parts else monthly,
                    price_segments=self._price_segments(c, self.table, route, parts, pricing, scope_sql, scope_args)
                    if len(parts) > 1
                    else None,
                )
            )
        return result

    @staticmethod
    def _build_series(buckets: Any, intervals: Any, a: Any, b: Any, cumulative: Any) -> tuple[Any, Any]:
        labels = sorted({r['label'] for r in buckets})
        by_bucket: dict[int, dict[Any, Any]] = {}
        for r in buckets:
            by_bucket.setdefault(r['bucket'], {})[r['label']] = r
        zero = dict(requests=0, cost=0.0, unpriced=0, **dict.fromkeys(METRICS, 0))
        running = {label: zero.copy() for label in labels} if cumulative else {}
        a_iso = a.isoformat()
        b_iso = b.isoformat()
        series = []
        n_intervals = len(intervals)
        iso_cache: dict[Any, str] = {}

        def _iso(dt: Any) -> str:
            res = iso_cache.get(dt)
            if res is None:
                res = dt.isoformat()
                iso_cache[dt] = res
            return res

        for i in range(n_intervals):
            begin, finish = intervals[i]
            t = int(begin.timestamp())
            row_map = by_bucket.get(t)
            if cumulative:
                if row_map:
                    values = {}
                    for label in labels:
                        entry = row_map.get(label)
                        if entry is not None:
                            acc = running[label]
                            for key in SERIES_KEYS:
                                acc[key] += entry.get(key, 0)
                        values[label] = running[label].copy()
                else:
                    values = {label: running[label].copy() for label in labels}
            elif row_map:
                values = {}
                for label in labels:
                    entry = row_map.get(label)
                    values[label] = {k: entry.get(k, 0) for k in SERIES_KEYS} if entry is not None else zero.copy()
            else:
                values = {label: zero.copy() for label in labels}
            begin_iso = _iso(begin)
            before_a = begin < a
            after_b = finish > b
            series.append(
                dict(
                    time=begin_iso,
                    values=values,
                    range_start=a_iso if before_a else begin_iso,
                    range_end_exclusive=b_iso if after_b else _iso(finish),
                    partial=before_a or after_b,
                )
            )
        return labels, series

    COVERAGE_NOTE = (
        '로컬·클라우드 요청 기록과 서버 누계를 중복 없이 대조합니다. KST 기준으로 배분 가능한 토큰은 차트에 포함하고, '
        '일자를 확정할 수 없는 계정·세션 누계는 미배분으로 표시합니다. 계정 차이를 dot 사용량으로 단정하지 않습니다. '
        '다른 PC의 사용량은 미수집입니다. Antigravity는 로컬 대화 DB, Devin은 로컬 sessions.db의 요청별 사용량을 집계합니다. '
        '삭제된 기록과 원본 모델명이 없는 요청은 완전히 복구할 수 없습니다. 직접 API 과금은 분석하지 않습니다.'
    )
    TOKEN_NOTE = (
        '출력은 추론을 포함하며, 추론 미제공과 실제 0을 수신 건수로 구분합니다. '  # noqa: S105 — Korean UI note
        '캐시 생성의 5분·1시간·미확인 값은 생성 합계의 세부 항목입니다. '
        'Advisor 토큰은 포함하고 내부 호출 수는 API 요청 수와 따로 표시합니다. '
        '보존 시간이나 해당 단가가 없으면 캐시 생성 기본 단가로 추정합니다.'
    )

    def _query_total_and_rows(
        self, c: Any, R: Any, rcount: Any, sums: Any, a: Any, b: Any, scope_sql: Any, scope_args: Any
    ) -> tuple[Any, Any]:
        total = dict(
            c.execute(
                'SELECT ' + sums + ',' + rcount + ' FROM ' + R + ' WHERE ts>=? AND ts<?' + scope_sql,
                (a.timestamp(), b.timestamp(), *scope_args),
            ).fetchone()
        )
        rows = [
            dict(r)
            for r in c.execute(
                'SELECT provider,route,model,'
                + rcount
                + ','
                + sums
                + ' FROM '
                + R
                + ' WHERE ts>=? AND ts<?'
                + scope_sql
                + ' GROUP BY provider,route,model ORDER BY SUM(uncached_input+cached_input+output+cache_creation) DESC,provider,route,model',
                (a.timestamp(), b.timestamp(), *scope_args),
            )
        ]
        return total, rows

    def _usage_body(
        self,
        c: Any,
        opts: Any,
        now: Any,
        midnight: Any,
        scope_sql: Any,
        scope_args: Any,
        sums: Any,
        count: Any,
        lifetime: Any,
        cutoff: Any,
    ) -> dict[str, Any]:
        from ..insights import usage_evidence, usage_insights

        period, granularity, group = opts['period'], opts['granularity'], opts['group']
        sections, pricing, aliases = opts['sections'], opts['pricing'], opts['aliases']
        first, a, b = self._resolve_period_bounds(
            c, period, opts['start'], opts['end'], midnight, cutoff, opts['scope'], scope_sql, scope_args, aliases
        )
        intervals = calendar_buckets(a, b, granularity)
        R, rcount = ('events', count) if period == '1h' else (self.table, self.rcount)
        total, rows = self._query_total_and_rows(c, R, rcount, sums, a, b, scope_sql, scope_args)
        heatmap = (
            self._query_heatmap(c, R, rcount, sums, a, b, scope_sql, scope_args, None if opts['summary'] else pricing)
            if sections != 'insights' and (not opts['summary'] or period == '30d')
            else []
        )
        buckets = self._query_buckets(
            c, R, rcount, sums, granularity, group, a, b, scope_sql, scope_args, pricing, aliases
        )
        compare_data = (
            self._query_compare(
                c,
                R,
                rcount,
                sums,
                granularity,
                group,
                opts['compare'],
                a,
                b,
                opts['cumulative'],
                scope_sql,
                scope_args,
                pricing,
                aliases,
                intervals,
            )
            if sections != 'insights' and opts['compare'] in ('previous', 'week', 'month')
            else None
        )
        if sections in ('all', 'insights', 'projects'):
            from ..store_ops import sessions_and_projects

            session_list, sessions_total, sessionless, project_list = sessions_and_projects(
                self, c, a.timestamp(), b.timestamp(), pricing, opts['scope'], aliases
            )
        else:
            session_list, sessions_total, sessionless, project_list = [], 0, 0, []
        if opts['summary']:
            calendar, lifetime_cost, lifetime_priced, month = [], None, 0, None
        else:
            calendar, lifetime_cost, lifetime_priced, month = self._period_free(
                c, lifetime, midnight, pricing, sums, scope_sql, scope_args
            )
        if month is not None:
            month['alert_usd'] = opts['value_alert_usd']
        scope_options = {}
        if not opts['summary'] and sections != 'insights':
            option_key = (
                self.state(c, 'event_revision'),
                self.state(c, 'data_version'),
                tuple(sorted(aliases.items())),
            )
            scope_options = self._remember(
                self._options_cache, option_key, lambda: self._query_scope_options(c, aliases)
            )
        insights = (
            {**usage_insights(total, rows, buckets), 'month': month}
            if sections in ('all', 'insights', 'efficiency')
            else None
        )
        cost = self._compute_cost_summary(
            c, R, sums, a, b, scope_sql, scope_args, pricing, rows, total, lifetime, lifetime_cost, lifetime_priced
        )
        efforts = (
            self._query_efforts(c, R, rcount, sums, a, b, scope_sql, scope_args, pricing)
            if sections != 'insights' and not opts['summary']
            else []
        )
        subs, claude_split, antigravity_split = self._compute_subscriptions(
            c,
            R,
            rcount,
            sums,
            period,
            a,
            b,
            scope_sql,
            scope_args,
            pricing,
            opts['subscriptions'],
            opts['ended'],
            rows,
        )
        labels, series = self._build_series(buckets, intervals, a, b, opts['cumulative'])
        if compare_data and compare_data['series']:
            labels = sorted(set(labels) | compare_data['series'][0]['values'].keys())
        return dict(
            period=period,
            start=a.isoformat(),
            end_exclusive=b.isoformat(),
            timezone='Asia/Seoul',
            totals=total,
            evidence=usage_evidence(total, rows, pricing) if sections != 'insights' else None,
            lifetime=lifetime,
            granularity=granularity,
            heatmap=heatmap,
            cost=cost,
            rows=rows,
            series=series,
            labels=labels,
            first_record=first,
            insights=insights,
            efforts=efforts,
            calendar=calendar,
            subscriptions=subs,
            claude_split=claude_split,
            antigravity_split=antigravity_split,
            sessions=session_list,
            sessions_total=sessions_total,
            sessionless_requests=sessionless,
            projects=project_list,
            compare=compare_data,
            scope=opts['scope'],
            scope_options=scope_options,
            coverage=self.COVERAGE_NOTE,
            token_note=self.TOKEN_NOTE,
        )

    def storage_row(self, checked: Any = None) -> Any:
        """Database, WAL and backup sizes, so growth is visible before it is a problem."""
        from .. import store_ops

        return store_ops.storage_row(self, checked=checked)

    def _usage_live(self, c: Any, rows: Any, now: Any) -> Any:
        """Source freshness and availability change with wall time, so they are
        computed on every call instead of being cached with the body."""
        from .. import store_ops

        return store_ops.usage_live(self, c, rows, now)
