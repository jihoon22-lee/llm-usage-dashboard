"""Configuration, pricing, budget and notification routes for the web app."""

from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import time
from typing import Any

from flask import abort, jsonify, request

from .config import _finish_import, ended_routes, local_path
from .pricing import edited_rates, load_pricing
from .store import KST, Store

# Applies to the combined portable bundle; individual API writes keep the default limit.
BUNDLE_BYTES = 16 * 1024 * 1024

THRESHOLD_LIMITS: dict[str, tuple[int, int]] = {
    'stale_seconds': (60, 86400),
    'retention_days': (1, 365),
    'low_percent': (1, 50),
    'quota_hide_days': (1, 90),
    'unused_percent': (10, 100),
    'unused_hours': (1, 72),
}

FORBIDDEN_IMPORT_KEYS = frozenset({'secret_key', 'allowed_logins', 'origin', 'notify', 'database', 'config_file'})


def _today() -> str:
    return datetime.now(KST).strftime('%Y-%m-%d')


def _number(value: Any, lo: float, hi: float) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and lo <= value <= hi


def _int_range(value: Any, lo: int, hi: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and lo <= value <= hi


def _has_control_chars(text: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in text)


def _pricing_write_path(config: dict[str, Any]) -> Path | None:
    # ~/.config is read-only under ProtectHome; reads may fall back to it but
    # writes always go to the data directory (ReadWritePaths).
    if not config.get('config_file'):
        return None
    return Path(config['database']).parent / 'pricing.json'


def _validate_prices(prices: Any, route_re: Any) -> dict[str, int | float]:
    if not isinstance(prices, dict) or len(prices) > 64:
        abort(400, description='구독료 목록을 확인하세요.')
    clean: dict[str, int | float] = {}
    for route, value in prices.items():
        if not isinstance(route, str) or not route_re.fullmatch(route):
            abort(400, description='경로 이름을 확인하세요.')
        if not _number(value, 0, 100000):
            abort(400, description='구독료는 0~100000 범위의 숫자여야 합니다.')
        clean[route] = value
    return clean


def _validate_account_names(names: Any, prefix: str, route_re: Any) -> dict[str, str]:
    if not isinstance(names, dict) or len(names) > 16:
        abort(400, description='계정 이름은 40자 이하로 입력하세요.')
    clean: dict[str, str] = {}
    for route, value in names.items():
        if (
            not isinstance(route, str)
            or not route_re.fullmatch(route)
            or not route.startswith(prefix)
            or not isinstance(value, str)
            or len(value.strip()) > 40
            or _has_control_chars(value)
        ):
            abort(400, description='계정 이름은 40자 이하로 입력하세요.')
        if value.strip():
            clean[route] = value.strip()
    return clean


def _validate_residual_label(label: Any, *, allow_none: bool = False) -> str | None:
    if label is None and allow_none:
        return None
    if not isinstance(label, str) or len(label.strip()) > 20 or _has_control_chars(label):
        abort(400, description='계정 합계 차이 이름은 20자 이하로 입력하세요.')
    return label.strip() or None


def _validate_budgets(budgets: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(budgets, dict) or len(budgets) > 200:
        abort(400, description='프로젝트 예산 목록을 확인하세요.')
    clean: dict[str, dict[str, Any]] = {}
    for project, budget in budgets.items():
        if not isinstance(project, str) or not 0 < len(project) <= 200 or not isinstance(budget, dict):
            abort(400, description='프로젝트 이름을 확인하세요.')
        tokens, dollars = budget.get('tokens'), budget.get('usd')
        if tokens is not None and not _int_range(tokens, 1, 10**15):
            abort(400, description='토큰 예산은 양의 정수여야 합니다.')
        if dollars is not None and not _number(dollars, 0.01, 1000000):
            abort(400, description='USD 예산은 0.01~1000000 범위여야 합니다.')
        if tokens is not None or dollars is not None:
            clean[project] = dict(tokens=tokens, usd=dollars)
    return clean


def _validate_thresholds(raw: Any) -> dict[str, int]:
    if not isinstance(raw, dict):
        abort(400, description='임계값 형식을 확인하세요.')
    patch: dict[str, int] = {}
    for key, (lo, hi) in THRESHOLD_LIMITS.items():
        if key not in raw:
            continue
        if not _int_range(raw[key], lo, hi):
            abort(400, description=f'{key}는 {lo}~{hi} 범위의 정수여야 합니다.')
        patch[key] = raw[key]
    return patch


def _validate_quiet(quiet: Any) -> list[int] | None:
    if quiet is None:
        return None
    if (
        not isinstance(quiet, list)
        or len(quiet) != 2
        or not all(_int_range(h, 0, 23) for h in quiet)
        or quiet[0] == quiet[1]
    ):
        abort(400, description='방해 금지 시간은 서로 다른 0~23시 두 개여야 합니다.')
    return quiet


def _validate_notify_events(events: Any, valid_events: Any) -> dict[str, bool]:
    if not isinstance(events, dict) or not all(k in valid_events and isinstance(v, bool) for k, v in events.items()):
        abort(400, description='알림 종류를 확인하세요.')
    return events


def _valid_pricing_entry(model: Any, entry: Any, model_re: Any) -> bool:
    from .pricing import _valid

    if not isinstance(model, str) or not model_re.fullmatch(model):
        return False
    if entry is None or entry == 'builtin':
        return True
    if isinstance(entry, list):
        return bool(entry) and all(_valid(rate) for rate in entry)
    return _valid(entry)


def _validate_notify_channels(body: dict[str, Any], current: dict[str, Any], token_re: Any) -> None:
    from .notify import CHANNEL_KEYS, notification_url

    for key in CHANNEL_KEYS:
        if key not in body:
            continue  # omitted keeps the stored secret
        value = body[key]
        if value in ('', None):
            current.pop(key, None)
            continue
        if not isinstance(value, str) or len(value) > 500:
            abort(400, description='알림 채널 값을 확인하세요.')
        if key == 'telegram_token' and not token_re.fullmatch(value.strip()):
            abort(400, description='텔레그램 봇 토큰 형식을 확인하세요.')
        if key.endswith('_url'):
            try:
                notification_url(value)
            except ValueError:
                abort(400, description='알림 주소는 사용자 정보 없는 유효한 HTTPS 주소여야 합니다.')
        current[key] = value.strip()


def _parse_pricing_rates(body: dict[str, Any]) -> tuple[dict[str, float | int], set[str]]:
    rates: dict[str, float | int] = {}
    cleared: set[str] = {
        key
        for key in ('cached', 'cache_write', 'cache_write_5m', 'cache_write_1h')
        if key in body and body[key] is None
    }
    for key in ('input', 'cached', 'output', 'cache_write', 'cache_write_5m', 'cache_write_1h'):
        if body.get(key) is None:
            continue
        if not _number(body[key], 0, 10000):
            abort(400, description='단가는 0~10000 범위의 숫자여야 합니다.')
        rates[key] = body[key]
    if not rates and not cleared and not body.get('delete') and not body.get('hide') and not body.get('unhide'):
        abort(400, description='단가를 입력하세요.')
    return rates, cleared


def _apply_pricing_mutation(
    target: dict[str, Any],
    lower_keys: set[str],
    model: str,
    body: dict[str, Any],
    config: dict[str, Any],
    rates: dict[str, float | int],
    cleared: set[str],
) -> None:
    from .pricing import BUILTIN, _valid, entry_key

    if body.get('hide'):
        target[model] = None
        return
    if body.get('unhide'):
        if model in BUILTIN and model in lower_keys:
            target[model] = 'builtin'
        else:
            target.pop(model, None)
        return
    if body.get('delete'):
        if model in lower_keys:
            target[model] = 'builtin' if model in BUILTIN else None
        else:
            target.pop(model, None)
        return
    table = load_pricing(config)
    resolved_key = entry_key(model, table)
    base_entry = table.get(resolved_key) if resolved_key else None
    entry = edited_rates(base_entry, rates, _today(), remove=cleared)
    if not all(_valid(e) for e in (entry if isinstance(entry, list) else [entry])):
        abort(400, description='입력·출력 단가를 함께 입력하세요.')
    target[model] = entry


def _read_pricing_overrides(config: dict[str, Any]) -> dict[str, Any]:
    path = _pricing_write_path(config)
    if not path:
        return dict(config.get('pricing') or {})
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(path.with_name('pricing.lock'), os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(fd, 'a+') as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            try:
                overrides = json.loads(path.read_text())
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
        if not isinstance(overrides, dict):
            raise ValueError
        return overrides
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        abort(500, description='단가 파일을 읽을 수 없어 백업을 만들지 못했습니다.')
        return {}


def _validate_ended_map(ended: Any, route_re: Any) -> dict[str, dict[str, float | None]]:
    if not isinstance(ended, dict) or len(ended) > 64:
        abort(400, description='구독 종료 목록을 확인하세요.')
    clean: dict[str, dict[str, float | None]] = {}
    for route, info in ended.items():
        if not isinstance(route, str) or not route_re.fullmatch(route) or not isinstance(info, dict):
            abort(400, description='구독 종료 항목이 올바르지 않습니다.')
        since = info.get('since')
        if since is not None and not _number(since, 1, 1e12):
            abort(400, description='구독 종료 시각이 올바르지 않습니다.')
        clean[route] = {'since': float(since) if since is not None else None} if 'since' in info else {}
    return clean


def _parse_import_notify_prefs(raw: Any) -> dict[str, Any]:
    from .notify import EVENTS

    if not isinstance(raw, dict):
        abort(400, description='알림 기본 설정 형식을 확인하세요.')
    prefs: dict[str, Any] = {}
    if 'events' in raw:
        prefs['events'] = _validate_notify_events(raw['events'], EVENTS)
    if 'quiet' in raw:
        prefs['quiet'] = _validate_quiet(raw['quiet'])
    return prefs


def _parse_import_misc(raw_settings: dict[str, Any], patch: dict[str, Any]) -> None:
    from .aliases import validate_aliases
    from .subscriptions import clean_history

    if 'subscription_price_history' in raw_settings:
        raw_hist = raw_settings['subscription_price_history']
        if not isinstance(raw_hist, dict) or len(raw_hist) > 64:
            abort(400, description='구독료 변경 이력을 확인하세요.')
        patch['subscription_price_history'] = clean_history(raw_hist)
    if 'project_aliases' in raw_settings:
        try:
            patch['project_aliases'] = validate_aliases(raw_settings['project_aliases'])
        except ValueError as error:
            abort(400, description=str(error))
    if 'refresh_seconds' in raw_settings:
        rs = raw_settings['refresh_seconds']
        if not _number(rs, 30, 3600):
            abort(400, description='갱신 주기는 30~3600초 범위여야 합니다.')
        patch['refresh_seconds'] = int(rs)
    if 'value_alert_usd' in raw_settings:
        va = raw_settings['value_alert_usd']
        if va is not None and not _number(va, 0, 1000000):
            abort(400, description='월 환산 알림 값을 확인하세요.')
        patch['value_alert_usd'] = va


def _parse_import_settings(raw_settings: dict[str, Any], route_re: Any) -> tuple[dict[str, Any], dict[str, Any] | None]:
    patch: dict[str, Any] = {}
    validators: tuple[tuple[str, Any], ...] = (
        ('subscription_prices', lambda v: _validate_prices(v, route_re)),
        ('ended_subscriptions', lambda v: _validate_ended_map(v, route_re)),
        ('claude_account_names', lambda v: _validate_account_names(v, 'claude-code', route_re)),
        ('antigravity_account_names', lambda v: _validate_account_names(v, 'antigravity', route_re)),
        ('residual_label', lambda v: _validate_residual_label(v, allow_none=True)),
        ('project_budgets', _validate_budgets),
        ('thresholds', lambda v: {**Store.DEFAULT_THRESHOLDS, **_validate_thresholds(v)}),
    )
    for key, validator in validators:
        if key in raw_settings:
            patch[key] = validator(raw_settings[key])
    _parse_import_misc(raw_settings, patch)
    notify_prefs = (
        _parse_import_notify_prefs(raw_settings['notify_preferences']) if 'notify_preferences' in raw_settings else None
    )
    return patch, notify_prefs


class _ConfigRoutes:
    """Bound route handlers for /api/config* and /api/notify/test."""

    def __init__(self, config: dict[str, Any], store: Store, persist: Any, json_object: Any) -> None:
        self.config = config
        self.store = store
        self.persist = persist
        self.json_object = json_object

    def get_config(self) -> Any:
        from .antigravity_accounts import describe as describe_antigravity
        from .claude_accounts import describe
        from .notify import masked
        from .pricing import BUILTIN, entry_key, pricing_origins, rate_for, upcoming_for
        from .store import SUPPORTED_ROUTES
        from .subscriptions import clean_history

        pricing = load_pricing(self.config)
        today = _today()
        since = time.time() - 30 * 86400
        since_ts = int(since // 3600) * 3600 if self.store.table == 'usage_hourly' else since
        with self.store.connect() as c:
            c.execute('BEGIN')
            providers = {
                r[0]: r[1]
                for r in c.execute(f'SELECT model,MAX(provider) FROM {self.store.table} GROUP BY model ORDER BY model')
            }
            models = list(providers)
            routes = set(SUPPORTED_ROUTES) | set(self.config.get('subscription_prices') or {})
            routes.update(r[0] for r in c.execute(f'SELECT DISTINCT route FROM {self.store.table}'))
            claude = describe(c, self.config.get('claude_account_names'), ended_routes(self.config))
            antigravity = describe_antigravity(
                c, self.config.get('antigravity_account_names'), ended_routes(self.config)
            )
            routes.update(a['route'] for a in claude)
            routes.update(a['route'] for a in antigravity)
            usage30 = {
                r[0]: r[1]
                for r in c.execute(
                    f'SELECT model,SUM(uncached_input+cached_input+output+cache_creation) FROM {self.store.table} WHERE ts>=? GROUP BY model',
                    (since_ts,),
                )
            }
            raw_projects = [
                r[0]
                for r in c.execute(
                    f"SELECT project FROM {self.store.table} WHERE project IS NOT NULL AND project!='' "
                    'GROUP BY project ORDER BY SUM(uncached_input+cached_input+output+cache_creation) DESC, project LIMIT 200'
                )
            ]
        upcoming = {m: e for m in {*models, *pricing} if (e := upcoming_for(m, pricing, today))}
        return jsonify(
            subscription_routes=sorted(routes),
            subscription_prices=self.config.get('subscription_prices') or {},
            subscription_price_history=clean_history(self.config.get('subscription_price_history')),
            ended_subscriptions=self.config.get('ended_subscriptions') or {},
            claude_accounts=claude,
            claude_account_names=self.config.get('claude_account_names') or {},
            antigravity_accounts=antigravity,
            antigravity_account_names=self.config.get('antigravity_account_names') or {},
            notify=masked(self.config.get('notify')),
            residual_label=self.config.get('residual_label'),
            project_budgets=self.config.get('project_budgets') or {},
            project_aliases=self.config.get('project_aliases') or {},
            raw_projects=raw_projects,
            model_usage_30d=usage30,
            thresholds=self.store.thresholds,
            pricing={m: r for m, r in pricing.items() if r is not None},
            refresh_seconds=self.config.get('refresh_seconds', 300),
            value_alert_usd=self.config.get('value_alert_usd'),
            upcoming=upcoming,
            today=today,
            pricing_origins=pricing_origins(self.config),
            pricing_builtin=sorted(BUILTIN),
            models=[
                dict(model=m, provider=providers[m], rate=rate_for(m, pricing, today), key=entry_key(m, pricing))
                for m in models
            ],
        )

    def set_prices(self) -> Any:
        from . import webapp as _webapp
        from .subscriptions import MODES, change as price_change, clean_history

        body = self.json_object()
        clean = _validate_prices(body.get('prices'), _webapp.ROUTE_RE)
        mode = body.get('effective', 'now')
        at = body.get('effective_at')
        if mode not in MODES:
            abort(400, description='적용 시점을 확인하세요.')
        now = time.time()
        if mode != 'at':
            at = None
        elif not _number(at, 1, now + 60):
            abort(400, description='적용 시각은 지금 이전이어야 합니다.')

        extra: dict[str, Any] = {}
        if body.get('names') is not None:
            extra['claude_account_names'] = _validate_account_names(body['names'], 'claude-code', _webapp.ROUTE_RE)
        if body.get('antigravity_names') is not None:
            extra['antigravity_account_names'] = _validate_account_names(
                body['antigravity_names'], 'antigravity', _webapp.ROUTE_RE
            )
        if body.get('residual_label') is not None:
            extra['residual_label'] = _validate_residual_label(body['residual_label'])

        ended = body.get('ended')
        if ended is not None and (
            not isinstance(ended, list)
            or len(ended) > 64
            or not all(isinstance(r, str) and _webapp.ROUTE_RE.fullmatch(r) for r in ended)
        ):
            abort(400, description='구독 종료 목록을 확인하세요.')

        def updater(current: dict[str, Any]) -> dict[str, Any]:
            before = current.get('subscription_prices') or {}
            history = clean_history(current.get('subscription_price_history'))
            after = {
                route: price_change(
                    history.get(route), before.get(route), clean.get(route), mode, min(at or now, now), now
                )
                for route in set(history) | set(clean)
            }
            result: dict[str, Any] = {
                'subscription_prices': clean,
                'subscription_price_history': {r: e for r, e in after.items() if e},
                **extra,
            }
            if ended is not None:
                prev_ended = current.get('ended_subscriptions') or {}
                result['ended_subscriptions'] = {r: prev_ended.get(r, {'since': now}) for r in dict.fromkeys(ended)}
            return result

        saved = self.persist(updater)
        return jsonify(
            subscription_prices=clean,
            subscription_price_history=saved.get('subscription_price_history') or {},
            ended_subscriptions=saved.get('ended_subscriptions') or {},
            claude_account_names=saved.get('claude_account_names') or {},
            antigravity_account_names=saved.get('antigravity_account_names') or {},
            residual_label=saved.get('residual_label'),
        )

    def set_pricing(self) -> Any:
        from . import webapp as _webapp
        from .pricing import _read_json

        body = self.json_object()
        model = body.get('model')
        if not isinstance(model, str) or not _webapp.MODEL_RE.fullmatch(model):
            abort(400, description='모델 이름을 확인하세요.')
        rates, cleared = _parse_pricing_rates(body)
        path = _pricing_write_path(self.config)
        with _webapp.pricing_lock:
            if path:
                self._write_pricing_file(path, model, body, rates, cleared)
            else:
                lower_keys = set(_read_json(self.config.get('pricing_file') or ''))
                target = self.config.setdefault('pricing', {})
                _apply_pricing_mutation(target, lower_keys, model, body, self.config, rates, cleared)
        return jsonify(model=model, deleted=bool(body.get('delete')), hidden=bool(body.get('hide')))

    def _write_pricing_file(
        self, path: Path, model: str, body: dict[str, Any], rates: dict[str, float | int], cleared: set[str]
    ) -> None:
        from . import webapp as _webapp
        from .pricing import _read_json

        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(path.with_name('pricing.lock'), os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(fd, 'a+') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                _finish_import(local_path(self.config))
                lower = Path(self.config.get('pricing_file') or Path.home() / '.config/llm-usage/pricing.json')
                lower_keys = set(self.config.get('pricing') or {}) | set(
                    _read_json(lower) if lower.resolve() != path.resolve() else {}
                )
                current: dict[str, Any] = {}
                if path.exists():
                    try:
                        current = json.loads(path.read_text())
                    except ValueError:
                        abort(500, description='pricing.json을 읽지 못했습니다.')
                    if not isinstance(current, dict):
                        abort(500, description='pricing.json을 읽지 못했습니다.')
                _apply_pricing_mutation(current, lower_keys, model, body, self.config, rates, cleared)
                _webapp.atomic_json(path, current)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def set_general(self) -> Any:
        """Validate all fields before publishing the entire general tab in one local.json update."""
        body = self.json_object()
        if set(body) != {'refresh_seconds', 'thresholds', 'value_alert_usd'}:
            abort(400, description='일반 설정 항목을 모두 입력하세요.')
        refresh = body['refresh_seconds']
        if not _int_range(refresh, 30, 3600):
            abort(400, description='갱신 주기는 30~3600초 범위의 정수여야 합니다.')
        alert = body['value_alert_usd']
        if alert is not None and not _number(alert, 0, 1000000):
            abort(400, description='월 환산 알림은 0~1000000 USD 범위이거나 비워 두세요.')
        thresholds = _validate_thresholds(body['thresholds'])
        if thresholds.keys() != body['thresholds'].keys():
            abort(400, description='지원하지 않는 임계값입니다.')
        saved = self.persist(
            lambda current: dict(
                thresholds={**Store.DEFAULT_THRESHOLDS, **(current.get('thresholds') or {}), **thresholds},
                refresh_seconds=refresh,
                value_alert_usd=alert,
            )
        )
        return jsonify({key: saved[key] for key in body})

    def set_thresholds(self) -> Any:
        patch = _validate_thresholds(self.json_object())
        saved = self.persist(
            lambda current: {'thresholds': {**Store.DEFAULT_THRESHOLDS, **(current.get('thresholds') or {}), **patch}}
        )
        return jsonify(thresholds=saved['thresholds'])

    def set_refresh(self) -> Any:
        value = self.json_object().get('refresh_seconds')
        if not _number(value, 30, 3600):
            abort(400, description='갱신 주기는 30~3600초 범위여야 합니다.')
        self.persist({'refresh_seconds': int(value)})
        return jsonify(refresh_seconds=int(value))

    def set_project_budgets(self) -> Any:
        clean = _validate_budgets(self.json_object().get('budgets'))
        self.persist({'project_budgets': clean})
        return jsonify(project_budgets=clean)

    def set_notify(self) -> Any:
        from . import webapp as _webapp
        from .notify import EVENTS, masked

        body = self.json_object()

        def change(latest: dict[str, Any]) -> dict[str, Any]:
            current = dict(latest.get('notify') or {})
            _validate_notify_channels(body, current, _webapp.TELEGRAM_TOKEN_RE)
            if 'events' in body:
                events = _validate_notify_events(body['events'], EVENTS)
                current['events'] = {**(current.get('events') or {}), **events}
            if 'quiet' in body:
                current['quiet'] = _validate_quiet(body['quiet'])
            return {'notify': current}

        saved = self.persist(change)
        return jsonify(masked(saved['notify']))

    def test_notify(self) -> Any:
        from .notify import configured, send

        notify = self.config.get('notify') or {}
        if not configured(notify):
            abort(400, description='설정된 알림 채널이 없습니다.')
        errors = send(notify, 'LLM Usage 알림 테스트', '이 메시지가 보이면 외부 알림이 동작합니다.')
        if errors:
            return jsonify(
                error='전송 실패: ' + ', '.join(f'{k} {v}' for k, v in sorted(errors.items())),
                channels=configured(notify),
                errors=errors,
            ), 502
        return jsonify(channels=configured(notify), errors=errors)

    def set_value_alert(self) -> Any:
        value = self.json_object().get('value_alert_usd')
        if value is not None and not _number(value, 0, 1000000):
            abort(400, description='월 환산 알림은 0~1000000 USD 범위이거나 비워 두세요.')
        self.persist({'value_alert_usd': value})
        return jsonify(value_alert_usd=value)

    def set_project_aliases(self) -> Any:
        from .aliases import validate_aliases

        raw = self.json_object().get('aliases')
        try:
            clean = validate_aliases(raw)
        except ValueError as error:
            abort(400, description=str(error))
        self.persist({'project_aliases': clean})
        return jsonify(project_aliases=clean)

    def export_config(self) -> Any:
        """Export portable non-secret settings and user pricing overrides as JSON."""
        from . import webapp as _webapp
        from .subscriptions import clean_history

        notify = self.config.get('notify') or {}
        notify_prefs: dict[str, Any] = {}
        if isinstance(notify.get('events'), dict):
            notify_prefs['events'] = notify['events']
        if 'quiet' in notify:
            notify_prefs['quiet'] = notify['quiet']

        overrides = _read_pricing_overrides(self.config)
        if not all(_valid_pricing_entry(model, entry, _webapp.MODEL_RE) for model, entry in overrides.items()):
            abort(500, description='단가 파일 형식이 올바르지 않아 백업을 만들지 못했습니다.')
        bundle = jsonify(
            format='llm-usage-config-v1',
            exported_at=datetime.now(KST).isoformat(),
            settings=dict(
                subscription_prices=self.config.get('subscription_prices') or {},
                subscription_price_history=clean_history(self.config.get('subscription_price_history')),
                ended_subscriptions=self.config.get('ended_subscriptions') or {},
                claude_account_names=self.config.get('claude_account_names') or {},
                antigravity_account_names=self.config.get('antigravity_account_names') or {},
                residual_label=self.config.get('residual_label'),
                project_budgets=self.config.get('project_budgets') or {},
                project_aliases=self.config.get('project_aliases') or {},
                thresholds=self.store.thresholds,
                refresh_seconds=self.config.get('refresh_seconds', 300),
                value_alert_usd=self.config.get('value_alert_usd'),
                notify_preferences=notify_prefs,
            ),
            pricing_overrides=overrides,
        )
        content_length = bundle.calculate_content_length()
        if content_length is not None and content_length > BUNDLE_BYTES:
            abort(413, description='설정 백업이 가져오기 용량 한도를 초과합니다.')
        return bundle

    def import_config(self) -> Any:
        """Import a validated non-secret settings & pricing JSON bundle.

        Never accepts or overwrites secret_key, allowed_logins, origin, or notify channel credentials.
        """
        from . import webapp as _webapp

        request.max_content_length = BUNDLE_BYTES
        body = self.json_object()
        if body.get('format') != 'llm-usage-config-v1':
            abort(400, description='지원하지 않는 설정 파일 형식입니다 (llm-usage-config-v1 필요).')
        raw_settings = body.get('settings')
        if raw_settings is not None and not isinstance(raw_settings, dict):
            abort(400, description='settings 필드는 JSON 객체여야 합니다.')
        raw_settings = raw_settings or {}
        if any(k in raw_settings for k in FORBIDDEN_IMPORT_KEYS):
            abort(400, description='인증 정보나 시스템 경로 필드는 가져올 수 없습니다.')

        patch, notify_prefs_patch = _parse_import_settings(raw_settings, _webapp.ROUTE_RE)
        raw_pricing = body.get('pricing_overrides')
        clean_pricing = None
        if raw_pricing is not None:
            if not isinstance(raw_pricing, dict) or not all(
                _valid_pricing_entry(model, entry, _webapp.MODEL_RE) for model, entry in raw_pricing.items()
            ):
                abort(400, description='모델 이름과 단가 형식을 확인하세요.')
            clean_pricing = raw_pricing

        if patch or notify_prefs_patch is not None or clean_pricing is not None:

            def apply_all(current: dict[str, Any]) -> dict[str, Any]:
                merged = dict(patch)
                if notify_prefs_patch is not None:
                    cur_notify = dict(current.get('notify') or {})
                    if 'events' in notify_prefs_patch:
                        cur_notify['events'] = {**(cur_notify.get('events') or {}), **notify_prefs_patch['events']}
                    if 'quiet' in notify_prefs_patch:
                        cur_notify['quiet'] = notify_prefs_patch['quiet']
                    merged['notify'] = cur_notify
                return merged

            self.persist(apply_all, pricing=clean_pricing)

        return jsonify(
            imported=True,
            applied_settings=sorted(
                [*patch.keys(), *(['notify_preferences'] if notify_prefs_patch is not None else [])]
            ),
            applied_pricing=len(clean_pricing) if clean_pricing is not None else 0,
        )


def register_config_routes(app: Any, config: dict[str, Any], store: Store, persist: Any, json_object: Any) -> None:
    """Attach /api/config* and /api/notify/test routes to `app`."""
    routes = _ConfigRoutes(config, store, persist, json_object)
    app.add_url_rule('/api/config', 'get_config', routes.get_config, methods=['GET'])
    app.add_url_rule('/api/config/subscription-prices', 'set_prices', routes.set_prices, methods=['POST'])
    app.add_url_rule('/api/config/pricing', 'set_pricing', routes.set_pricing, methods=['POST'])
    app.add_url_rule('/api/config/general', 'set_general', routes.set_general, methods=['POST'])
    app.add_url_rule('/api/config/thresholds', 'set_thresholds', routes.set_thresholds, methods=['POST'])
    app.add_url_rule('/api/config/refresh', 'set_refresh', routes.set_refresh, methods=['POST'])
    app.add_url_rule('/api/config/project-budgets', 'set_project_budgets', routes.set_project_budgets, methods=['POST'])
    app.add_url_rule('/api/config/notify', 'set_notify', routes.set_notify, methods=['POST'])
    app.add_url_rule('/api/notify/test', 'test_notify', routes.test_notify, methods=['POST'])
    app.add_url_rule('/api/config/value-alert', 'set_value_alert', routes.set_value_alert, methods=['POST'])
    app.add_url_rule('/api/config/project-aliases', 'set_project_aliases', routes.set_project_aliases, methods=['POST'])
    app.add_url_rule('/api/config/export', 'export_config', routes.export_config, methods=['GET'])
    app.add_url_rule('/api/config/import', 'import_config', routes.import_config, methods=['POST'])
