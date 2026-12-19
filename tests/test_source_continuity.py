"""Source identity, delayed ingestion, unavailable originals and malformed requests."""

from contextlib import closing
import errno
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from llm_usage import devin, verify, verify_sources
from llm_usage.collect import collect_file, collect_opencode
from llm_usage.store import Store
from llm_usage.store_ops import _verify_source_row
from test_native_usage import meta, model, response, usage
from test_pr3_new_capabilities import _make_app, FakeUnixSocket
from test_usage_details import message


class CollectionIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.db = self.root / 'usage.db'
        self.store = Store(self.db)
        self.oc = self.root / 'opencode.db'
        self.cfg = {'homes': [], 'sources': [dict(kind='opencode', path=str(self.oc))]}

    def replace_opencode(self, rows, *, swap=True):
        path = self.root / 'new.db' if swap else self.oc
        good = json.dumps(dict(role='assistant', modelID='m', tokens=dict(input=12, output=4)))
        with closing(sqlite3.connect(path)) as c, c:
            c.execute(
                'CREATE TABLE IF NOT EXISTS message(id TEXT PRIMARY KEY,time_created INTEGER,time_updated INTEGER,data TEXT)'
            )
            c.execute('DELETE FROM message')
            c.executemany(
                'INSERT INTO message VALUES(?,?,?,?)',
                [(mid, 1000000, updated, good if mid != 'bad' else '{') for mid, updated in rows],
            )
        if swap:
            path.replace(self.oc)

    def test_opencode_replacement_and_clock_regression_restart_scan(self):
        self.replace_opencode([('bad', 1), ('old', 20000)])
        self.assertEqual(collect_opencode(self.store, self.oc), 1)
        for rows, swap, n in [
            ([('older', 1), ('newer', 30000)], True, 3),
            ([('yet-older', 2)], False, 4),
            ([('another', 1)], True, 5),
            ([], False, 5),
        ]:
            self.replace_opencode(rows, swap=swap)
            result = verify.reconcile(self.db, self.cfg)
            self.assertFalse(verify.failed(result))
            self.assertTrue(verify.partial(result))
            self.assertEqual(result['opencode']['pending_files'], 1)
            for _ in range(2):
                self.assertEqual(collect_opencode(self.store, self.oc), 0)
            with self.store.connect() as c:
                self.assertEqual(c.execute('SELECT COUNT(*) FROM events').fetchone()[0], n)
                self.assertEqual(self.store.state(c, 'opencode:' + str(self.oc)), max((t for _, t in rows), default=0))
            counted = verify.reconcile(self.db, self.cfg)['opencode']
            self.assertEqual(counted['matched_requests'], len(rows))
            self.assertEqual(counted['pending_files'], 0)

    def test_upgrade_rescans_legacy_checkpoint_and_rolls_back_unstable_source(self):
        self.replace_opencode([('one', 1), ('two', 900)])
        key = 'opencode:' + str(self.oc)
        with self.store.connect() as c:
            self.store.save_state(c, key, 800)
            self.store.save_state(c, key + ':details-v1', True)
        self.assertEqual(collect_opencode(self.store, self.oc), 0)
        self.assertEqual(self.store.usage(period='all')['totals']['requests'], 2)
        self.replace_opencode([('three', 1)])
        original = self.store.event

        def replace_during_scan(*args, **kwargs):
            original(*args, **kwargs)
            self.replace_opencode([('four', 2)])

        with patch.object(self.store, 'event', side_effect=replace_during_scan), self.assertRaises(OSError):
            collect_opencode(self.store, self.oc)
        with self.store.connect() as c:
            self.assertEqual(self.store.state(c, key), 900)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM events').fetchone()[0], 2)
        self.assertEqual(collect_opencode(self.store, self.oc), 0)
        self.assertEqual(self.store.usage(period='all')['totals']['requests'], 3)

    def test_devin_checkpoint_lag_and_absent_file_are_partial(self):
        path = self.root / 'sessions #1.db'
        cfg = {'homes': [], 'sources': [dict(kind='devin', path=str(path))]}
        with closing(sqlite3.connect(path)) as c, c:
            c.execute(
                'CREATE TABLE message_nodes(row_id INTEGER PRIMARY KEY, session_id TEXT, node_id TEXT, created_at REAL, chat_message TEXT)'
            )
            chat = dict(
                role='assistant', metadata=dict(request_id='r1', generation_model='m', metrics=dict(input_tokens=5))
            )
            c.execute('INSERT INTO message_nodes VALUES (?,?,?,?,?)', (1, 's', 'n', 1000, json.dumps(chat)))
        result = verify.reconcile(self.db, cfg)
        self.assertEqual(result['devin']['pending_records'], 1)
        self.assertTrue(verify.partial(result))
        self.assertFalse(verify.failed(result))
        devin.collect_database(self.store, path, lambda _: 'Test')
        result = verify.reconcile(self.db, cfg)
        self.assertEqual(result['devin']['requests'], 1)
        self.assertFalse(verify.partial(result))
        self.assertFalse(verify.failed(result))
        broken = self.root / 'broken.db'
        broken.write_bytes(b'not a database')
        another = {**cfg, 'sources': [*cfg['sources'], dict(kind='devin', path=str(broken))]}
        result = verify.reconcile(self.db, another)
        self.assertEqual(result['devin']['requests'], 1)
        self.assertEqual(result['devin']['source_errors'], 1)
        self.assertTrue(verify.failed(result))
        path.unlink()
        result = verify.reconcile(self.db, cfg)
        self.assertEqual(result['devin']['unavailable_sources'], 1)
        self.assertEqual(result['devin']['retained_without_current_source'], 1)
        self.assertTrue(verify.partial(result))
        self.assertFalse(verify.failed(result))
        self.assertTrue(verify.partial({'antigravity': {'retained_without_current_source': 1}}))
        now = time.time()
        row = _verify_source_row(dict(ts=now, ok=True, **result), now, 300)
        self.assertEqual(row['status'], 'partial')
        self.assertIn('원본 부재', row['detail'])

    def source(self, route):
        root = self.root / route
        root.mkdir()
        path = root / 'history.jsonl'
        rows = [meta(), model(), response('one', usage(100, 20))] if route == 'codex' else [message()]
        path.write_text(''.join(json.dumps(r) + '\n' for r in rows))
        collect_file(self.store, path, route)
        return path, {'homes': [], 'sources': [dict(kind='jsonl', route=route, path=str(root))]}

    def test_empty_directory_is_incomplete_even_after_checkpoints_are_pruned(self):
        for route, label in [('codex', 'codex_original'), ('claude-code', 'claude')]:
            path, cfg = self.source(route)
            expected = verify.reconcile(self.db, cfg)[label]['requests']
            self.assertGreater(expected, 0)
            path.unlink()
            with self.store.connect() as c:
                c.execute('DELETE FROM state WHERE key=?', ('file:' + str(path),))
            current = verify.reconcile(self.db, cfg)
            self.assertFalse(verify.failed(current))
            self.assertTrue(verify.partial(current))
            self.assertEqual(current[label]['retained_without_current_source'], expected)
            self.assertEqual(current[label]['unavailable_sources'], 1)

    def test_a_transient_memory_error_is_retried_once_per_file(self):
        _, cfg = self.source('codex')
        original = verify_sources.open_record
        calls = []

        def intermittent(path):
            calls.append(path)
            if len(calls) == 1:
                raise OSError(errno.ENOMEM, os.strerror(errno.ENOMEM))
            return original(path)

        with patch.object(verify_sources, 'open_record', side_effect=intermittent):
            result = verify.reconcile(self.db, cfg)
        self.assertEqual(len(calls), 2)
        self.assertEqual(result['codex_original']['matched_requests'], 1)
        self.assertEqual(result['codex_original']['read_retries'], 1)
        self.assertFalse(verify.failed(result))
        for err, count in ((errno.ENOMEM, 2), (errno.EACCES, 1)):
            with patch.object(verify_sources, 'open_record', side_effect=OSError(err, 'hidden path')) as reader:
                result = verify.reconcile(self.db, cfg)
            self.assertEqual(reader.call_count, count)
            self.assertTrue(verify.failed(result))
            self.assertEqual(result['codex_original']['source_errors'], 1)
            self.assertNotIn('hidden path', str(result))

    def test_retry_does_not_replay_consumed_records(self):
        path, cfg = self.source('codex')
        path.write_bytes(b'{\n' + path.read_bytes())
        collect_file(self.store, path, 'codex')

        class FailsAfterTwoLines(io.BytesIO):
            reads = 0

            def readline(self, *args):
                self.reads += 1
                if self.reads == 3:
                    raise OSError(errno.ENOMEM, 'no memory')
                return super().readline(*args)

        content = path.read_bytes()
        streams = [FailsAfterTwoLines(content), io.BytesIO(content)]
        with patch.object(verify_sources, 'open_record', side_effect=streams):
            counts = verify_sources.reconcile_sources(self.db, cfg)['codex_original']
        self.assertEqual(counts['read_retries'], 1)
        self.assertEqual(counts['unreadable_records'], 1)
        self.assertEqual(counts['matched_requests'], 1)

    def test_refresh_requires_a_json_object_before_enqueuing_any_work(self):
        app, store = _make_app(self.root)
        client = app.test_client()
        env = {'gunicorn.socket': FakeUnixSocket(), 'HTTP_HOST': 'test.example'}
        headers = {'Tailscale-User-Login': 'user@example.com'}
        boot = client.get('/api/bootstrap', headers=headers, environ_base=env)
        headers.update({'Origin': 'https://test.example', 'X-CSRF-Token': boot.json['csrf']})

        def post(body):
            return client.post(
                '/api/refresh', data=body, content_type='application/json', headers=headers, environ_base=env
            )

        for bad in ('{"targets":', 'null', '', '[]', '{"targets":[]}', '{"target":["local"]}'):
            self.assertEqual(post(bad).status_code, 400)
            with store.connect() as c:
                self.assertIsNone(store.state(c, 'refresh_request_id'))
        self.assertEqual(post('{}').json['targets'], ['all'])
        self.assertEqual(post('{"targets":null}').json['request_id'], 1)
