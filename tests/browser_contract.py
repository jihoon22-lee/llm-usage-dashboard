"""Compile actual synthetic Flask payloads against the UI's TypeScript contracts."""

import json
from pathlib import Path
import subprocess
import tempfile

from browser_support import Sock, fixture_client
from test_api_contract import ENDPOINTS, api_types, assert_contract


def check() -> None:
    frontend = Path(__file__).resolve().parents[1] / 'frontend'
    types = json.dumps((frontend / 'src/lib/types').as_posix())
    samples = [f'import type * as API from {types}']
    client = fixture_client()
    kw = dict(
        headers={'Tailscale-User-Login': 'fixture', 'Host': 'dashboard.test'}, environ_base={'gunicorn.socket': Sock()}
    )
    endpoints = {
        **ENDPOINTS,
        '/api/usage?period=30d&compare=previous&sections=core': api_types.UsageCoreResponse,
        '/api/usage?period=1h&sections=insights': api_types.UsageInsightsResponse,
        '/api/simulate': api_types.SimulatorResponse,
    }
    for i, (url, contract) in enumerate(endpoints.items()):
        if url == '/api/simulate':
            csrf = client.get('/api/bootstrap', **kw).get_json()['csrf']
            response = client.post(
                url,
                json={'period': '7d'},
                environ_base=kw['environ_base'],
                headers={**kw['headers'], 'Origin': 'https://dashboard.test', 'X-CSRF-Token': csrf},
            )
        else:
            response = client.get(url, **kw)
        assert response.status_code == 200, url
        payload = response.get_json()
        assert_contract(payload, contract, url)
        # Additional nested metadata is allowed. Every field the UI depends on
        # must be present with the declared type, including null and array items.
        samples.append(f'declare function accept{i}<T extends API.{contract.__name__}>(data: T): void')
        samples.append(f'accept{i}({json.dumps(payload, allow_nan=False)})')
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / 'api-samples.ts'
        path.write_text('\n'.join(samples), encoding='utf-8')
        subprocess.run(
            [
                str(frontend / 'node_modules/.bin/tsc'),
                '--noEmit',
                '--strict',
                '--skipLibCheck',
                '--target',
                'ES2022',
                '--module',
                'ESNext',
                '--moduleResolution',
                'bundler',
                str(path),
            ],
            cwd=frontend,
            check=True,
        )


if __name__ == '__main__':
    check()
    print('TypeScript accepts the Flask fixture responses')
