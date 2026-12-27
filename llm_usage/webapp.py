import hashlib
import hmac
import json
from pathlib import Path
import re
import secrets
import socket
import threading
import time
import traceback
from typing import Any, NoReturn
from urllib.parse import urlsplit

from flask import Flask, Response, abort, jsonify, request, send_from_directory, session
from werkzeug.exceptions import HTTPException

from . import api_types
from .compress import apply_etag_and_compression
from .config import (
    LOCAL_KEYS,
    account_names,
    atomic_json as atomic_json,
    config_path,
    ended_routes,
    local_path,
    recover_import,
    settings,
    update_local,
)
from .store import Store
from .webapp_config import register_config_routes

# Claude account routes are 'claude-code:<hash>'.
ROUTE_RE = re.compile(r'^[a-z0-9_-]{1,40}(:[a-z0-9_-]{1,40})?$')
SESSION_RE = re.compile(r'^[A-Za-z0-9._:/@-]+$')
# Inline style="" attributes are blocked too; the UI sets geometry through the CSSOM.
CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; "
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
)
# Stored names like 'swe-2 (max)' carry a space and parentheses.
MODEL_RE = re.compile(r'^[A-Za-z0-9._/() -]{1,100}$')
# A bot token is '<id>:<secret>'; anything else would break the request URL it is sent in.
TELEGRAM_TOKEN_RE = re.compile(r'[0-9]{1,20}:[A-Za-z0-9_-]{1,120}')
# Serializes pricing.json read-modify-write inside this process.
pricing_lock = threading.Lock()
# Vite production builds emit content-hashed filenames like index-Cg-ogBpw.js.
VITE_HASHED_ASSET_RE = re.compile(r'-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?)$')
_API_CONTRACTS = (
    api_types.LimitsResponse,
    api_types.OverviewResponse,
    api_types.UsageResponse,
    api_types.ReportsResponse,
    api_types.CollectionStatusResponse,
    api_types.SystemDiagnosticsResponse,
    api_types.SimulatorResponse,
)


def asset_version(folder: str | Path) -> str:
    """Content hash of the page assets: a deploy changes the URLs, so browsers may
    keep each version's files instead of refetching them on every visit."""
    root = Path(folder)
    digest = hashlib.sha256()
    for path in sorted(p for p in root.rglob('*') if p.is_file()):
        rel = path.relative_to(root).as_posix()
        digest.update(rel.encode() + b'\0' + path.read_bytes())
    return digest.hexdigest()[:12]


def _payload() -> Any:
    """The request's JSON, or None. Nesting too deep to parse is a bad request, not a crash."""
    try:
        return request.get_json(silent=True)
    except RecursionError:
        abort(400, description='요청 본문을 확인하세요.')


def _json_object() -> dict[str, Any]:
    data = _payload()
    if not isinstance(data, dict):
        abort(400, description='요청 본문은 JSON 객체여야 합니다.')
    return data


def _validate_sim_subscriptions(raw_subs: Any, fallback: dict[str, Any]) -> dict[str, float]:
    if raw_subs is None:
        return fallback
    if not isinstance(raw_subs, dict) or len(raw_subs) > 64:
        raise ValueError('구독료 입력이 올바르지 않습니다.')
    sub_prices: dict[str, float] = {}
    for route, val in raw_subs.items():
        if (
            not isinstance(route, str)
            or not ROUTE_RE.fullmatch(route)
            or isinstance(val, bool)
            or not isinstance(val, (int, float))
            or not 0 <= val <= 100000
        ):
            raise ValueError('구독료 입력이 올바르지 않습니다.')
        sub_prices[route] = float(val)
    return sub_prices


class _WebAppContext:
    """Shared state and route handlers for the Flask application."""

    def __init__(self, app: Flask, config: dict[str, Any], store: Store) -> None:
        self.app = app
        self.config = config
        self.store = store
        self.origin = config['origin'].rstrip('/')
        self.origin_netloc = urlsplit(self.origin).netloc.lower()
        self.web_root = Path(__file__).resolve().parent / 'web'
        self.dist_root = self.web_root / 'dist'
        self.dist_assets = self.dist_root / 'assets'
        self.version = asset_version(self.web_root)
        self.config_lock = threading.RLock()
        self.base_local = {key: config[key] for key in LOCAL_KEYS if key in config}
        self.local_sig: tuple[int, int, int] | None = None
        self._index_sig: tuple[int, int, int] | None = None
        self._index_html: str | None = None
        self.sync_config()

    def _file_sig(self, path: Path) -> tuple[int, int, int] | None:
        try:
            st = path.stat()
            return (st.st_mtime_ns, st.st_size, st.st_ino)
        except OSError:
            return None

    def sync_config(self) -> None:
        """Reload web-edited keys when local.json changes on disk (external edits or other workers)."""
        if not self.config.get('config_file') or not self.config.get('database'):
            return
        lp = local_path(self.config)
        recover_import(lp)
        if self._file_sig(lp) == self.local_sig:
            return
        with self.config_lock:
            sig = self._file_sig(lp)
            if sig == self.local_sig:
                return
            local: dict[str, Any] = {}
            if sig is not None:
                try:
                    loaded = json.loads(lp.read_text())
                except (OSError, ValueError):
                    return
                if not isinstance(loaded, dict):
                    return
                local = loaded
            for key in LOCAL_KEYS:
                if key in local:
                    self.config[key] = local[key]
                elif key in self.base_local:
                    self.config[key] = self.base_local[key]
                else:
                    self.config.pop(key, None)
            self.store.thresholds = {**Store.DEFAULT_THRESHOLDS, **(self.config.get('thresholds') or {})}
            self.local_sig = sig

    def authorize(self) -> None:
        if request.path == '/healthz' and request.remote_addr in ('127.0.0.1', '::1'):
            return
        incoming = request.environ.get('gunicorn.socket')
        if getattr(incoming, 'family', None) != socket.AF_UNIX or request.host.lower() not in (
            'localhost',
            self.origin_netloc,
        ):
            abort(403)
        login = request.headers.get('Tailscale-User-Login')
        if login not in self.config['allowed_logins']:
            abort(403)
        self.sync_config()
        if session.get('login') != login:
            session.clear()
            session.update(login=login, csrf=secrets.token_urlsafe(32))
            session.permanent = True
        if request.method not in ('GET', 'HEAD', 'OPTIONS') and (
            request.headers.get('Origin') != self.origin
            or not request.is_json
            or not hmac.compare_digest(request.headers.get('X-CSRF-Token', '').encode(), session['csrf'].encode())
        ):
            abort(403)

    def headers(self, response: Response) -> Response:
        # Content-hashed Vite assets and matching ?v=<version> URLs are immutable; everything else is no-store.
        is_hashed_asset = request.path.startswith('/assets/') and bool(VITE_HASHED_ASSET_RE.search(request.path))
        cached = (
            request.path.startswith('/assets/')
            and response.status_code == 200
            and (request.args.get('v') == self.version or (is_hashed_asset and 'v' not in request.args))
        )
        response.headers.update(
            {
                'Cache-Control': 'private, max-age=31536000, immutable' if cached else 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'DENY',
                'Referrer-Policy': 'no-referrer',
                'Content-Security-Policy': CSP,
            }
        )
        static_etag = cached or request.path in ('/sw.js', '/manifest.json')
        return apply_etag_and_compression(request, response, cacheable=static_etag)

    def http_error(self, error: HTTPException) -> tuple[Response, int]:
        msg = '본인 Tailscale 계정으로 접속하거나 화면을 새로고침하세요.' if error.code == 403 else error.description
        return jsonify(error=msg), int(error.code or 500)

    def health(self) -> Response:
        return jsonify(ok=True)

    def serve_assets(self, filename: str) -> Response:
        candidate = (self.dist_assets / filename).resolve()
        try:
            if candidate.is_relative_to(self.dist_assets.resolve()) and candidate.is_file():
                return send_from_directory(self.dist_assets, filename)
        except OSError:
            pass
        return send_from_directory(self.web_root, filename)

    def index(self) -> Response:
        refresh_sec = int(self.config.get('refresh_seconds', 300))
        built_index = self.dist_root / 'index.html'
        sig = self._file_sig(built_index)
        if sig is not None:
            if sig != self._index_sig or self._index_html is None:
                self._index_html = built_index.read_text(encoding='utf-8')
                self._index_sig = sig
            html = re.sub(
                r'<meta\s+name="llm-refresh"\s+content="[^"]*"\s*/?>',
                f'<meta name="llm-refresh" content="{refresh_sec}">',
                self._index_html,
                count=1,
            )
            return Response(html, mimetype='text/html; charset=utf-8')
        fallback = (
            '<!doctype html><html lang="ko"><head><meta charset="utf-8">'
            f'<meta name="llm-refresh" content="{refresh_sec}">'
            '<title>LLM Usage</title>'
            '<link rel="manifest" href="/manifest.json">'
            f'<link rel="icon" href="/assets/icon.svg?v={self.version}">'
            '<link rel="apple-touch-icon" href="/assets/icon-192.png"></head>'
            '<body><div id="root">Frontend bundle not built. Run npm run build in frontend/.</div></body></html>'
        )
        return Response(fallback, mimetype='text/html; charset=utf-8')

    def service_worker(self) -> Response:
        return send_from_directory(self.app.static_folder or self.web_root, 'sw.js', mimetype='text/javascript')

    def manifest(self) -> Response:
        return send_from_directory(
            self.app.static_folder or self.web_root, 'manifest.json', mimetype='application/manifest+json'
        )

    def bootstrap(self) -> Response:
        return jsonify(csrf=session['csrf'], refresh_seconds=self.config.get('refresh_seconds', 300))

    def _load_pricing(self) -> dict[str, Any]:
        from .pricing import load_pricing

        return load_pricing(self.config)

    def _unpriced(self, data: dict[str, Any], pricing: dict[str, Any] | None = None) -> list[str]:
        from .pricing import NO_PUBLIC_PRICE, hidden

        table = self._load_pricing() if pricing is None else pricing
        return sorted(
            {
                r['model']
                for r in data.get('rows') or []
                if r.get('est_cost') is None
                and r.get('requests')
                and r['model'] not in NO_PUBLIC_PRICE
                and not hidden(r['model'], table)
            }
        )

    def _refused(self, what: str, error: BaseException, description: str) -> NoReturn:
        frame = traceback.extract_tb(error.__traceback__)[-1]
        self.app.logger.warning(
            '%s request refused: %s at %s:%d', what, type(error).__name__, Path(frame.filename).name, frame.lineno
        )
        abort(400, description=description)

    def _residual_label(self) -> str:
        from .reconciliation import RESIDUAL_LABEL

        return self.config.get('residual_label') or RESIDUAL_LABEL

    def _active_prices(self) -> dict[str, Any]:
        ended = ended_routes(self.config)
        return {
            route: value
            for route, value in (self.config.get('subscription_prices') or {}).items()
            if route not in ended
        }

    def usage(self) -> Response:
        from .record_health import status as record_status

        try:
            as_of = float(request.args['as_of']) if 'as_of' in request.args else None
            pricing = self._load_pricing()
            data = self.store.usage(
                period=request.args.get('period', '7d'),
                start=request.args.get('start'),
                end=request.args.get('end'),
                granularity=request.args.get('granularity', 'day'),
                group=request.args.get('group', 'provider'),
                cumulative=request.args.get('cumulative') == '1',
                pricing=pricing,
                subscriptions=self._active_prices(),
                compare=request.args.get('compare'),
                scope=request.args.get('scope') or None,
                value_alert_usd=self.config.get('value_alert_usd'),
                sections=request.args.get('sections', 'all'),
                as_of=as_of,
                names=account_names(self.config),
                ended=ended_routes(self.config),
                price_history=self.config.get('subscription_price_history'),
                project_aliases=self.config.get('project_aliases'),
            )
            return jsonify(
                {
                    **data,
                    'records': record_status(data['sources'], data['collected_at'], data['scope']),
                    'unpriced_models': self._unpriced(data, pricing),
                    'project_budgets': self.config.get('project_budgets') or {},
                    'project_aliases': self.config.get('project_aliases') or {},
                    'residual_label': self._residual_label(),
                }
                if 'rows' in data
                else data
            )
        except (ValueError, TypeError, OverflowError) as error:
            self._refused('usage', error, '기간 또는 집계 단위를 확인하세요.')

    def overview(self) -> Response:
        from .overview import build

        return jsonify(
            build(
                self.store,
                pricing=self._load_pricing(),
                subscriptions=self.config.get('subscription_prices'),
                ended=self.config.get('ended_subscriptions'),
                names=account_names(self.config),
                project_aliases=self.config.get('project_aliases'),
                price_history=self.config.get('subscription_price_history'),
            )
        )

    def session_search(self) -> Response:
        from .session_search import page

        try:
            return jsonify(page(self.store, request.args, self._load_pricing(), self.config.get('project_aliases')))
        except (ValueError, OverflowError, OSError) as error:
            self._refused('sessions', error, '세션 검색 범위와 정렬 조건을 확인하세요.')

    def session_detail(self) -> Response:
        sid = request.args.get('id', '')
        if not 0 < len(sid) <= 200 or not SESSION_RE.fullmatch(sid):
            abort(400, description='세션 ID를 확인하세요.')
        return jsonify(self.store.session_detail(sid, self._load_pricing()))

    def project_detail(self) -> Response:
        name = request.args.get('name', '')
        if not 0 < len(name) <= 200:
            abort(400, description='프로젝트 이름을 확인하세요.')
        return jsonify(
            self.store.project_detail(
                name,
                pricing=self._load_pricing(),
                budget=(self.config.get('project_budgets') or {}).get(name),
                project_aliases=self.config.get('project_aliases'),
            )
        )

    def simulate_cost(self) -> Response:
        from .simulator import simulate, validate_substitutions

        body = _json_object()
        try:
            subs_rules = validate_substitutions(body.get('substitutions'), MODEL_RE)
            sub_prices = _validate_sim_subscriptions(body.get('subscriptions'), self._active_prices())
            return jsonify(
                simulate(
                    self.store,
                    period=body.get('period') or '30d',
                    as_of=body.get('as_of'),
                    start=body.get('start'),
                    end=body.get('end'),
                    scope=body.get('scope'),
                    substitutions=subs_rules,
                    pricing=self._load_pricing(),
                    subscriptions=sub_prices,
                    ended=ended_routes(self.config),
                    project_aliases=self.config.get('project_aliases'),
                )
            )
        except (ValueError, TypeError, OverflowError) as error:
            self._refused('simulate', error, '시뮬레이션 조건(기간·모델·비율·구독료)을 확인하세요.')

    def diagnostics_system(self) -> Response:
        from .diagnostics import system_diagnostics

        return jsonify(system_diagnostics(self.store))

    def diagnostics_backup(self) -> Any:
        from .diagnostics import trigger_manual_backup

        result, wait = trigger_manual_backup(self.store)
        if result is None:
            return jsonify(ok=False, error=f'백업은 {wait}초 뒤에 다시 실행할 수 있습니다.', retry_after=wait), 429
        if result.get('accepted'):
            return jsonify(result), 202
        if not result.get('ok'):
            return jsonify(ok=False, backup=result, error=result.get('error') or '백업 실패'), 500
        return jsonify(ok=True, backup=result)

    def notify_log(self) -> Response:
        from .notify import recent_log

        return jsonify(log=recent_log(self.store))

    def utilization(self) -> Response:
        from .utilization import build

        days = request.args.get('days', '30')
        if days not in ('7', '30', '90'):
            abort(400, description='구독 분석 기간은 7일, 30일, 90일 중 선택하세요.')
        return jsonify(build(self.store, int(days), self._load_pricing(), self.config))

    def reports(self) -> Response:
        from .monthly import recent as months
        from .overview import current_month_summary, week_facts
        from .reports import recent, this_week
        from .reconciliation import held

        pricing = self._load_pricing()
        now = time.time()
        with held():
            return jsonify(
                reports=[{**r, 'facts': week_facts(r)} for r in recent(self.store)],
                this_week=this_week(self.store, now, pricing),
                months=months(self.store),
                current_month=current_month_summary(
                    self.store,
                    now,
                    pricing=pricing,
                    subscriptions=self.config.get('subscription_prices'),
                    ended=self.config.get('ended_subscriptions'),
                    names=account_names(self.config),
                    price_history=self.config.get('subscription_price_history'),
                ),
            )

    def limits(self) -> Response:
        include_history = request.args.get('history') != '0'
        return jsonify(
            self.store.limits(
                ended=ended_routes(self.config),
                names=account_names(self.config),
                include_history=include_history,
            )
        )

    def codex_activity(self) -> Response:
        from .codex_activity import activity

        try:
            return jsonify(
                activity(
                    self.store,
                    period=request.args.get('period', '7d'),
                    start=request.args.get('start'),
                    end=request.args.get('end'),
                    kind=request.args.get('kind', ''),
                    state=request.args.get('state', ''),
                    search=request.args.get('search', ''),
                    page=request.args.get('page', 1),
                )
            )
        except (ValueError, TypeError, OverflowError) as error:
            self._refused('codex activity', error, '작업 기간 또는 필터를 확인하세요.')

    def codex_activity_detail(self, key: str) -> Response:
        from .codex_activity import task_detail

        try:
            return jsonify(task_detail(self.store, key))
        except ValueError:
            abort(400, description='작업 ID를 확인하세요.')
        except KeyError:
            abort(404, description='현재 계정에서 수집한 작업이 아닙니다.')

    def codex_consumption(self) -> Response:
        from .codex_activity import consumption

        try:
            return jsonify(consumption(self.store, days=request.args.get('days', 7)))
        except (ValueError, TypeError, OverflowError):
            abort(400, description='소비 분석 기간은 7일 또는 30일입니다.')

    def _manual_resource(self, rid: str | None = None, delete: bool = False) -> Response:
        from .resources import Conflict, write_manual

        try:
            return jsonify(write_manual(self.store, _payload(), rid, delete))
        except Conflict as error:
            abort(409, description=str(error))
        except KeyError:
            abort(404, description='수동 기록을 찾을 수 없습니다.')
        except (ValueError, TypeError) as error:
            self._refused('manual resource', error, '입력값·단위·적용 범위·연결 자원을 확인하세요.')

    def add_resource(self) -> Response:
        return self._manual_resource()

    def edit_resource(self, rid: str) -> Response:
        return self._manual_resource(rid)

    def delete_resource(self, rid: str) -> Response:
        return self._manual_resource(rid, True)

    def collection(self) -> Response:
        from .provider_status import payload as provider_status

        with self.store.connect() as c:
            c.execute('BEGIN')
            return jsonify(
                follow_up=self.store.state(c, 'refresh_follow_up'),
                collector=self.store.state(c, 'collector', {}),
                backup=self.store.state(c, 'backup', {}),
                verify=self.store.state(c, 'verify', {}),
                telemetry=self.store.state(
                    c, 'telemetry:received', dict(checked=None, accepted=0, pending=0, status='unavailable')
                ),
                requested=self.store.state(c, 'refresh_requested', 0),
                completed=self.store.state(c, 'refresh_completed', 0),
                request_id=self.store.state(c, 'refresh_request_id', 0),
                completed_id=self.store.state(c, 'refresh_completed_id', 0),
                provider_status=provider_status(self.store, self.config),
            )

    def refresh(self) -> tuple[Response, int]:
        from .diagnostics import validate_refresh_targets

        body = _json_object()
        if body.keys() - {'targets'}:
            abort(400, description='갱신 대상 필드를 확인하세요.')
        try:
            targets = validate_refresh_targets(body.get('targets'))
        except ValueError as error:
            self._refused('refresh', error, '갱신 대상을 확인하세요.')
        with self.store.connect() as c:
            c.execute('BEGIN IMMEDIATE')
            requested = self.store.state(c, 'refresh_requested', 0)
            request_id = self.store.state(c, 'refresh_request_id', 0)
            completed_id = self.store.state(c, 'refresh_completed_id', 0)
            pending = request_id > completed_id
            previous = (
                self.store.state(c, 'refresh_targets', None)
                if pending
                else self.store.state(c, 'refresh_completed_targets', [])
            )
            covered = previous is None or (targets is not None and set(targets).issubset(previous))
            if request_id and covered and (pending or time.time() - requested < 10):
                targets = previous
            else:
                if pending and targets is not None:
                    targets = list(dict.fromkeys([*previous, *targets]))
                requested = time.time()
                self.store.save_state(c, 'refresh_requested', requested)
                self.store.save_state(c, 'refresh_targets', targets)
                request_id += 1
                self.store.save_state(c, 'refresh_request_id', request_id)
        return jsonify(accepted=True, requested=requested, request_id=request_id, targets=targets or ['all']), 202

    def persist(self, patch: Any, *, pricing: Any = None) -> dict[str, Any]:
        with self.config_lock:
            try:
                if self.config.get('config_file'):
                    update_local(patch, self.config, pricing=pricing)
                    self.local_sig = self._file_sig(local_path(self.config))
                else:
                    changes = patch(dict(self.config)) if callable(patch) else dict(patch)
                    if pricing is not None:
                        changes['pricing'] = pricing
                    self.config.update(changes)
            except (OSError, ValueError):
                abort(500, description='설정을 저장하지 못했습니다. 저장 상태와 권한을 확인하세요.')
            self.store.thresholds = {**Store.DEFAULT_THRESHOLDS, **(self.config.get('thresholds') or {})}
            return dict(self.config)


def create_app(config: dict[str, Any] | None = None) -> Flask:
    if config is None:
        config = settings()
        config['config_file'] = str(config_path())
    if config.get('config_file') and 'pricing_file' not in config:
        config['pricing_file'] = str(Path(config['config_file']).parent / 'pricing.json')
    store = Store(config['database'], thresholds=config.get('thresholds'), defer_heavy=True)
    app = Flask(__name__, static_folder=None)
    ctx = _WebAppContext(app, config, store)
    app.static_folder = str(ctx.web_root)
    app.config.update(
        SECRET_KEY=config['secret_key'],
        SESSION_COOKIE_NAME='llm_usage_session',
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SECURE=True,
        SESSION_COOKIE_SAMESITE='Strict',
        PERMANENT_SESSION_LIFETIME=3600,
        MAX_CONTENT_LENGTH=65536,
    )
    app.before_request(ctx.authorize)
    app.after_request(ctx.headers)
    app.register_error_handler(HTTPException, ctx.http_error)
    rules: list[tuple[str, str, Any, list[str]]] = [
        ('/healthz', 'health', ctx.health, ['GET']),
        ('/assets/<path:filename>', 'serve_assets', ctx.serve_assets, ['GET']),
        ('/', 'index', ctx.index, ['GET']),
        ('/sw.js', 'service_worker', ctx.service_worker, ['GET']),
        ('/manifest.json', 'manifest', ctx.manifest, ['GET']),
        ('/api/bootstrap', 'bootstrap', ctx.bootstrap, ['GET']),
        ('/api/usage', 'usage', ctx.usage, ['GET']),
        ('/api/overview', 'overview', ctx.overview, ['GET']),
        ('/api/sessions', 'session_search', ctx.session_search, ['GET']),
        ('/api/session', 'session_detail', ctx.session_detail, ['GET']),
        ('/api/project', 'project_detail', ctx.project_detail, ['GET']),
        ('/api/simulate', 'simulate_cost', ctx.simulate_cost, ['POST']),
        ('/api/diagnostics/system', 'diagnostics_system', ctx.diagnostics_system, ['GET']),
        ('/api/diagnostics/backup', 'diagnostics_backup', ctx.diagnostics_backup, ['POST']),
        ('/api/notify/log', 'notify_log', ctx.notify_log, ['GET']),
        ('/api/utilization', 'utilization', ctx.utilization, ['GET']),
        ('/api/reports', 'reports', ctx.reports, ['GET']),
        ('/api/limits', 'limits', ctx.limits, ['GET']),
        ('/api/codex/activity', 'codex_activity', ctx.codex_activity, ['GET']),
        ('/api/codex/activity/<key>', 'codex_activity_detail', ctx.codex_activity_detail, ['GET']),
        ('/api/codex/consumption', 'codex_consumption', ctx.codex_consumption, ['GET']),
        ('/api/resources/manual', 'add_resource', ctx.add_resource, ['POST']),
        ('/api/resources/manual/<rid>', 'edit_resource', ctx.edit_resource, ['PATCH']),
        ('/api/resources/manual/<rid>', 'delete_resource', ctx.delete_resource, ['DELETE']),
        ('/api/collection', 'collection', ctx.collection, ['GET']),
        ('/api/refresh', 'refresh', ctx.refresh, ['POST']),
    ]
    for rule, endpoint, view_fn, methods in rules:
        app.add_url_rule(rule, endpoint, view_fn, methods=methods)
    register_config_routes(app, config, store, ctx.persist, _json_object)
    return app
