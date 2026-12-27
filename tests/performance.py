"""Standalone local benchmark. Never uses the installation config or contacts providers."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import gzip
import json
import math
import os
from pathlib import Path
import resource
import socket
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from llm_usage.store import Store
from llm_usage.webapp import create_app
from llm_usage.resources import observe_account
from llm_usage.backup import run_backup, decompress_backup

tables = ('events', 'usage_hourly', 'session_daily', 'limit_history')
models = [
    ('codex', 'OpenAI', 'gpt-5'),
    ('claude-code', 'Anthropic', 'claude-sonnet-4-5'),
    ('antigravity', 'Google', 'gemini-3.8-flash'),
]
buckets = [
    ('codex', 'codex', 'codex · 300분', 60),
    ('codex', 'codex', 'codex · 10080분', 2016),
    ('claude-code', 'claude-oauth', 'five_hour', 60),
    ('claude-code', 'claude-oauth', 'seven_day', 2016),
    ('antigravity', 'antigravity-statusline', 'gemini-5h', 60),
    ('antigravity', 'antigravity-statusline', 'gemini-weekly', 2016),
]
urls = {
    'Overview': '/api/overview',
    'LimitsMini': '/api/limits?history=0',
    'Limits': '/api/limits',
    '7d': '/api/usage?period=7d&granularity=day&group=provider&sections=all',
    '30d': '/api/usage?period=30d&granularity=day&group=provider&sections=all',
    'Reports': '/api/reports',
    'Calendar': '/api/usage?period=7d&sections=calendar',
    '1h': '/api/usage?period=1h&granularity=hour&group=project&sections=all',
    'All': '/api/usage?period=all&granularity=month&group=provider&sections=all',
    'AllCore': '/api/usage?period=all&granularity=month&group=provider&sections=core',
}
origin = "https://dashboard.test"
params = dict(
    base_url=origin,
    headers={'Tailscale-User-Login': 'fixture', 'Accept-Encoding': 'gzip'},
    environ_overrides={'REMOTE_ADDR': '', 'gunicorn.socket': SimpleNamespace(family=socket.AF_UNIX)},
)


def app_for(p):
    return create_app(
        dict(
            database=str(p / 'usage.db'),
            config_file=str(p / 'config.json'),
            pricing_file=str(p / 'base-pricing.json'),
            origin=origin,
            allowed_logins=['fixture'],
            secret_key='synthetic-only-key-' * 3,
            subscription_prices={r: 20 for r, _, _ in models},
            pricing={m: dict(input=2, cached=0.2, output=8, cache_write=2) for _, _, m in models},
        )
    )


def generate(p, n, sessions, projects, days=365, history_days=30):
    now = int(time.time()) - 30
    s = Store(p / 'usage.db')

    def records():
        for i in range(n):
            sn = i * sessions // n
            route, provider, model = models[sn % 3]
            yield (
                f'synthetic-id-{i}',
                now - (n - 1 - i) * days * 86400 / n,
                provider,
                route,
                model,
                100 + i % 100,
                500 + i % 10,
                80,
                25,
                20,
                f'session-{sn}',
                f'project-{sn % projects:03d}',
                'main',
                route,
                'high',
                1,
                25,
                1,
                1,
            )

    with s.connect() as c:
        c.executemany(
            'INSERT INTO events(id,ts,provider,route,model,uncached_input,cached_input,output,cache_creation,reasoning,session,project,agent_kind,account,effort,requests,cache_creation_5m,cache_ttl_observed,reasoning_observed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            records(),
        )
        for route, source, bucket, k in buckets:
            observe_account(c, route, 'fixture-' + route, now - 31 * 86400)
            s.source(c, source, 'ok', 'Synthetic', now)
            c.executemany(
                'INSERT INTO limit_history(route,bucket,checked,remaining,resets,source) VALUES (?,?,?,?,?,?)',
                (
                    (
                        route,
                        bucket,
                        now - j * 300,
                        100 - (k - 1 - (j + k // 2) % k) * 80 / k,
                        now + (k // 2 - (j + k // 2) // k * k) * 300,
                        source,
                    )
                    for j in range(history_days * 288 - 1, 0, -1)
                ),
            )
            s.limit(c, route, bucket, 100 - (k - 1 - k // 2) * 80 / k, now + k * 150, now, source)
        s.save_state(c, 'collector', dict(status='idle', checked=now))
        s.save_state(c, 'last_local', now)
    with s.connect() as c:
        truth = c.execute('select sum(uncached_input+cached_input+output+cache_creation) from events').fetchone()[0]
        for t in tables[1:3]:
            assert (
                truth
                == c.execute('select sum(uncached_input+cached_input+output+cache_creation) from ' + t).fetchone()[0]
            )
        return s, {t: c.execute('select count(*) from ' + t).fetchone()[0] for t in tables}


WARM_P95 = {
    'Overview': 250,
    'LimitsMini': 100,
    'Limits': 150,
    '7d': 200,
    '30d': 250,
    '1h': 250,
    'Reports': 300,
    'All': 500,
}
AFTER_MEDIAN = {'Overview': 500, '30d': 500, 'All': 2000}
FIRST_P95 = {'AllCore': 1500, 'All': 3000}


def stats(data):
    ordered = sorted(data)
    return {
        name: round(ordered[math.ceil(len(data) * fraction) - 1], 2)
        for name, fraction in [('p50', 0.5), ('p95', 0.95), ('max', 1)]
    }


def request(client, name):
    start = time.perf_counter()
    with client.get(urls[name], **params) as result:
        data = result.get_data()
        ms = (time.perf_counter() - start) * 1000
        assert result.status_code == 200, (name, result.status_code)
        body = json.loads(gzip.decompress(data) if result.headers.get('Content-Encoding') == 'gzip' else data)
        return ms, len(data), body


def bench(p, n, sessions, projects, runs, history_days=30):
    cpu = time.process_time()
    s, counts = generate(p, n, sessions, projects, history_days=history_days)
    app = app_for(p)
    client = app.test_client()
    api = {}
    for name in urls:
        # Fresh application caches without evicting the machine's filesystem cache.
        times = [request(app_for(p).test_client(), name)[0] for _ in range(runs if name in FIRST_P95 else 1)]
        _, size, data = request(client, name)
        if name in ('All', 'AllCore'):
            assert data['totals']['requests'] == n
            assert sum(
                data['totals'][k] for k in ('uncached_input', 'cached_input', 'output', 'cache_creation')
            ) == sum(705 + i % 100 + i % 10 for i in range(n))
        api[name] = {
            'first_ms': stats(times),
            'gzip_bytes': size,
            'warm_ms': stats([request(client, name)[0] for _ in range(runs)]),
        }
    with ThreadPoolExecutor(max_workers=4) as pool:
        names = ('Overview', 'LimitsMini', '30d', 'Reports')
        batches = [list(pool.map(lambda key: request(app.test_client(), key)[0], names)) for _ in range(runs)]
    for name in AFTER_MEDIAN:
        samples = []
        for i in range(runs):
            now = time.time()
            with s.connect() as db:
                s.event(
                    db,
                    f'new-{name}-{i}',
                    now - 1,
                    'OpenAI',
                    'codex',
                    'gpt-5',
                    dict(output=1),
                    session='active',
                    project='current',
                )
                s.save_state(db, 'last_local', now)
            ms, _, data = request(client, name)
            assert data['collected_at'] == now
            samples.append(ms)
        api[name]['after_write_ms'] = stats(samples)
    started = time.monotonic()
    result = run_backup(s.path)
    assert result['ok'], result
    backup_seconds = time.monotonic() - started
    restored = p / 'copy.db'
    decompress_backup(p / 'backups' / result['file'], restored)
    with Store(restored).connect() as db:
        assert db.execute('pragma quick_check').fetchone()[0] == 'ok'
        assert db.execute('select count(*) from events').fetchone()[0] == n + len(AFTER_MEDIAN) * runs
    with s.connect() as db:
        assert db.execute('select count(*) from events').fetchone()[0] == n + len(AFTER_MEDIAN) * runs
        wal = Path(s.path + '-wal')
        wal_bytes = wal.stat().st_size if wal.exists() else 0
    return dict(
        rows=counts,
        sessions=sessions,
        projects=projects,
        runs=runs,
        api=api,
        concurrent_ms=stats([max(b) for b in batches]),
        cpu_seconds=round(time.process_time() - cpu, 3),
        process_peak_kib=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
        database_bytes=Path(s.path).stat().st_size,
        wal_bytes=wal_bytes,
        backup_seconds=round(backup_seconds, 3),
        archive_bytes=result['size'],
    )


def ingest(p, nfiles=500, batch=100):
    for r in ('claude-code', 'codex'):
        (p / r).mkdir()
    cfg = {
        'database': str(p / 'usage.db'),
        'homes': [],
        'claude_discover_homes': False,
        'antigravity_discover_homes': False,
        'sources': [dict(name='local ' + r, kind='jsonl', route=r, path=str(p / r)) for r in ['claude-code', 'codex']],
    }
    from test_native_usage import usage, model, meta, response
    from llm_usage.collect import collect_local

    s = Store(cfg['database'])
    (p / 'config.json').write_text(json.dumps(cfg))
    base = int(time.time()) - 3600

    def rows(r, f, offset, count):
        start = base - (nfiles - f) * 3600
        if r == 'codex' and offset == 0:
            yield meta('codex-' + str(f))
            yield model('gpt-5', start)
        for i in range(offset, offset + count):
            rid = f'{r}-{f}-{i}'
            if r == 'codex':
                j = i + 1
                yield response(
                    'resp-' + rid,
                    usage(100, 20, 40, 10, 5),
                    usage(100 * j, 20 * j, 40 * j, 10 * j, 5 * j),
                    ts=start + i + 1,
                )
            else:
                yield dict(
                    type='assistant',
                    timestamp=datetime.fromtimestamp(start + i + 1, timezone.utc).isoformat(),
                    sessionId='claude-' + str(f),
                    requestId='req-' + rid,
                    cwd='/fixture/testproject',
                    message=dict(
                        id='msg-' + rid,
                        model='claude-sonnet-4-5',
                        usage=dict(
                            input_tokens=60,
                            output_tokens=20,
                            cache_read_input_tokens=30,
                            cache_creation_input_tokens=10,
                            cache_creation=dict(ephemeral_5m_input_tokens=10, ephemeral_1h_input_tokens=0),
                            output_tokens_details=dict(thinking_tokens=5),
                        ),
                    ),
                )

    def add(files, offset, count):
        for r in ('claude-code', 'codex'):
            for f in range(files):
                with (p / r / (str(f) + '.jsonl')).open('a') as dest:
                    for row in rows(r, f, offset, count):
                        dest.write(json.dumps(row) + '\n')

    def once(expected):
        start = time.monotonic()
        collect_local(s, cfg, include_derived=False)
        dur = time.monotonic() - start
        with s.connect() as c:
            got = tuple(
                c.execute(
                    'select count(*),sum(uncached_input+cached_input+cache_creation+output),sum(reasoning) from events'
                ).fetchone()
            )
            assert (expected, expected * 120, expected * 5) == got, (expected, got)
        return dur

    add(nfiles, 0, batch)
    n = nfiles * 2 * batch

    first = once(n)
    unchanged = once(n)
    vals = []
    for k in range(10):
        add(5, batch + k * 10, 10)
        n += 100
        vals.append(once(n) * 1000)
    for r in ('codex', 'claude-code'):
        (p / r / 'copy.jsonl').write_bytes((p / r / '0.jsonl').read_bytes())
    replay = once(n)
    env = dict(os.environ, LLM_USAGE_CONFIG=str(p / 'config.json'), PYTHONPATH=str(Path(__file__).resolve().parents[1]))
    check = subprocess.run(
        [sys.executable, str(Path(__file__).with_name('verify_record_totals.py')), '--database', s.path],
        env=env,
        text=True,
        capture_output=True,
        timeout=300,
        check=True,
    )
    assert "'verification': 'matched'" in check.stdout, check.stdout
    return dict(
        requests=n,
        initial_seconds=round(first, 3),
        unchanged_seconds=round(unchanged, 3),
        append_ms=stats(vals),
        replay_seconds=round(replay, 3),
        matched=True,
    )


def violations(report):
    failures = []
    for key, target in WARM_P95.items():
        if report['api'][key]['warm_ms']['p95'] > target:
            failures.append(key + ' warm p95')
    for key, target in AFTER_MEDIAN.items():
        if report['api'][key]['after_write_ms']['p50'] > target:
            failures.append(key + ' after write median')
    for key, target in FIRST_P95.items():
        if report['api'][key]['first_ms']['p95'] > target:
            failures.append(key + ' first p95')
    if report['api']['Overview']['after_write_ms']['p95'] > 800:
        failures.append('overview after write p95')
    if report['concurrent_ms']['p95'] > 1000:
        failures.append('concurrency')
    if 'ingest' in report and (
        report['ingest']['initial_seconds'] > 120 or report['ingest']['append_ms']['p95'] > 2000
    ):
        failures.append('ingest')
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--events', type=int, choices=[10000, 100000, 1000000], default=10000)
    parser.add_argument('--sessions', type=int, default=5000)
    parser.add_argument('--projects', type=int, default=100)
    parser.add_argument('--runs', type=int, default=5)
    parser.add_argument('--ingest', action='store_true')
    parser.add_argument('--check', action='store_true', help='Fail on a latency budget violation')
    args = parser.parse_args()
    if not 1 <= args.projects <= args.sessions <= args.events or args.runs < 1:
        parser.error('require 1 <= projects <= sessions <= events and at least one run')
    with tempfile.TemporaryDirectory(prefix='llm-perf-') as directory, patch.dict(os.environ, {'HOME': directory}):
        p = Path(directory)
        report = bench(p, args.events, args.sessions, args.projects, args.runs)
        if args.ingest:
            data = p / 'ingest'
            data.mkdir()
            report['ingest'] = ingest(data)
        report['over_budget'] = violations(report)
        print(json.dumps(report, indent=2))
        return int(args.check and bool(report['over_budget']))


if __name__ == '__main__':
    sys.exit(main())
