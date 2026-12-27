"""API contract synchronization and Phase 1 bug-fix regression tests."""

from functools import cache
import math
import json
from pathlib import Path
import re
import socket
import tempfile
import time
from types import SimpleNamespace, UnionType
from typing import Any, Literal, get_args, get_origin, get_type_hints, is_typeddict
import unittest
from unittest.mock import patch
import urllib.request

from llm_usage import api_types, notify, reconciliation
from llm_usage.store import Store
from llm_usage.webapp import create_app


def _ts_interfaces(text):
    """Top-level interface fields and optionality. Real samples are also compiled by browser CI."""
    result = {}
    for match in re.finditer(r'export interface (\w+)(?: extends (\w+))?\s*\{', text):
        name, parent = match.groups()
        fields = dict(result.get(parent, {}))
        depth = 1
        for line in text[match.end() :].splitlines():
            if depth == 1:
                field = re.match(r'\s*(\w+)(\??):', line)
                if field:
                    fields[field[1]] = not bool(field[2])
            depth += line.count('{') - line.count('}')
            if not depth:
                break
        result[name] = fields
    return result


@cache
def _fields(contract):
    return get_type_hints(contract)


def assert_contract(value, contract, path='response'):
    """Validate the JSON wire shape without relying on Python's bool-is-int rule."""
    if contract is Any:
        return
    origin = get_origin(contract)
    args = get_args(contract)
    if is_typeddict(contract) and isinstance(value, dict):
        fields = _fields(contract)
        missing = contract.__required_keys__ - value.keys()
        extra = value.keys() - fields.keys()
        if missing or extra:
            raise AssertionError(f'{path} missing {sorted(missing)}, undeclared {sorted(extra)}')
        for k, v in value.items():
            assert_contract(v, fields[k], f'{path}.{k}')
        return
    if origin is list and isinstance(value, list):
        for i, v in enumerate(value):
            assert_contract(v, args[0], f'{path}[{i}]')
        return
    if origin is dict and isinstance(value, dict):
        for k, v in value.items():
            assert_contract(k, args[0], path)
            assert_contract(v, args[1], f'{path}.{k}')
        return
    if origin is UnionType:
        for option in args:
            try:
                assert_contract(value, option, path)
                return
            except AssertionError:
                continue
    elif origin is Literal and value in args:
        return
    elif contract is float and type(value) in (int, float) and math.isfinite(value):
        return
    elif contract in (type(None), int, str, bool) and type(value) is contract:
        return
    raise AssertionError(f'{path} expected {contract}, received {type(value).__name__}')


ENDPOINTS = {
    '/api/limits': api_types.LimitsResponse,
    '/api/limits?history=0': api_types.LimitsResponse,
    '/api/limits?summary=1': api_types.LimitsResponse,
    '/api/overview': api_types.OverviewResponse,
    '/api/usage?period=7d': api_types.UsageResponse,
    '/api/usage?period=7d&sections=calendar': api_types.UsageCalendarResponse,
    '/api/usage?period=7d&sections=core': api_types.UsageCoreResponse,
    '/api/usage?period=7d&sections=projects': api_types.UsageProjectsResponse,
    '/api/usage?period=7d&sections=efficiency': api_types.UsageEfficiencyResponse,
    '/api/sessions?start=2025-01-01T00:00:00Z&end_exclusive=2027-01-01T00:00:00Z': api_types.SessionPage,
    '/api/utilization?days=7': api_types.UtilizationResponse,
    '/api/reports': api_types.ReportsResponse,
    '/api/collection': api_types.CollectionStatusResponse,
    '/api/diagnostics/system': api_types.SystemDiagnosticsResponse,
    '/api/config': api_types.ConfigResponse,
    '/api/session?id=sample': api_types.SessionDetailResponse,
    '/api/project?name=test': api_types.ProjectDetailResponse,
    '/api/codex/activity': api_types.CodexActivityResponse,
    '/api/codex/consumption': api_types.CodexConsumptionResponse,
}


class ApiContractTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')
        origin = 'https://pc.example.ts.net:9444'
        app = create_app(
            dict(
                database=self.store.path,
                config_file=str(self.root / 'config.json'),
                origin=origin,
                secret_key='contract-secret',
                allowed_logins=['owner'],
            )
        )
        self.client = app.test_client()
        self.kw = dict(
            base_url=origin,
            headers={'Tailscale-User-Login': 'owner'},
            environ_overrides={'REMOTE_ADDR': '', 'gunicorn.socket': SimpleNamespace(family=socket.AF_UNIX)},
        )

    def get(self, url):
        res = self.client.get(url, **self.kw)
        self.assertEqual(res.status_code, 200, url)
        return res.get_json()

    def test_api_types_and_frontend_types_have_zero_drift(self):
        root = Path(__file__).resolve().parents[1]
        ts = _ts_interfaces((root / 'frontend/src/lib/types.ts').read_text(encoding='utf-8'))
        shared = {k: v for k, v in vars(api_types).items() if is_typeddict(v) and k in ts}
        for response in (*ENDPOINTS.values(), api_types.SimulatorResponse):
            if response.__name__ in ts:
                self.assertIn(response.__name__, shared)
        for name, contract in shared.items():
            self.assertEqual(set(_fields(contract)), set(ts[name]), name)
            self.assertEqual(contract.__required_keys__, {k for k, required in ts[name].items() if required}, name)

    def test_live_flask_endpoints_conform_to_api_types_keys(self):
        for url, contract in ENDPOINTS.items():
            with self.subTest(url=url):
                assert_contract(self.get(url), contract, url)

    def test_each_required_field_is_checked_for_presence_and_type(self):
        for url, contract in ENDPOINTS.items():
            body = self.get(url)
            assert_contract(body, contract, url)
            for field in sorted(contract.__required_keys__):
                with self.subTest(url=url, field=field):
                    with self.assertRaises(AssertionError):
                        assert_contract({k: v for k, v in body.items() if k != field}, contract)
                    with self.assertRaises(AssertionError):
                        assert_contract({**body, field: True}, contract)

    def test_populated_contracts_and_section_specific_shapes(self):
        now = time.time()
        with self.store.connect() as c:
            self.store.event(
                c, 'one', now - 1, 'OpenAI', 'codex', 'gpt-test', dict(output=12), session='sample', project='test'
            )
            self.store.limit(c, 'codex', 'weekly', 42, now + 3600, now - 60, 'codex')
            self.store.source(c, 'codex', 'ok', 'fixture', now - 60)
            self.store.save_state(c, 'last_local', now - 60)
        for url, contract in ENDPOINTS.items():
            with self.subTest(url=url):
                assert_contract(self.get(url), contract, url)
        for section, contract in [
            ('all', api_types.UsageResponse),
            ('core', api_types.UsageCoreResponse),
            ('insights', api_types.UsageInsightsResponse),
        ]:
            url = f'/api/usage?period=1h&compare=previous&sections={section}'
            body = self.get(url)
            assert_contract(body, contract, url)
            self.assertEqual('rows' in body, section != 'insights')
            self.assertEqual('calendar' in body, section != 'core')
        data = self.get('/api/usage')
        for parent, key, bad in [
            (data['totals'], 'requests', False),
            (data['rows'][0], 'output', '12'),
            (data['evidence']['unpriced_records'], 'missing_rate', False),
            (data['cost'], 'period', float('nan')),
            (data['series'][0], 'values', []),
        ]:
            with self.subTest(key=key), patch.dict(parent, {key: bad}), self.assertRaises(AssertionError):
                assert_contract(data, api_types.UsageResponse)
        with self.assertRaises(AssertionError):
            assert_contract({**data, 'extra': 1}, api_types.UsageResponse)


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

    def test_general_tab_is_one_atomic_update(self):
        url = '/api/config/general'
        body = dict(refresh_seconds=120, value_alert_usd=12.5, thresholds={'low_percent': 18})
        self.assertEqual(self.client.post(url, json=body, **self.kw).status_code, 403)
        self.assertEqual(self._post('/api/config/thresholds', dict(retention_days=45)).status_code, 200)
        result = self._post(url, body)
        self.assertEqual(result.status_code, 200)
        data = result.get_json()
        self.assertEqual(set(data), set(body))
        self.assertEqual(data['thresholds']['retention_days'], 45)
        path = self.root / 'local.json'
        previous = path.read_bytes()
        for change in (
            dict(refresh_seconds=12.5),
            dict(value_alert_usd=-5),
            dict(thresholds={'low_percent': 0}),
            dict(thresholds={'unknown': 12}),
            dict(extra=1),
        ):
            refused = self._post(url, {**body, 'refresh_seconds': 60, **change})
            self.assertEqual(refused.status_code, 400)
            self.assertEqual(path.read_bytes(), previous)
        with patch('llm_usage.config.atomic_json', side_effect=OSError):
            failed = self._post(url, {**body, 'refresh_seconds': 60})
        self.assertEqual(failed.status_code, 500)
        self.assertEqual(path.read_bytes(), previous)
        self.assertEqual(self.client.get('/api/config', **self.kw).get_json()['refresh_seconds'], 120)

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
