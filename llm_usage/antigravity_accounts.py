"""Antigravity accounts by home directory (default + Paseo zerosub / configured). Opaque keys only.

One Antigravity service, several Google subscription accounts. Each account has an
internal route: 'antigravity' stays bound to the account the database already knew;
every other account is 'antigravity:<12 hex of its key>'. Limits and sources are
stored per account route; usage events keep route 'antigravity' and carry the
account route in events.account.

Only hashed account identity, auth_method and token expiry are retained.
Emails, display labels from zerosub state and tokens are never stored.
"""

from datetime import datetime
import json
import os
from pathlib import Path
from typing import Any
import re
import time
import contextlib

FAMILY = 'antigravity'
SAFE_NAME = re.compile(r'^[A-Za-z0-9._-]{1,80}$')
AUTH_RELATIVE = Path('.gemini/antigravity-cli/antigravity-oauth-token')


def is_antigravity(route):
    return route == FAMILY or (isinstance(route, str) and route.startswith(FAMILY + ':'))


def family(route):
    return FAMILY if is_antigravity(route) else route


def suffix(route):
    """'' for the original account, ':<hash>' for another account route."""
    return route[len(FAMILY) :] if is_antigravity(route) else ''


def account_source(route):
    """The Paseo zerosub cache source for an Antigravity quota route."""
    return 'antigravity-zerosub' + suffix(route) if is_antigravity(route) else route


def source_label(name, labels):
    """'antigravity-zerosub:<hash>' as 'antigravity-zerosub · <label>' when named."""
    m = re.fullmatch(r'(antigravity(?:-[a-z0-9-]+)?):([0-9a-f]{12})', name or '')
    label = m and (labels or {}).get(FAMILY + ':' + m[2])
    return f'{m[1]} · {label}' if label else name


def account_key(identity):
    """Opaque SHA-256 account key matching resources.observe_account for 'antigravity'."""
    from .resources import key

    return key(FAMILY, identity)


def route_for(key, primary):
    return FAMILY if key == primary else FAMILY + ':' + key[:12]


def initialize(c):
    c.execute(
        '''CREATE TABLE IF NOT EXISTS antigravity_accounts (
        route TEXT PRIMARY KEY, account_key TEXT, first_seen REAL NOT NULL,
        last_seen REAL NOT NULL, data TEXT NOT NULL)'''
    )


def _is_windows_path(value):
    return bool(re.match(r'^/mnt/[A-Za-z]/', str(value)))


def paseo_dirs(settings):
    """Paseo data directories to inspect for zerosub homes and quota cache.

    Isolated configs without `homes` or `paseo_home` never scan the process HOME.
    """
    raw = []
    if isinstance(settings.get('paseo_home'), str) and settings['paseo_home']:
        raw.append(Path(settings['paseo_home']))
    else:
        raw.extend(
            Path(value) / '.paseo'
            for value in settings.get('homes') or []
            if isinstance(value, str) and Path(value).is_absolute() and not _is_windows_path(value)
        )
    seen = set()
    result = []
    for path in raw:
        try:
            real = os.path.realpath(path)
        except (OSError, ValueError):
            continue
        if real not in seen:
            seen.add(real)
            result.append(path)
    return result


def _zerosub_accounts(paseo_dir):
    """Read non-secret Antigravity entries from zerosub/state.json. Emails are hashed immediately."""
    state_file = Path(paseo_dir) / 'zerosub' / 'state.json'
    try:
        data = json.loads(state_file.read_text())
    except FileNotFoundError:
        return []
    if not isinstance(data, dict) or not isinstance(data.get('accounts'), list):
        raise ValueError('invalid zerosub accounts')
    entries = []
    for acct in data['accounts']:
        if not isinstance(acct, dict) or acct.get('family') != FAMILY:
            continue
        aid = acct.get('id')
        if not isinstance(aid, str) or not SAFE_NAME.match(aid):
            continue
        email = acct.get('email')
        email_key = (
            account_key(email.strip().lower())
            if isinstance(email, str) and '@' in email and len(email.strip()) <= 254
            else None
        )
        entries.append(
            dict(
                id=aid,
                kind=acct.get('kind') if isinstance(acct.get('kind'), str) else None,
                home=acct.get('home') if isinstance(acct.get('home'), str) else None,
                email_key=email_key,
                disabled=bool(acct.get('disabled')),
            )
        )
    return entries


def _configured_homes(settings):
    found = []
    configured_linux_roots = []
    if isinstance(settings.get('antigravity_auth'), str) and settings['antigravity_auth']:
        auth_path = Path(settings['antigravity_auth'])
        if auth_path.is_absolute():
            home_path = (
                auth_path.parents[2]
                if len(auth_path.parents) >= 3
                and auth_path.parent.name == 'antigravity-cli'
                and auth_path.parent.parent.name == '.gemini'
                else auth_path.parent
            )
            found.append(
                dict(
                    path=str(home_path),
                    auth_file=auth_path,
                    kind='default',
                    name='~/.gemini',
                    zerosub_id=None,
                    zerosub_email_key=None,
                )
            )
    linux_seen = bool(found)
    for value in settings.get('homes') or []:
        if not isinstance(value, str) or not Path(value).is_absolute():
            continue
        home = Path(value)
        if _is_windows_path(home):
            found.append(
                dict(
                    path=str(home),
                    auth_file=None,
                    kind='windows',
                    name='Windows',
                    zerosub_id=None,
                    zerosub_email_key=None,
                )
            )
            continue
        configured_linux_roots.append(home)
        kind = 'configured' if linux_seen else 'default'
        linux_seen = True
        found.append(
            dict(
                path=str(home),
                auth_file=home / AUTH_RELATIVE,
                kind=kind,
                name='~/.gemini' if kind == 'default' else home.name,
                zerosub_id=None,
                zerosub_email_key=None,
            )
        )
    for value in settings.get('antigravity_homes') or []:
        if not isinstance(value, str):
            continue
        folder = Path(value)
        if folder.is_absolute() and SAFE_NAME.match(folder.name):
            found.append(
                dict(
                    path=str(folder),
                    auth_file=folder / AUTH_RELATIVE,
                    kind='configured',
                    name=folder.name,
                    zerosub_id=None,
                    zerosub_email_key=None,
                )
            )
    return found, configured_linux_roots


def _discover_paseo_dir(paseo_dir, settings, found, allowed_roots, errors):
    paseo_real = os.path.realpath(paseo_dir)
    try:
        zs_accounts = _zerosub_accounts(paseo_dir)
    except (OSError, ValueError):
        if errors is not None:
            errors.append(paseo_dir)
        zs_accounts = None
    by_real = {}
    main_entry = None
    for entry in zs_accounts or []:
        if entry['kind'] == 'main' and not entry['home']:
            main_entry = entry
        elif entry['home']:
            with contextlib.suppress(OSError, ValueError):
                by_real[os.path.realpath(entry['home'])] = entry
    main_home = next((h for h in found if os.path.realpath(Path(h['path']) / '.paseo') == paseo_real), None)
    if main_home is None and settings.get('paseo_home'):
        main_home = next((h for h in found if h['kind'] == 'default'), None)
    if main_home is not None and zs_accounts is not None:
        main_home['paseo_dir'] = paseo_dir
        main_home['zerosub_id'] = main_entry['id'] if main_entry else 'antigravity-main'
        main_home['zerosub_email_key'] = (main_entry or {}).get('email_key')
    try:
        subdirs = sorted((paseo_dir / 'zerosub' / 'homes').glob('antigravity-*'))
    except OSError:
        subdirs = []
    for folder in subdirs:
        if not folder.is_dir() or not SAFE_NAME.match(folder.name):
            continue
        try:
            real = os.path.realpath(folder)
        except (OSError, ValueError):
            continue
        entry = by_real.get(real)
        found.append(
            dict(
                path=str(folder),
                auth_file=folder / AUTH_RELATIVE,
                kind='zerosub',
                paseo_dir=paseo_dir,
                name=folder.name,
                zerosub_id=(entry or {}).get('id') or folder.name,
                zerosub_email_key=(entry or {}).get('email_key'),
            )
        )
    for real, entry in by_real.items():
        folder = Path(entry['home'])
        if not folder.is_absolute() or not SAFE_NAME.match(folder.name) or not folder.is_dir():
            continue
        inside = real.startswith(paseo_real + os.sep) or any(
            real == root or real.startswith(root + os.sep) for root in allowed_roots
        )
        if inside:
            found.append(
                dict(
                    path=str(folder),
                    auth_file=folder / AUTH_RELATIVE,
                    kind='zerosub',
                    paseo_dir=paseo_dir,
                    name=folder.name,
                    zerosub_id=entry['id'],
                    zerosub_email_key=entry['email_key'],
                )
            )


def _dedupe_homes(found):
    unique = {}
    for home in found:
        try:
            real = os.path.realpath(home['path'])
        except (OSError, ValueError):
            continue
        refs = []
        if home.get('paseo_dir') and home.get('zerosub_id'):
            refs.append((home['paseo_dir'], home['zerosub_id'], home['zerosub_email_key']))
        existing = unique.get(real)
        if existing is None:
            home['cache_refs'] = refs
            unique[real] = home
        else:
            existing['cache_refs'].extend(refs)
            if not existing.get('zerosub_id') and home.get('zerosub_id'):
                existing['zerosub_id'] = home['zerosub_id']
                existing['paseo_dir'] = home['paseo_dir']
            if not existing.get('zerosub_email_key') and home.get('zerosub_email_key'):
                existing['zerosub_email_key'] = home['zerosub_email_key']
    return list(unique.values())


def home_candidates(settings, errors=None):
    """Default home first, then configured, zerosub-managed and Windows homes."""
    found, configured_linux_roots = _configured_homes(settings)
    if settings.get('antigravity_discover_homes', True):
        allowed_roots = [os.path.realpath(r) for r in configured_linux_roots]
        for paseo_dir in paseo_dirs(settings):
            _discover_paseo_dir(paseo_dir, settings, found, allowed_roots, errors)
    return _dedupe_homes(found)


_identities: dict[str, Any] = {}


def identity_of(auth_file):
    """(opaque account_key, auth_method, expiry_ts, has_token). Tokens and emails are dropped."""
    if not auth_file:
        return None, None, None, False
    try:
        stat = os.stat(auth_file)
        sig = (str(auth_file), stat.st_mtime_ns, stat.st_size)
        if sig in _identities:
            return _identities[sig]
        data = json.loads(Path(auth_file).read_text())
    except (OSError, ValueError, TypeError):
        return None, None, None, False
    if not isinstance(data, dict):
        return None, None, None, False
    email = data.get('id_token_email')
    key = (
        account_key(email.strip().lower())
        if isinstance(email, str) and '@' in email and len(email.strip()) <= 254
        else None
    )
    raw_method = data.get('auth_method')
    auth_method = (
        raw_method if isinstance(raw_method, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,32}', raw_method) else None
    )
    tok = data.get('token') if isinstance(data.get('token'), dict) else {}
    access_token = tok.get('access_token')
    has_token = isinstance(access_token, str) and bool(access_token.strip())
    expires = None
    raw_expiry = tok.get('expiry')
    if raw_expiry is not None:
        try:
            if isinstance(raw_expiry, (int, float)) and not isinstance(raw_expiry, bool):
                expires = raw_expiry / 1000 if raw_expiry > 1e11 else float(raw_expiry)
            elif isinstance(raw_expiry, str):
                expires = datetime.fromisoformat(raw_expiry.replace('Z', '+00:00')).timestamp()
        except (TypeError, ValueError, AttributeError):
            expires = None
    found = (key, auth_method, expires, has_token)
    if len(_identities) > 64:
        _identities.clear()
    _identities[sig] = found
    return found


def inspect(home):
    """Opaque identity key, auth method and token expiry of one home. Tokens/emails dropped."""
    key, auth_method, expires, has_token = identity_of(home.get('auth_file'))
    if key is None and home.get('zerosub_email_key'):
        key = home['zerosub_email_key']
    legacy_key = None
    if key is None and home.get('kind') == 'zerosub' and home.get('zerosub_id'):
        legacy_key = account_key(('zerosub-home', home['zerosub_id']))
        key = account_key(('zerosub-home', os.path.realpath(home['paseo_dir']), home['zerosub_id']))
    info = {k: v for k, v in home.items() if k != 'zerosub_email_key'}
    info['legacy_key'] = legacy_key
    info.update(key=key, auth_method=auth_method, expires=expires, has_token=has_token)
    return info


def bind_primary(store, c, homes):
    """The account that keeps route 'antigravity': the one the database already
    identified, else an unassigned default login. A known route never changes."""
    primary = store.state(c, 'antigravity_primary_account')
    if primary:
        return primary
    from .resources import account

    owner = account(c, FAMILY)
    primary = (
        owner['account_key']
        if owner and owner['account_key']
        else next((h['key'] for h in homes if h['kind'] == 'default' and h['key']), None)
    )
    remembered = store.state(c, 'antigravity_accounts:unbound-keys', []) or []
    secondary = set(remembered)
    secondary.update(
        r[0]
        for r in c.execute(
            'SELECT account_key FROM antigravity_accounts WHERE route<>? AND account_key IS NOT NULL', (FAMILY,)
        )
    )
    if primary in secondary:
        primary = None
    if primary:
        store.save_state(c, 'antigravity_primary_account', primary)
    else:
        secondary.update(h['key'] for h in homes if h['key'])
        if sorted(secondary) != remembered:
            store.save_state(c, 'antigravity_accounts:unbound-keys', sorted(secondary))
    return primary


def eligible_homes(c, homes, store=None):
    """Skip pending Paseo logins. Reconciliation passes no store and never writes bindings."""
    known = {row[0] for row in c.execute('SELECT account_key FROM antigravity_accounts')}

    # Pre-directory-scoping fallback keys contained only the zerosub ID. Reuse one
    # for its sole identifiable home, and remember that binding if another home appears.
    groups = {}
    for home in homes:
        if home['legacy_key']:
            groups.setdefault(home['legacy_key'], []).append(home)
    for legacy, matches in groups.items():
        state_key = 'antigravity-legacy-home:' + legacy
        row = c.execute('SELECT data FROM state WHERE key=?', (state_key,)).fetchone()
        bound = json.loads(row[0]) if row else None
        if bound is None and len(matches) == 1 and legacy in known:
            bound = matches[0]['key']
            if store is not None:
                store.save_state(c, state_key, bound)
        for home in matches:
            if home['key'] == bound:
                home['key'] = legacy

    return [
        home
        for home in homes
        if home['kind'] != 'zerosub'
        or home['key'] in known
        or (home['key'] and not home['legacy_key'] and home['has_token'])
    ]


def accounts(store, settings, now=None):
    """Discovered Antigravity account contexts; updates the antigravity_accounts registry."""
    now = now or time.time()
    errors = []
    homes = [inspect(h) for h in home_candidates(settings, errors)]
    contexts = []
    with store.connect() as c:
        source = 'antigravity-zerosub-state'
        if errors:
            store.source_changed(c, source, 'error', f'Paseo 계정 상태 파일 읽기 또는 형식 오류 {len(errors)}개')
        elif c.execute('SELECT 1 FROM sources WHERE name=?', (source,)).fetchone():
            store.source_changed(c, source, 'ok', 'Paseo 계정 탐색 완료')
        homes = eligible_homes(c, homes, store)
        primary = bind_primary(store, c, homes)
        groups = {}
        for home in homes:
            if home['key']:
                groups.setdefault(home['key'], []).append(home)
        for key, members in groups.items():
            route = route_for(key, primary)
            best = max(
                members,
                key=lambda h: (
                    h['kind'] == 'default',
                    bool(h['has_token']),
                    (h['expires'] or 0) > now,
                    h['expires'] or 0,
                ),
            )
            zerosub_ids = list(dict.fromkeys(h['zerosub_id'] for h in members if h.get('zerosub_id')))
            auth_method = next((h['auth_method'] for h in ([best, *members]) if h.get('auth_method')), None)
            contexts.append(
                dict(
                    route=route,
                    key=key,
                    home=best,
                    homes=members,
                    cache_refs=sorted(
                        {
                            (directory, aid)
                            for h in members
                            for directory, aid, email_key in h['cache_refs']
                            if email_key is None or email_key == key
                        }
                    ),
                    zerosub_ids=zerosub_ids,
                    auth_method=auth_method,
                )
            )
            previous = c.execute('SELECT first_seen FROM antigravity_accounts WHERE route=?', (route,)).fetchone()
            data = dict(
                primary=route == FAMILY,
                auth_method=auth_method,
                homes=[dict(kind=h['kind'], name=h['name']) for h in members],
                zerosub_ids=zerosub_ids,
                token_valid=bool(best and best['has_token'] and (best['expires'] is None or best['expires'] > now)),
            )
            c.execute(
                'INSERT OR REPLACE INTO antigravity_accounts VALUES (?,?,?,?,?)',
                (route, key, previous[0] if previous else now, now, json.dumps(data, ensure_ascii=False)),
            )
            if previous is None:
                store.bump_data_version(c)
    contexts.sort(key=lambda ctx: (ctx['route'] != FAMILY, ctx['route']))
    return contexts


def home_routes(store, settings, now=None):
    """Map os.path.realpath(home_path) -> Antigravity account route (and refresh registry)."""
    ctxs = accounts(store, settings, now=now)
    mapping = {}
    for ctx in ctxs:
        for h in ctx['homes']:
            with contextlib.suppress(OSError, ValueError):
                mapping[os.path.realpath(h['path'])] = ctx['route']
    return mapping, ctxs


def registry(c):
    rows = []
    for row in c.execute('SELECT * FROM antigravity_accounts ORDER BY route'):
        try:
            data = json.loads(row['data'])
        except ValueError:
            data = {}
        rows.append(
            dict(
                route=row['route'],
                account_key=row['account_key'],
                first_seen=row['first_seen'],
                last_seen=row['last_seen'],
                **data,
            )
        )
    rows.sort(key=lambda r: (r['route'] != FAMILY, r['first_seen'], r['route']))
    return rows


def labels(rows, names=None):
    """User names first, else '계정'; duplicates get a short distinguishing suffix."""
    names = names if isinstance(names, dict) else {}
    result = {}
    for row in rows:
        name = names.get(row['route'])
        name = name.strip() if isinstance(name, str) and name.strip() else None
        result[row['route']] = name or '계정'
    counts = {}
    for value in result.values():
        counts[value] = counts.get(value, 0) + 1
    for route, value in list(result.items()):
        if counts[value] > 1:
            result[route] = value + (' · 기본' if route == FAMILY else ' · ' + route[-4:])
    return result


def describe(c, names=None, ended=()):
    """Registry rows with display labels for the API (no keys, no emails)."""
    names = names if isinstance(names, dict) else {}
    rows = registry(c)
    named = labels(rows, names)
    out = []
    for row in rows:
        custom = names.get(row['route'])
        out.append(
            dict(
                route=row['route'],
                label=named[row['route']],
                primary=row['route'] == FAMILY,
                homes=row.get('homes') or [],
                zerosub_ids=row.get('zerosub_ids') or [],
                token_valid=row.get('token_valid'),
                first_seen=row['first_seen'],
                last_seen=row['last_seen'],
                ended=row['route'] in set(ended or ()),
                custom_name=custom.strip() if isinstance(custom, str) and custom.strip() else None,
            )
        )
    return out
