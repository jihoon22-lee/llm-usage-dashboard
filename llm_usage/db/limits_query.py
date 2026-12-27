"""Quota limit storage, source status tracking, and limit snapshot queries."""

from typing import Any, TYPE_CHECKING

from datetime import datetime
import json
import re
import time

from ..antigravity_accounts import (
    account_source as agy_account_source,
    describe as describe_antigravity,
    is_antigravity,
)
from ..claude_accounts import account_source, describe as describe_claude, is_claude
from .schema import (
    HISTORY_FIELDS,
    KST,
    QUOTA_PARENTS,
    SUPPORTED_ROUTES,
    USER_ENDED_DETAIL,
    route_events,
    route_family,
    stamp,
    window_sums,
)


class LimitsMixin:
    if TYPE_CHECKING:
        thresholds: dict[str, Any]
        table: str
        _usage_lock: Any
        _limits_events_cache: Any

        def connect(self) -> Any: ...
        def bump_data_version(self, c: Any) -> Any: ...

    def state(self, c: Any, key: Any, default: Any = None) -> Any:
        row = c.execute('SELECT data FROM state WHERE key=?', (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def save_state(self, c: Any, key: Any, data: Any) -> None:
        c.execute('INSERT OR REPLACE INTO state VALUES (?,?)', (key, json.dumps(data)))

    def source(self, c: Any, name: Any, status: Any, detail: str = '', checked: Any = None) -> None:
        c.execute(
            'INSERT INTO sources VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET '
            'checked=excluded.checked,status=excluded.status,detail=excluded.detail '
            'WHERE excluded.checked>=sources.checked',
            (name, checked or time.time(), status, detail),
        )
        if status == 'ok':
            c.execute(
                '''INSERT INTO source_health VALUES (?,?) ON CONFLICT(name)
              DO UPDATE SET last_success=MAX(last_success,excluded.last_success)''',
                (name, checked or time.time()),
            )
        quota_source = name in (
            'codex',
            'claude-code',
            'claude-oauth',
            'antigravity',
            'antigravity-app',
            'antigravity-zerosub',
            'antigravity-cli',
            'opencode-go',
            'devin',
        ) or name.startswith(
            (
                'claude-oauth:',
                'claude-code:',
                'antigravity:',
                'antigravity-app:',
                'antigravity-zerosub:',
                'antigravity-cli:',
            )
        )
        if quota_source and status in ('error', 'unavailable') and not self._repeated_unavailable(c, name, status):
            c.execute(
                'INSERT OR REPLACE INTO quota_interruptions VALUES (?,?,?)', (name, checked or time.time(), status)
            )

    def _repeated_unavailable(self, c: Any, name: Any, status: Any) -> bool:
        """An interruption marks a failed poll between two readings of a source, so that interval
        is not counted as observed. A source that stays unavailable (a desktop app that is not
        running) already has its mark until it gives a reading again; repeating it every poll
        adds a row each time and no information. An error is still recorded every time."""
        if status != 'unavailable':
            return False
        last = c.execute(
            'SELECT checked,status FROM quota_interruptions WHERE source=? ORDER BY checked DESC LIMIT 1', (name,)
        ).fetchone()
        if last is None or last[1] != 'unavailable':
            return False
        return not c.execute(
            'SELECT 1 FROM limit_history WHERE checked>=? AND source=? LIMIT 1', (last[0], name)
        ).fetchone()

    def source_changed(self, c: Any, name: Any, status: Any, detail: str = '', checked: Any = None) -> None:
        """source() for frequent callers: skip the write when nothing would change.

        Without an explicit time only a status or text change is written; the stored
        time then stays the moment the current state began."""
        row = c.execute('SELECT status,detail,checked FROM sources WHERE name=?', (name,)).fetchone()
        if (
            row
            and row['status'] == status
            and row['detail'] == detail
            and (checked is None or row['checked'] == checked)
        ):
            return
        self.source(c, name, status, detail, checked)

    def prune_history(self, c: Any) -> None:
        now = time.time()
        if now - self.state(c, 'history_pruned', 0) >= 86400:
            retention = now - self.thresholds['retention_days'] * 86400
            c.execute('DELETE FROM limit_history WHERE checked<?', (retention,))
            c.execute('DELETE FROM quota_interruptions WHERE checked<?', (retention,))
            c.execute('DELETE FROM resource_history WHERE checked<?', (retention,))
            self.save_state(c, 'history_pruned', now)
            # What is older than any prune's cutoff is gone, even if retention_days grows later.
            self.save_state(c, 'history_cutoff', max(retention, self.state(c, 'history_cutoff', 0)))

    def limit(
        self,
        c: Any,
        route: Any,
        bucket: Any,
        remaining: Any,
        resets: Any,
        checked: Any,
        source: Any,
        metadata: Any = None,
    ) -> Any:
        from ..resources import account, number, quota_context, SKEW

        received = time.time()
        if not number(checked) or checked > received + SKEW:
            return False
        resets = stamp(resets)
        owner = account(c, route)
        previous = c.execute('SELECT * FROM limits WHERE route=? AND bucket=?', (route, bucket)).fetchone()
        # Unidentified terminal replays do not replace a current account response.
        canonical = account_source(route) if is_claude(route) else 'codex' if route == 'codex' else None
        prefer_account = bool(
            owner
            and owner['account_key']
            and canonical
            and source != canonical
            and previous
            and previous['source'] == canonical
            and 0 <= checked - previous['checked'] <= self.thresholds['stale_seconds']
        )
        changed = False
        if not prefer_account:
            changed = (
                c.execute(
                    '''INSERT INTO limits VALUES (?,?,?,?,?,?) ON CONFLICT(route,bucket)
        DO UPDATE SET remaining=excluded.remaining,resets=excluded.resets,checked=excluded.checked,
        source=excluded.source WHERE excluded.checked >= limits.checked OR limits.checked>?''',
                    (route, bucket, remaining, resets, checked, source, received + SKEW),
                ).rowcount
                > 0
            )
            if changed:
                meta = dict(metadata or {})
                if (owner and not owner['account_key']) or (canonical and source != canonical):
                    meta['identity_unverified'] = True
                quota_context(c, route, bucket, checked, meta)
        # Local replay must not manufacture a historical stream at migration time.
        # Keep only observations made within the retention window.
        cutoff = time.time() - self.thresholds['retention_days'] * 86400
        if checked >= cutoff:
            c.execute(
                'INSERT OR IGNORE INTO limit_history VALUES (?,?,?,?,?,?)',
                (route, bucket, checked, remaining, resets, source),
            )
        self.prune_history(c)
        return changed

    def _resolve_limit_source(self, row: Any, sources: Any, ended: Any) -> tuple[Any, Any]:
        src = sources.get(row['source'], {})
        account_src = (
            sources.get(account_source(row['route']), {})
            if is_claude(row['route'])
            else sources.get(agy_account_source(row['route']), {})
            if is_antigravity(row['route'])
            else {}
        )
        # `agy usage` is itself that account's answer: a Paseo cache that failed
        # afterwards does not take back a value the CLI has just given.
        answered = is_antigravity(row['route']) and row['source'].startswith('antigravity-cli')
        if (
            not answered
            and account_src.get('checked', 0) >= (row['checked'] or 0)
            and account_src.get('status') in ('error', 'unavailable')
        ):
            src = account_src
        user_ended = row['route'] in ended
        if not user_ended and src.get('status') == 'ended' and str(src.get('detail', '')).startswith(USER_ENDED_DETAIL):
            src = {
                **src,
                'status': 'unavailable',
                'detail': '구독 추적 재개 · 다음 수집에서 한도를 다시 확인합니다.',
            }
        return src, user_ended

    def _enrich_limit_row(
        self,
        row: Any,
        now: Any,
        sources: Any,
        accounts: Any,
        contexts: Any,
        snapshots: Any,
        labels: Any,
        history: Any,
        ended: Any,
        *,
        include_history: bool = True,
    ) -> None:
        from ..insights import quota_decreases, quota_trends, window_seconds
        from ..resources import SKEW

        checked, resets = row['checked'], row['resets']
        owner = accounts.get(row['route'])
        context = contexts.get((row['route'], row['bucket']), {})
        metadata = json.loads(context.get('data', '{}'))
        previous_account = bool(
            owner and checked is not None and (context.get('epoch') != owner['epoch'] or checked < owner['since'])
        )
        row.update(
            account_epoch=owner['epoch'] if owner else None,
            identity_verified=bool(owner and owner['account_key']),
            previous_account=previous_account,
            scope=metadata,
        )
        snapshot = snapshots.get(row['route'], {})
        omitted = bool(
            snapshot.get('source') == row['source']
            and snapshot.get('checked', 0) >= (checked or 0)
            and row['bucket'] not in snapshot.get('buckets', [])
        )
        row['omitted_latest'] = omitted
        row['not_applicable'] = omitted and row['bucket'] in snapshot.get('absent', [])
        row['retired'] = bool(omitted and previous_account and snapshot.get('checked', 0) >= owner['since'])
        row['family'] = route_family(row['route'])
        row['account_label'] = labels.get(row['route'])
        src, user_ended = self._resolve_limit_source(row, sources, ended)
        stale = bool(
            previous_account
            or (
                checked
                and (
                    checked > now + SKEW
                    or now - checked > self.thresholds['stale_seconds']
                    or (resets and resets <= now)
                    or src.get('status') == 'unavailable'
                )
            )
        )
        status = (
            'ended'
            if user_ended or src.get('status') == 'ended'
            else 'error'
            if src.get('status') == 'error'
            else 'unavailable'
            if omitted or row['remaining'] is None or src.get('status') == 'unavailable'
            else 'stale'
            if stale
            else 'fresh'
        )
        row.update(
            status=status,
            stale=stale or user_ended,
            user_ended=user_ended,
            reset_kst=datetime.fromtimestamp(resets, KST).isoformat() if resets else None,
            seconds_to_reset=max(0, int(resets - now)) if resets else None,
            detail=USER_ENDED_DETAIL if user_ended else src.get('detail', ''),
            last_attempt=src.get('checked'),
        )
        row['window'] = None
        row['window_seconds'] = window_seconds(row['bucket'])
        if history is None:
            # The overview needs current observations and blocking, never inferred activity.
            row.update(history=[], history_source=None, trends=[], decreases=[], events=None)
            return
        row_hist = [] if previous_account else history.get((row['route'], row['bucket']), [])
        row['trends'] = quota_trends(row_hist, now, row['status'])
        row['decreases'] = quota_decreases(row_hist, now)
        row['history_source'] = row_hist[-1]['source'] if row_hist else None
        row['history'] = [{k: p[k] for k in HISTORY_FIELDS} for p in row_hist] if include_history else []

    @staticmethod
    def _limit_note(row: Any, agy: Any, other: Any) -> str | None:
        if row.get('user_ended'):
            return '설정에서 구독 종료로 표시했습니다. 한도·초기화 조회를 멈췄고 사용 기록은 계속 집계합니다.'
        if other and row['status'] != 'fresh' and other['status'] == 'fresh' and other['source'] == 'antigravity-app':
            return (
                f"앱이 지금 {'주간' if agy[2] == '5h' else '5시간'} 창을 보고하고 있어 "
                '이 창의 현재값은 확인할 수 없습니다. 마지막 관측값입니다.'
            )
        if row.get('retired'):
            return '계정·요금제 변경 전 관측입니다. 변경 후 계정 응답에 이 한도가 없어 현재 한도에서 제외했습니다.'
        if row.get('previous_account'):
            return '계정·구독 조건 변경 전 관측입니다.'
        if row.get('omitted_latest'):
            return '최근 계정 응답에서 이 한도를 확인하지 못했습니다. 이전 관측값입니다.'
        if row['scope'].get('identity_unverified'):
            return '로컬 관측의 계정을 확인하지 못했습니다. 계정 조회 후 작업 전망을 제공합니다.'
        if row['scope'].get('reset_unparsed'):
            return '원본 초기화 시각을 해석하지 못했습니다. 시간 전망을 보류합니다.'
        return None

    @classmethod
    def _attach_blocking_and_notes(cls, rows: Any) -> None:
        from ..insights import even_use

        by_key = {(r['route'], r['bucket']): r for r in rows}
        for row in rows:
            parent_bucket = QUOTA_PARENTS.get((route_family(row['route']), row['bucket']))
            if row['route'] == 'codex' and row['bucket'].endswith(' · 300분'):
                parent_bucket = row['bucket'].removesuffix('300분') + '10080분'
            parent = by_key.get((row['route'], parent_bucket))
            blocked = (
                parent and parent['status'] == 'fresh' and parent['remaining'] is not None and parent['remaining'] <= 0
            )
            row['blocked_by'] = (
                {k: parent[k] for k in ('bucket', 'resets', 'seconds_to_reset')}
                if blocked and parent is not None
                else None
            )
            agy = re.fullmatch(r'(gemini|3p)-(5h|weekly)', row['bucket']) if is_antigravity(row['route']) else None
            other = agy and by_key.get((row['route'], f"{agy[1]}-{'weekly' if agy[2] == '5h' else '5h'}"))
            row['note'] = cls._limit_note(row, agy, other)
            row['baseline'] = even_use(row)

    def _quota_events_cached(
        self, c: Any, route: str, bucket: str, source: str, now: float, since: float
    ) -> dict[str, Any]:
        from ..signals import EVENT_DAYS, quota_events

        cutoff = max(now - EVENT_DAYS * 86400, since)
        # Served entirely by limit_history_covering(route,bucket,source,checked,remaining,resets).
        sig = tuple(
            c.execute(
                'SELECT COUNT(*),MIN(checked),MAX(checked),COALESCE(SUM(remaining),0),COALESCE(SUM(resets),0) '
                'FROM limit_history WHERE route=? AND bucket=? AND source=? AND checked>=?',
                (route, bucket, source, cutoff),
            ).fetchone()
        )
        if sig[0] == 0:
            return dict(days=EVENT_DAYS, exhausted=0, last_exhausted=None, recent=[])
        key = (route, bucket, source, EVENT_DAYS, sig)
        with self._usage_lock:
            hit = self._limits_events_cache.get(key)
            if hit is not None:
                self._limits_events_cache.move_to_end(key)
                return {**hit, 'recent': [dict(e) for e in hit['recent']]}
        result = quota_events(c, route, bucket, source, now, since=since)
        with self._usage_lock:
            self._limits_events_cache[key] = {**result, 'recent': [dict(e) for e in result['recent']]}
            self._limits_events_cache.move_to_end(key)
            while len(self._limits_events_cache) > 128:
                self._limits_events_cache.popitem(last=False)
        return result

    def _attach_window_usage(self, c: Any, rows: Any, now: Any, accounts: Any) -> None:
        from ..insights import token_total, window_seconds

        for row in rows:
            span = window_seconds(row['bucket'])
            if row['resets'] and span:
                start, end = row['resets'] - span, min(now, row['resets'])
                if end > start:
                    where, args = route_events(row['route'])
                    r = window_sums(c, start, end, where, args, self.table)
                    row['window'] = dict(
                        start=start,
                        end=end,
                        open=end < row['resets'],
                        requests=r['requests'],
                        tokens=token_total(r),
                    )
            row['events'] = (
                self._quota_events_cached(
                    c,
                    row['route'],
                    row['bucket'],
                    row['history_source'] or row['source'],
                    now,
                    accounts.get(row['route'], {}).get('since', 0),
                )
                if row['checked']
                else None
            )

    def limits(
        self,
        now: Any = None,
        ended: Any = None,
        names: Any = None,
        *,
        include_history: bool = True,
        summary: bool = False,
    ) -> dict[str, Any]:
        """Quota rows; `ended` holds the subscriptions the user marked as ended and
        `names` the user's names for Claude accounts. Summary skips historical work entirely,
        while include_history=False only suppresses the raw observation arrays."""
        from ..insights import attach_scopes, quota_history
        from ..resources import inventory
        from ..store_ops import live_sources

        now = now or time.time()
        ended = set(ended or ())
        with self.connect() as c:
            c.execute('BEGIN')
            rows = [dict(r) for r in c.execute('SELECT * FROM limits ORDER BY route,bucket')]
            sources = {r['name']: dict(r) for r in c.execute('SELECT * FROM sources')}
            for row in rows:
                row['display_name'] = self.state(c, 'label:' + row['route'] + ':' + row['bucket'], row['bucket'])
            accounts = {r['route']: dict(r) for r in c.execute('SELECT * FROM resource_accounts')}
            contexts = {(r['route'], r['bucket']): dict(r) for r in c.execute('SELECT * FROM quota_context')}
            claude = describe_claude(c, names, ended)
            antigravity = describe_antigravity(c, names, ended)
            routes = list(
                dict.fromkeys(
                    [
                        *SUPPORTED_ROUTES,
                        *(a['route'] for a in claude),
                        *(r['route'] for r in rows if is_claude(r['route'])),
                        *(a['route'] for a in antigravity),
                        *(r['route'] for r in rows if is_antigravity(r['route'])),
                    ]
                )
            )
            policies = {route: self.state(c, 'quota_policy:' + route, {}) for route in routes}
            snapshots = {route: self.state(c, 'quota_snapshot:' + route, {}) for route in routes}
            resources = inventory(c, now, sources, ended=ended)
            history = (
                None
                if summary
                else quota_history(
                    c,
                    now,
                    selected_sources={(r['route'], r['bucket']): r['source'] for r in rows},
                    since_by_route={route: a['since'] for route, a in accounts.items()},
                )
            )
            labels = {}
            if any(a['route'] != 'claude-code' for a in claude):
                labels.update({a['route']: a['label'] for a in claude})
            if any(a['route'] != 'antigravity' for a in antigravity):
                labels.update({a['route']: a['label'] for a in antigravity})
            present_routes = {r['route'] for r in rows}
            rows.extend(
                dict(route=route, bucket='미제공', remaining=None, resets=None, checked=None, source=route)
                for route in routes
                if route not in present_routes
            )
            for row in rows:
                self._enrich_limit_row(
                    row,
                    now,
                    sources,
                    accounts,
                    contexts,
                    snapshots,
                    labels,
                    history,
                    ended,
                    include_history=include_history,
                )
            self._attach_blocking_and_notes(rows)
            if not summary:
                self._attach_window_usage(c, rows, now, accounts)
            public_sources = live_sources(self, c, now)
            collected_at = self.state(c, 'last_local')
        attach_scopes(rows)
        return dict(
            limits=rows,
            sources=public_sources,
            collected_at=collected_at,
            now=now,
            history_days=0 if summary else 1,
            claude_accounts=claude,
            antigravity_accounts=antigravity,
            resources=resources,
            quota_policies=policies,
            stale_seconds=self.thresholds['stale_seconds'],
            retention_days=self.thresholds['retention_days'],
            low_percent=self.thresholds['low_percent'],
            quota_hide_days=self.thresholds['quota_hide_days'],
            unused_percent=self.thresholds['unused_percent'],
            unused_hours=self.thresholds['unused_hours'],
        )
