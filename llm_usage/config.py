from collections.abc import Callable, Mapping
from typing import Any
import json
import fcntl
import threading
import tempfile
import os
from pathlib import Path


def config_path() -> Path:
    return Path(os.environ.get('LLM_USAGE_CONFIG', Path.home() / '.config/llm-usage/config.json'))


# Keys the web UI may edit. They are stored in local.json next to the database
# because systemd sandboxes mount ~/.config read-only (ProtectHome=read-only).
LOCAL_KEYS = {
    'subscription_prices',
    'thresholds',
    'refresh_seconds',
    'value_alert_usd',
    'notify',
    'project_budgets',
    'project_aliases',
    'ended_subscriptions',
    'claude_account_names',
    'antigravity_account_names',
    'residual_label',
    'subscription_price_history',
}


def account_names(config: Mapping[str, Any] | None) -> dict[str, str]:
    """Combined user display names for multi-account services (Claude + Antigravity)."""
    cfg = config or {}
    merged: dict[str, str] = {}
    for key in ('claude_account_names', 'antigravity_account_names'):
        raw = cfg.get(key)
        if isinstance(raw, dict):
            merged.update(raw)
    return merged


def local_path(config: Mapping[str, Any]) -> Path:
    return Path(config['database']).parent / 'local.json'


def ended_routes(config: Mapping[str, Any] | None) -> set[str]:
    """Subscriptions the user marked as ended: no quota polling, folded quota cards."""
    ended = (config or {}).get('ended_subscriptions')
    return {route for route in ended if isinstance(route, str)} if isinstance(ended, dict) else set()


def _read_json(path: str | Path) -> dict[str, Any]:
    try:
        loaded = json.loads(Path(path).read_text())
        return loaded if isinstance(loaded, dict) else {}
    except (OSError, ValueError):
        return {}


def with_local(data: Mapping[str, Any]) -> dict[str, Any]:
    """Overlay the web-edited keys stored in local.json on a config mapping."""
    if data.get('database'):
        recover_import(local_path(data))
    local = _read_json(local_path(data)) if data.get('database') else {}
    return {**data, **{key: local[key] for key in LOCAL_KEYS if key in local}}


def local_problem(data: Mapping[str, Any]) -> str | None:
    """Why local.json cannot be used (the error's type), or None. Reading falls back to
    the base settings then, which must be said: alerts, prices and ended subscriptions
    set in the web UI stop applying. A missing file is not a problem."""
    if not data.get('database'):
        return None
    try:
        value = json.loads(local_path(data).read_text())
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        return type(exc).__name__
    return None if isinstance(value, dict) else 'NotAnObject'


def settings() -> dict[str, Any]:
    return with_local(json.loads(config_path().read_text()))


_local_lock = threading.RLock()


def update_local(
    patch: Mapping[str, Any] | Callable[[dict[str, Any]], Mapping[str, Any]],
    config: dict[str, Any],
    *,
    pricing: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Commit a mapping or a current-config -> patch callable before publishing it.

    The stable sidecar inode serializes processes across atomic local.json replaces.
    Reading for a write is strict: a broken/unreadable file must not be overwritten.
    """
    path = local_path(config)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with _local_lock:
        fd = os.open(path.with_name('local.lock'), os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(fd, 'a+') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                recover_import(path)
                try:
                    data = json.loads(path.read_text())
                except FileNotFoundError:
                    data = {}
                if not isinstance(data, dict):
                    raise ValueError('invalid local settings')
                current = {**config, **{k: v for k, v in data.items() if k in LOCAL_KEYS}}
                changes = patch(current) if callable(patch) else patch
                data.update(changes)
                if pricing is None:
                    atomic_json(path, data)
                else:
                    _publish_bundle(path, data, pricing)
                config.update({k: v for k, v in data.items() if k in LOCAL_KEYS})
                return data
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)


def recover_import(local: Any) -> None:
    """Finish recovery after an interrupted two-file restore before serving settings."""
    if local.with_name('.restore-pending').is_dir():
        fd = os.open(local.with_name('pricing.lock'), os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(fd, 'a+b') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            _finish_import(local)


def _finish_import(local: Any) -> None:
    # The pricing writer lock protects both publication and recovery. Moving
    # local.json out of the journal is the commit point.
    pending = local.with_name('.restore-pending')
    if not pending.exists():
        return
    pricing = local.with_name('pricing.json')
    if (pending / local.name).exists() and not (pending / pricing.name).exists():
        previous = pending / 'previous'
        if previous.exists():
            os.replace(previous, pricing)
        elif (pending / 'was-absent').exists():
            pricing.unlink(missing_ok=True)
    with tempfile.TemporaryDirectory(dir=local.parent) as temp:
        os.replace(pending, Path(temp) / 'finished')


def _publish_bundle(local: Any, settings: Any, prices: Any) -> None:
    """Publish staged files under both writer locks, preserving the old pair on failure."""
    pricing = local.with_name('pricing.json')
    pending = local.with_name('.restore-pending')
    fd = os.open(local.with_name('pricing.lock'), os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(fd, 'a+') as lock, tempfile.TemporaryDirectory(dir=local.parent) as temp:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stage = Path(temp) / 'bundle'
        stage.mkdir(mode=0o700)
        atomic_json(stage / local.name, settings)
        atomic_json(stage / pricing.name, prices)
        try:
            os.link(pricing, stage / 'previous')
        except FileNotFoundError:
            (stage / 'was-absent').touch()
        os.replace(stage, pending)
        try:
            os.replace(pending / pricing.name, pricing)
            os.replace(pending / local.name, local)
        finally:
            _finish_import(local)


def atomic_json(path: Any, data: Any) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(data, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
