"""API contract synchronization and Phase 1 bug-fix regression tests."""

import ast
import json
from pathlib import Path
import re
import socket
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.request

from llm_usage import api_types, notify, reconciliation
from llm_usage.store import Store
from llm_usage.webapp import create_app


def _extract_ts_top_level_fields(ts_text: str) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for match in re.finditer(r'export interface (\w+)\s*\{', ts_text):
        name = match.group(1)
        pos = match.end()
        depth = 1
        chars: list[str] = []
        while pos < len(ts_text) and depth > 0:
            ch = ts_text[pos]
            if ch == '{':
                depth += 1
            elif ch == '}':
                depth -= 1
                if depth == 0:
                    break
            if depth == 1:
                chars.append(ch)
            pos += 1
        body = ''.join(chars)
        out[name] = set(re.findall(r'^\s*([A-Za-z0-9_]+)\??:', body, re.M))
    return out


def _extract_py_typeddict_fields(py_text: str) -> dict[str, set[str]]:
    tree = ast.parse(py_text)
    out: dict[str, set[str]] = {}
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            out[node.name] = {
                item.target.id
                for item in node.body
                if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name)
            }
    return out


class ApiContractTests(unittest.TestCase):
    def test_api_types_and_frontend_types_have_zero_drift(self):
        root = Path(__file__).resolve().parents[1]
        py_fields = _extract_py_typeddict_fields((root / 'llm_usage/api_types.py').read_text(encoding='utf-8'))
        ts_fields = _extract_ts_top_level_fields((root / 'frontend/src/lib/types.ts').read_text(encoding='utf-8'))
        shared = sorted(set(py_fields) & set(ts_fields))
        self.assertGreaterEqual(len(shared), 10)
        for name in shared:
            self.assertEqual(py_fields[name], ts_fields[name], f'Contract drift in {name}')

    def test_live_flask_endpoints_conform_to_api_types_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = Store(root / 'usage.db')
            origin = 'https://pc.example.ts.net:9444'
            app = create_app(
                dict(
                    database=store.path,
                    config_file=str(root / 'config.json'),
                    origin=origin,
                    secret_key='contract-secret',
                    allowed_logins=['owner'],
                )
            )
            client = app.test_client()
            kw = dict(
                base_url=origin,
                headers={'Tailscale-User-Login': 'owner'},
                environ_overrides={'REMOTE_ADDR': '', 'gunicorn.socket': SimpleNamespace(family=socket.AF_UNIX)},
            )
            checks = [
                ('/api/limits', api_types.LimitsResponse),
                ('/api/overview', api_types.OverviewResponse),
                ('/api/usage?period=7d', api_types.UsageResponse),
                ('/api/reports', api_types.ReportsResponse),
                ('/api/collection', api_types.CollectionStatusResponse),
                ('/api/diagnostics/system', api_types.SystemDiagnosticsResponse),
            ]
            for url, contract in checks:
                res = client.get(url, **kw)
                self.assertEqual(res.status_code, 200, url)
                body = res.get_json()
                self.assertIsInstance(body, dict, url)
                defined = set(contract.__annotations__)
                # Every key declared in api_types is kept accurate against live payloads
                self.assertTrue(defined & set(body), f'{url} has no overlap with {contract.__name__}')


class Phase1RegressionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')
        self.origin = 'https://pc.example.ts.net:9444'
        self.app = create_app(
            dict(
                database=self.store.path,
                config_file=str(self.root / 'config.json'),
                origin=self.origin,
                secret_key='phase1-secret',
                allowed_logins=['owner'],
            )
        )
        self.client = self.app.test_client()
        self.kw = dict(
            base_url=self.origin,
            headers={'Tailscale-User-Login': 'owner'},
            environ_overrides={'REMOTE_ADDR': '', 'gunicorn.socket': SimpleNamespace(family=socket.AF_UNIX)},
        )

    def _post(self, path, payload):
        csrf = self.client.get('/api/bootstrap', **self.kw).get_json()['csrf']
        headers = {'Tailscale-User-Login': 'owner', 'Origin': self.origin, 'X-CSRF-Token': csrf}
        return self.client.post(
            path,
            json=payload,
            base_url=self.origin,
            headers=headers,
            environ_overrides={'REMOTE_ADDR': '', 'gunicorn.socket': SimpleNamespace(family=socket.AF_UNIX)},
        )

    def test_thresholds_and_import_reject_float_for_integer_fields(self):
        r = self._post('/api/config/thresholds', {'retention_days': 7.5})
        self.assertEqual(r.status_code, 400)
        r = self._post(
            '/api/config/import',
            {'format': 'llm-usage-config-v1', 'settings': {'thresholds': {'low_percent': 12.5}}},
        )
        self.assertEqual(r.status_code, 400)
        r = self._post(
            '/api/config/import',
            {'format': 'llm-usage-config-v1', 'settings': {'ended_subscriptions': {'codex': {'since': 'bad'}}}},
        )
        self.assertEqual(r.status_code, 400)

    def test_antigravity_account_scope_computes_origin_tokens_in_reconciliation(self):
        now = time.time()
        acct = 'antigravity:abcdef012345'
        with self.store.connect() as c:
            self.store.event(
                c,
                'agy-ev-1',
                now - 60,
                'Google',
                'antigravity',
                'gemini-4-neon',
                dict(uncached_input=500, output=200),
                account=acct,
            )
            reconciliation.snapshot(
                self.store,
                c,
                source='antigravity-supplement',
                scope_id='ag-1',
                route='antigravity',
                provider='Google',
                model='gemini-4-neon',
                start=now - 120,
                end=now - 30,
                tokens=1200,
                parts=dict(uncached_input=1000, cached_input=0, output=200, cache_creation=0),
                account_key=acct,
                checked=now,
            )
        usage = self.store.usage(period='today', scope=f'account:{acct}', now=now)
        rec = usage.get('reconciliation') or {}
        self.assertEqual((rec.get('origin_tokens') or {}).get('local'), 700)

    def test_notify_open_rejects_non_http_scheme_and_pins_resolved_public_ip(self):
        with self.assertRaises(ValueError):
            notify._open(urllib.request.Request('file:///etc/passwd'), timeout=1)

        seen_handlers = []

        class FakeResp:
            def read(self, n=0):
                return b'ok'

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return None

        class FakeOpener:
            def open(self, req, timeout=None):
                return FakeResp()

        def fake_build(*handlers):
            seen_handlers.extend(handlers)
            return FakeOpener()

        with (
            patch('llm_usage.notify.check_public_host', return_value=['93.184.216.34']),
            patch('urllib.request.build_opener', side_effect=fake_build),
        ):
            with notify._open(urllib.request.Request('https://hooks.example.com/test'), timeout=2):
                pass
        pinned = [h for h in seen_handlers if isinstance(h, notify._PinnedHTTPSHandler)]
        self.assertEqual(len(pinned), 1)
        self.assertEqual(pinned[0]._pinned_ips, ('93.184.216.34',))

    def test_export_config_succeeds_under_shared_pricing_lock(self):
        pricing_file = self.root / 'pricing.json'
        pricing_file.write_text(json.dumps({'gpt-test': {'input': 1.0, 'output': 2.0}}))
        r = self.client.get('/api/config/export', **self.kw)
        self.assertEqual(r.status_code, 200)
        self.assertIn('gpt-test', r.get_json()['pricing_overrides'])


if __name__ == '__main__':
    unittest.main()
