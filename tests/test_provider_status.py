"""Provider status pages: synthetic responses only; the real pages are never called."""

import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from llm_usage import doctor, provider_status as ps
from llm_usage.store import Store
from llm_usage.verify import VERIFY_FORMAT

OK = 'operational'


def claude_page(**overrides):
    page = dict(
        page=dict(id='x', name='Claude'),
        status=dict(indicator='none', description='All Systems Operational'),
        components=[
            dict(name='claude.ai', status=OK),
            dict(name='Claude API (api.anthropic.com)', status=OK),
            dict(name='Claude Code', status=OK),
            dict(name='Console', status=OK),
        ],
        incidents=[],
        scheduled_maintenances=[],
    )
    page.update(overrides)
    return page


def openai_page(**overrides):
    page = dict(
        page=dict(id='y', name='OpenAI'),
        status=dict(indicator='none', description='All Systems Operational'),
        components=[
            dict(name='Responses', status=OK),
            dict(name='Login', status=OK),
            dict(name='Login', status=OK),
            dict(name='Codex in ChatGPT Desktop', status=OK),
            dict(name='Chat Completions', status=OK),
        ],
    )
    page.update(overrides)
    return page


class FakeResponse:
    def __init__(self, body, headers=None):
        self.stream = io.BytesIO(body)
        self.headers = headers or {}

    def read(self, n=-1):
        return self.stream.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeOpener:
    """Answers each page by host; records the requests it was asked to send."""

    def __init__(self, **bodies):
        self.bodies = bodies
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        host = request.host
        body = self.bodies.get('claude' if 'claude' in host else 'openai')
        if isinstance(body, BaseException):
            raise body
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        return FakeResponse(body)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')

    def stored(self):
        with self.store.connect() as c:
            return self.store.state(c, ps.STATE_KEY)

    def poll(self, opener, settings=None):
        ps.poll(self.store, settings or {}, opener=opener)
        return self.stored()

    def view(self, now=None, config=None):
        return {p['route']: p for p in ps.payload(self.store, config or {}, now=now)['providers']}


class ParseTests(Base):
    def test_normal_pages_are_normal_and_send_a_plain_get(self):
        opener = FakeOpener(claude=claude_page(), openai=openai_page())
        stored = self.poll(opener)
        self.assertEqual(set(stored), {'claude-code', 'codex'})
        view = self.view()
        self.assertEqual(view['claude-code']['state'], 'normal')
        self.assertEqual(view['codex']['state'], 'normal')
        self.assertEqual(
            view['claude-code']['components'],
            [
                dict(name='Claude Code', status=OK),
                dict(name='Claude API (api.anthropic.com)', status=OK),
                dict(name='claude.ai', status=OK),
            ],
        )
        self.assertEqual(
            [c['name'] for c in view['codex']['components']], ['Codex in ChatGPT Desktop', 'Responses', 'Login']
        )
        self.assertEqual(view['claude-code']['incidents'], [])
        self.assertIsNone(view['codex']['incidents'])
        self.assertEqual(sorted(r.full_url for r in opener.requests), sorted(url for _, url in ps.PAGES.values()))
        for request in opener.requests:
            self.assertEqual(request.get_method(), 'GET')
            self.assertIsNone(request.data)
            headers = {key.lower() for key, _ in request.header_items()}
            self.assertEqual(headers, {'accept', 'user-agent'})
            self.assertTrue(request.get_header('User-agent').startswith('llm-usage'))

    def test_degraded_relevant_component(self):
        components = claude_page()['components']
        components[2] = dict(name='Claude Code', status='degraded_performance')
        self.poll(FakeOpener(claude=claude_page(components=components), openai=openai_page()))
        entry = self.view()['claude-code']
        self.assertEqual(entry['state'], 'degraded')
        self.assertIn(dict(name='Claude Code', status='degraded_performance'), entry['components'])

    def test_page_level_major_with_relevant_components_fine(self):
        page = openai_page(status=dict(indicator='major', description='Partial System Outage'))
        page['components'].append(dict(name='Sora', status='major_outage'))
        self.poll(FakeOpener(claude=claude_page(), openai=page))
        entry = self.view()['codex']
        self.assertEqual(entry['state'], 'outage')
        self.assertTrue(all(c['status'] == OK for c in entry['components']))
        self.assertEqual(entry['other'], [dict(name='Sora', status='major_outage')])
        self.assertIsNone(entry['incidents'])

    def test_missing_incidents_key_differs_from_an_empty_list(self):
        unresolved = [
            dict(
                name=f'Incident {i}',
                status='investigating',
                impact='minor',
                updated_at='2026-12-11T00:00:00Z',
                body='x',
            )
            for i in range(7)
        ]
        unresolved.append(dict(name='Old', status='resolved', impact='none', updated_at='2026-12-01T00:00:00Z'))
        self.assertIsNone(ps.summarize('codex', openai_page())['incidents'])
        self.assertEqual(ps.summarize('claude-code', claude_page())['incidents'], [])
        incidents = ps.summarize('claude-code', claude_page(incidents=unresolved))['incidents']
        self.assertEqual(len(incidents), ps.INCIDENT_LIMIT)
        self.assertEqual(set(incidents[0]), {'name', 'status', 'impact', 'updated_at'})
        self.assertNotIn('Old', [i['name'] for i in incidents])

    def test_absent_relevant_component_is_not_provided(self):
        page = claude_page(components=[dict(name='claude.ai', status=OK)])
        summary = ps.summarize('claude-code', page)
        self.assertIn(dict(name='Claude Code', status=None), summary['components'])
        no_codex = openai_page(components=[dict(name='Responses', status=OK)])
        relevant = ps.summarize('codex', no_codex)['components']
        self.assertEqual(relevant[0], dict(name='Codex', status=None))
        self.assertIn(dict(name='Login', status=None), relevant)
        # Without a page indicator and with nothing received, the state is unknown, not normal.
        bare = ps.summarize('claude-code', {})
        self.assertEqual(ps.display_state({**bare, 'last_success': 100}, 100), 'unknown')
        self.assertTrue(all(c['status'] is None for c in bare['components']))
        # An unrecognised status string is not provided either.
        odd = ps.summarize('claude-code', claude_page(components=[dict(name='Claude Code', status='fine')]))
        self.assertIn(dict(name='Claude Code', status=None), odd['components'])

    def test_duplicate_names_keep_the_worst_status(self):
        page = openai_page()
        page['components'][2] = dict(name='Login', status='partial_outage')
        page['components'].append(dict(name='Login', status='degraded_performance'))
        relevant = ps.summarize('codex', page)['components']
        self.assertEqual([c for c in relevant if c['name'] == 'Login'], [dict(name='Login', status='partial_outage')])

    def test_other_non_operational_components_are_capped(self):
        page = claude_page()
        page['components'] += [dict(name=f'Extra {i:02d}', status='degraded_performance') for i in range(15)]
        other = ps.summarize('claude-code', page)['other']
        self.assertEqual(len(other), ps.OTHER_LIMIT)
        self.assertEqual(set(other[0]), {'name', 'status'})


class FailureTests(Base):
    def test_non_object_and_invalid_json_and_oversized(self):
        cases = {
            'array': (b'[1, 2]', 'invalid response'),
            'text': (b'<html>maintenance</html>', 'invalid response'),
            'huge': (b'{"a":"' + b'x' * (ps.MAX_BYTES + 10) + b'"}', 'too large'),
        }
        for label, (body, kind) in cases.items():
            with self.subTest(label):
                with self.store.connect() as c:
                    c.execute('DELETE FROM state WHERE key=?', (ps.STATE_KEY,))
                stored = self.poll(FakeOpener(claude=body, openai=openai_page()))
                self.assertEqual(stored['claude-code']['error'], kind)
                self.assertNotIn('maintenance', json.dumps(stored))  # never the body
                self.assertEqual(self.view()['claude-code']['state'], 'unknown')
                self.assertEqual(self.view()['codex']['state'], 'normal')

    def test_a_failure_keeps_the_last_success_but_reads_unknown(self):
        self.poll(FakeOpener(claude=claude_page(), openai=openai_page()))
        first = self.stored()['claude-code']
        with self.store.connect() as c:
            data = self.stored()
            for entry in data.values():
                entry['next_attempt'] = 0
            self.store.save_state(c, ps.STATE_KEY, data)
        stored = self.poll(FakeOpener(claude=TimeoutError(), openai=openai_page()))
        self.assertEqual(stored['claude-code']['error'], 'timeout')
        self.assertEqual(stored['claude-code']['last_success'], first['last_success'])
        self.assertEqual(stored['claude-code']['failures'], 1)
        self.assertEqual(self.view()['claude-code']['state'], 'unknown')

    def test_stale_result_is_not_confirmed(self):
        self.poll(FakeOpener(claude=claude_page(), openai=openai_page()))
        success = self.stored()['codex']['last_success']
        self.assertEqual(self.view(now=success + ps.STALE_AFTER - 1)['codex']['state'], 'normal')
        self.assertEqual(self.view(now=success + ps.STALE_AFTER + 1)['codex']['state'], 'unknown')

    def test_disabled_skips_the_fetch_and_removes_the_value(self):
        self.poll(FakeOpener(claude=claude_page(), openai=openai_page()))
        self.assertIsNotNone(self.stored())
        opener = FakeOpener(claude=claude_page(), openai=openai_page())
        self.assertIsNone(self.poll(opener, dict(provider_status=False)))
        self.assertEqual(opener.requests, [])
        self.assertEqual(
            ps.payload(self.store, dict(provider_status=False), now=1)['providers'],
            [],
        )
        self.assertFalse(ps.payload(self.store, dict(provider_status=False))['enabled'])

    def test_at_most_once_per_interval_and_backoff_ladder(self):
        opener = FakeOpener(claude=claude_page(), openai=openai_page())
        self.poll(opener)
        self.poll(opener)
        self.assertEqual(len(opener.requests), 2)  # one per page, not again within 5 minutes
        failing = FakeOpener(claude=OSError('down'), openai=openai_page())
        delays = []
        clock = [time.time() + ps.INTERVAL + 1]
        with patch('llm_usage.provider_status.time.time', side_effect=lambda: clock[0]):
            for _ in range(5):
                self.poll(failing)
                entry = self.stored()['claude-code']
                delays.append(round(entry['next_attempt'] - entry['checked']))
                clock[0] = entry['next_attempt'] + 1
        self.assertEqual(delays, [300, 600, 1200, 1800, 1800])
        self.assertEqual(self.stored()['claude-code']['error'], 'network error')

    def test_never_fetches_outside_the_fixed_https_hosts(self):
        for url in ('http://status.claude.com/api/v2/summary.json', 'https://example.com/api/v2/summary.json'):
            with self.subTest(url), self.assertRaises(ps.StatusFetchError) as raised:
                ps.fetch(url, FakeOpener())
            self.assertEqual(raised.exception.kind, 'invalid destination')


class LocalServerTests(Base):
    """The real opener (NoRedirect, size cap, timeout) against a loopback server."""

    def setUp(self):
        super().setUp()
        self.hits = []
        self.reply = None
        hits, test = self.hits, self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                hits.append((self.path, self.headers.get('Cookie'), self.headers.get('Authorization')))
                test.reply(self)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.worker = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        self.worker.start()
        self.addCleanup(self.stop)
        env = {k: v for k, v in os.environ.items() if 'proxy' not in k.lower()}
        stack = contextlib.ExitStack()
        stack.enter_context(patch.dict(os.environ, env, clear=True))
        stack.enter_context(patch.object(ps, 'SCHEME', 'http'))
        stack.enter_context(patch.object(ps, 'ALLOWED_HOSTS', frozenset({'127.0.0.1'})))
        self.addCleanup(stack.close)
        self.url = 'http://127.0.0.1:%d/api/v2/summary.json' % self.server.server_address[1]

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(timeout=3)

    def send(self, handler, code, body=b'', headers=()):
        handler.send_response(code)
        for key, value in headers:
            handler.send_header(key, value)
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)

    def fetch_error(self, **kwargs):
        with self.assertRaises(ps.StatusFetchError) as raised:
            ps.fetch(self.url, **kwargs)
        return raised.exception

    def test_ok(self):
        self.reply = lambda h: self.send(h, 200, json.dumps(claude_page()).encode())
        self.assertEqual(ps.fetch(self.url)['status']['indicator'], 'none')
        self.assertEqual(self.hits, [('/api/v2/summary.json', None, None)])

    def test_redirect_is_refused_not_followed(self):
        def reply(h):
            if h.path == '/moved':
                self.send(h, 200, b'{}')
            else:
                self.send(h, 302, headers=[('Location', '/moved')])

        self.reply = reply
        self.assertEqual(self.fetch_error().kind, 'HTTP 302 (redirect refused)')
        self.assertEqual([path for path, _, _ in self.hits], ['/api/v2/summary.json'])

    def test_http_503_with_retry_after(self):
        self.reply = lambda h: self.send(h, 503, b'secret body text', headers=[('Retry-After', '3600')])
        error = self.fetch_error()
        self.assertEqual(error.kind, 'HTTP 503')
        self.assertAlmostEqual(error.retry_after, 3600, delta=2)
        self.assertNotIn('secret', str(error))

    def test_retry_after_extends_the_backoff(self):
        self.reply = lambda h: self.send(h, 503, headers=[('Retry-After', '5400')])
        # Only the Claude page here; the OpenAI page is not due.
        with self.store.connect() as c:
            self.store.save_state(c, ps.STATE_KEY, {'codex': dict(next_attempt=time.time() + 999)})
        with patch.dict(ps.PAGES, {'claude-code': ('anthropic', self.url)}):
            ps.poll(self.store, {})
        entry = self.stored()['claude-code']
        self.assertEqual(entry['error'], 'HTTP 503')
        self.assertAlmostEqual(entry['next_attempt'] - entry['checked'], 5400, delta=3)

    def test_oversized_by_content_length(self):
        def reply(h):
            h.send_response(200)
            h.send_header('Content-Length', str(ps.MAX_BYTES + 1))
            h.end_headers()

        self.reply = reply
        self.assertEqual(self.fetch_error().kind, 'too large')

    def test_timeout(self):
        release = threading.Event()
        self.addCleanup(release.set)

        def reply(h):
            release.wait(5)

        self.reply = reply
        self.assertEqual(self.fetch_error(timeout=0.3).kind, 'timeout')


class IsolationTests(Base):
    """A failing status page must not raise action-needed, doctor or notifications."""

    def test_failing_fetch_leaves_sources_doctor_and_notifications_untouched(self):
        now = time.time()
        with self.store.connect() as c:
            self.store.source(c, 'codex', 'ok', '', now)
            self.store.source(c, 'claude-oauth', 'ok', '', now)
            self.store.save_state(c, 'collector', dict(status='idle', checked=now))
            self.store.save_state(c, 'backup', dict(ts=now, ok=True, file='x.gz', size=1))
            self.store.save_state(c, 'verify', dict(ts=now, format=VERIFY_FORMAT, ok=True, rollup=dict(matches=True)))
        config = self.root / 'config.json'
        config.write_text(json.dumps(dict(database=str(self.store.path))))

        def snapshot():
            with contextlib.closing(sqlite3.connect(self.store.path)) as c:
                sources = c.execute('SELECT * FROM sources ORDER BY name').fetchall()
                notify = c.execute("SELECT key,data FROM state WHERE key LIKE 'notify:%' ORDER BY key").fetchall()
            with (
                patch.dict(os.environ, {'LLM_USAGE_CONFIG': str(config)}),
                patch.object(doctor.shutil, 'disk_usage', return_value=type('U', (), dict(free=50 * 1024**3))),
            ):
                _, checks = doctor.run_checks(now=now, show=lambda unit: None)
            return dict(
                sources=sources,
                notify=notify,
                limits_sources=self.store.limits(now)['sources'],
                doctor=[(c['name'], c['status']) for c in checks],
                exit=doctor.exit_code(checks),
            )

        before = snapshot()
        failing = FakeOpener(
            claude=ps.StatusFetchError('HTTP 503'),
            openai=TimeoutError(),
        )
        self.poll(failing)
        self.assertEqual(self.stored()['claude-code']['error'], 'HTTP 503')
        self.assertEqual(self.stored()['codex']['error'], 'timeout')
        self.assertEqual(snapshot(), before)

    def test_poll_never_raises(self):
        with (
            patch.object(ps, '_read', side_effect=sqlite3.OperationalError('locked')),
            self.assertLogs('llm_usage', level='WARNING') as logs,
        ):
            ps.poll(self.store, {}, opener=FakeOpener())
        self.assertIn('OperationalError', logs.output[0])

    def test_collection_api_reads_the_stored_value_without_fetching(self):
        from llm_usage.webapp import create_app

        self.poll(FakeOpener(claude=claude_page(), openai=openai_page()))
        app = create_app(
            dict(
                database=str(self.store.path),
                origin='https://dashboard.test',
                secret_key='k' * 48,
                allowed_logins=['u'],
            )
        )
        with patch.object(ps, 'fetch', side_effect=AssertionError('GET must not fetch')):
            view = app.view_functions['collection']
            with app.test_request_context('/api/collection'):
                data = view().get_json()
        self.assertTrue(data['provider_status']['enabled'])
        self.assertEqual([p['route'] for p in data['provider_status']['providers']], ['claude-code', 'codex'])
        self.assertEqual(data['provider_status']['stale_after'], ps.STALE_AFTER)
        self.assertEqual([p['state'] for p in data['provider_status']['providers']], ['normal', 'normal'])


if __name__ == '__main__':
    unittest.main()
