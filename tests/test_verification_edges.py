"""Independent reconciliation against malformed, partial, copied and conflicting records."""

from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import devin, verify, verify_sources as src
from llm_usage.collect import collect_file, collect_opencode
from llm_usage.store import Store, identity
from test_antigravity_history import metadata, usage as agy_usage
from test_native_usage import meta, model, response, usage
from test_usage_details import calls_message, message


class VerificationEdges(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = self.root / 'store.db'
        self.store = Store(self.db)

    def test_fork_prefix_ignored_and_only_native_account_hash_can_match(self):
        data = response('own', usage(15, 7, cached=5, reasoning=1))
        fork = meta('child', creator_account_id='user-1', forked_from_id='parent', timestamp='2026-10-23T01:00:00Z')
        state, expected, conflicts = {}, {}, set()

        def observe(*rows):
            for row in rows:
                src._codex(row, state, expected, conflicts)

        before = '2026-10-22T00:00:00Z'
        observe(data, fork, model('parent', before), response('parent', usage(4, 2), ts=before), data)
        self.assertFalse(expected)
        observe(model(None), model(), data, data)
        self.assertEqual(len(expected), 1)
        key, want = next(iter(expected.items()))
        self.assertEqual(want.numbers, (15, 5, 7, 0, 1))
        self.assertEqual(want.accounts, ('codex-account:' + identity('user-1'),))
        self.assertFalse(conflicts)
        observe(response('own', usage(15, 8)))
        self.assertEqual(conflicts, {key})

    def test_native_corruption_does_not_hide_missing_pending_or_misattributed_requests(self):
        path = self.root / 'source.jsonl'
        rows = [meta(creator_account_id='user-1'), model(), response('first', usage(9, 3))]
        path.write_text(''.join(json.dumps(item) + '\n' for item in rows))
        collect_file(self.store, path, 'codex')
        expected = {}
        state = {}
        for item in rows:
            src._codex(item, state, expected, set())

        def check(c):
            result = src._counts()
            src._compare_codex(c, expected, result)
            return result

        with self.store.connect() as c:
            self.assertEqual(check(c)['matched_requests'], 1)
            c.execute("UPDATE events SET account='other'")
            self.assertEqual(check(c)['mismatched_events'], 1)
            c.execute('DELETE FROM events')
            self.assertEqual(check(c)['missing_events'], 1)
            c.execute('UPDATE codex_responses SET projected=0')
            result = check(c)
            self.assertEqual((result['pending_records'], result['mismatched_events']), (1, 0))
            c.execute("UPDATE codex_responses SET account='other'")
            self.assertEqual(check(c)['mismatched_events'], 1)

    def test_invalid_native_and_aside_counters_never_form_requests(self):
        state = {'session': 's', 'provider': 'openai'}
        expected = {}
        for item in (
            response('invalid?', usage(1, 1)),
            response('id', {'input_tokens': 1}),
            response('id', usage(1, 0, cached=2)),
            response('id', usage(1, 0, reasoning=1)),
            *(response('id', usage(value, 1)) for value in (-1, True, 1.5, 2**63)),
        ):
            with self.subTest(item=item), self.assertRaises(ValueError):
                src._codex(item, state, expected, set())
        base = dict(role='assistant', timestamp=1000, provider='openai-codex', model='sample', usage={})
        src._aside_line({}, 's', expected)
        src._aside_line(base, 's', expected)
        for change in ({'model': '?'}, {'responseId': '?'}, {'usage': {'output': 1, 'reasoning': 2}}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                src._aside_line({**base, **change}, 's', expected)
        self.assertFalse(expected)

    def test_claude_missing_and_inconsistent_subtotals_do_not_invent_observations(self):
        for value in (None, 9):
            component = calls_message()['message']['usage']
            component['output_tokens_details']['thinking_tokens'] = 1000
            item = next(it for it in component['iterations'] if it.get('type') == 'message')
            item['cache_creation']['ephemeral_5m_input_tokens'] = value
            item.pop('cache_creation_input_tokens', None)
            numbers, observed, pair, bad = src._claude_component(component)
            self.assertTrue(bad)
            self.assertIsNone(pair)
            self.assertEqual((numbers[2], numbers[3], numbers[4], observed), (40, 30, 0, 0))

    def test_claude_streaming_copies_use_largest_complete_observation(self):
        expected, details = {}, set()
        sample = message()
        sample.pop('sessionId')

        def observe(part):
            src._claude({**sample, 'message': {'id': 'copy', 'usage': part}}, 'claude-code', expected, details)

        src._claude({}, 'claude-code', expected, details)
        observe(None)
        observe(dict(input_tokens=0))
        self.assertFalse(expected)
        with self.assertRaises(ValueError):
            observe(dict(iterations='invalid'))
        observe(dict(output_tokens=1, reasoning_output_tokens=0))
        observe(dict(output_tokens=4, cache_creation_input_tokens=3))
        observe(dict(output_tokens=3, reasoning_output_tokens=1))
        want = next(iter(expected.values()))
        self.assertEqual(want.numbers, (0, 0, 4, 3, 1))
        self.assertEqual(want.observed, 0)
        self.assertEqual(want.sessions, ())
        self.assertFalse(details)

    def test_legacy_committed_prefix_requires_a_full_line_even_if_tail_hash_is_missing(self):
        path = self.root / 'history.jsonl'
        path.write_bytes(b'one\ntwo\n')
        saved = dict(inode=path.stat().st_ino, offset=4)
        counts = src._counts()
        self.assertEqual(list(src._committed_lines(path, saved, counts)), [b'one\n'])
        self.assertEqual(counts['pending_files'], 1)
        self.assertFalse(src._prefix(path, {**saved, 'offset': 5}))
        with patch.object(src, '_prefix', return_value=True), self.assertRaises(ValueError):
            list(src._committed_lines(path, {**saved, 'offset': 5}, counts))

    def test_overlapping_roots_and_unreadable_aside_are_reported_once(self):
        missing = str(self.root / 'missing')
        link = self.root / 'nested'
        link.mkdir()
        (link / 'file.jsonl').write_text('{}\n')
        cfg = dict(
            homes=[],
            sources=[
                dict(kind='jsonl', name='codex', route='codex', path=path)
                for path in (str(self.root), str(link), missing)
            ],
        )
        counts = src.reconcile_sources(self.db, cfg)['codex_original']
        self.assertEqual((counts['source_files'], counts['pending_files'], counts['unavailable_sources']), (1, 1, 1))
        cfg['sources'] = [dict(kind='aside', name='aside', path=path) for path in (str(self.root), missing)]
        with self.store.connect() as c:
            counts = src._aside(c, cfg, {})
            self.assertEqual((counts['pending_files'], counts['unavailable_sources']), (1, 1))
            checkpoint = {'file:' + str(link / 'file.jsonl'): {'offset': 3}}
            with patch.object(src, '_committed_lines', side_effect=OSError):
                self.assertEqual(src._aside(c, cfg, checkpoint)['source_errors'], 1)

    def test_opencode_repeated_snapshots_and_partial_files(self):
        paths = [self.root / f'copy-{i}.db' for i in range(6)]
        cfg = dict(homes=[], sources=[dict(kind='opencode', path=str(p)) for p in paths])
        for i, output in enumerate((1, 5, 5, 3)):
            path = paths[i]
            data = dict(role='assistant', modelID='m', providerID='opencode-go', tokens=dict(input=4, output=output))
            with closing(sqlite3.connect(path)) as c, c:
                c.execute(
                    'CREATE TABLE message(id TEXT PRIMARY KEY,time_created INTEGER,time_updated INTEGER,data TEXT)'
                )
                c.execute('INSERT INTO message VALUES (?,?,?,?)', ('same', 1000, 1000, json.dumps(data)))
            collect_opencode(self.store, path)
        # A known committed prefix may contain ignored rows or incomplete token details.
        with closing(sqlite3.connect(paths[0])) as c, c:
            for i, row in enumerate(({}, {'tokens': {'input': 0}}, {'tokens': {'input': 5, 'total': 6}})):
                c.execute(
                    'INSERT INTO message VALUES (?,?,?,?)',
                    (str(i), 1000, 1000, json.dumps({'role': 'assistant', **row})),
                )
            c.execute("INSERT INTO message VALUES ('bad',1000,1000,'{')")
        paths[4].touch()
        result = src.reconcile_sources(self.db, cfg)['opencode']
        self.assertEqual((result['pending_files'], result['unavailable_sources']), (1, 1))
        self.assertEqual((result['unreadable_records'], result['detail_inconsistent_records']), (1, 1))
        self.assertEqual((result['matched_requests'], result['missing_events']), (1, 1))
        with self.store.connect() as c:
            c.execute('UPDATE events SET output=12')
            self.store.save_state(c, 'opencode:' + str(paths[4]), 1000)
        result = src.reconcile_sources(self.db, cfg)['opencode']
        self.assertEqual((result['source_errors'], result['retained_larger']), (1, 1))

    def test_malformed_antigravity_steps_are_not_classified_as_missing_usage(self):
        rows = [
            b'',
            b'\x00',
            b'\x08\x80',
            b'\x0f',
            b'\x0a\x04abc',
            metadata(agy_usage(None), 100),
            metadata(agy_usage(), None),
            metadata(agy_usage(), 100),
        ]
        path = self.root / 'agy.db'
        with closing(sqlite3.connect(path)) as c, c:
            c.execute('CREATE TABLE steps(metadata BLOB)')
            c.executemany('INSERT INTO steps VALUES (?)', [(row,) for row in rows])
        broken = self.root / 'broken.db'
        broken.touch()
        observations, errors, splits = verify._scan_antigravity_dbs([broken, path])
        self.assertEqual((len(observations), errors, splits), (1, 7, 0))
        self.assertEqual(observations[0][1], (10, 90, 20, 7, 5))

    def test_devin_home_discovery_distinguishes_missing_and_changed_events(self):
        path = self.root / devin.DB_RELS[0]
        path.parent.mkdir(parents=True, exist_ok=True)
        cfg = dict(homes=[str(self.root)], sources=[])
        with closing(sqlite3.connect(path)) as c, c:
            c.execute(
                'CREATE TABLE message_nodes(row_id INTEGER PRIMARY KEY, session_id TEXT, node_id TEXT, created_at REAL, chat_message TEXT)'
            )
            for i, (role, request_id, amount) in enumerate(
                (
                    ('user', None, 1),
                    ('assistant', 'r', 50),
                    ('assistant', 'zero', 0),
                ),
                1,
            ):
                message_row = dict(
                    role=role,
                    metadata=dict(
                        request_id=request_id,
                        generation_model='m',
                        metrics=dict(input_tokens=amount),
                    ),
                )
                c.execute(
                    'INSERT INTO message_nodes VALUES (?,?,?,?,?)', (i, 's', str(i), 1000, json.dumps(message_row))
                )
        devin.collect_database(self.store, path, lambda _: 'Test')
        result = verify._devin(self.db, cfg)
        self.assertEqual((result['requests'], result['mismatched_events'], result['missing_events']), (1, 0, 0))
        with self.store.connect() as c:
            c.execute("UPDATE events SET output=output+1 WHERE route='devin'")
        self.assertEqual(verify._devin(self.db, cfg)['mismatched_events'], 1)
        with self.store.connect() as c:
            c.execute('DELETE FROM events')
        self.assertEqual(verify._devin(self.db, cfg)['missing_events'], 1)
        with closing(sqlite3.connect(path)) as c, c:
            c.execute(
                'UPDATE message_nodes SET chat_message=? WHERE row_id=2',
                (json.dumps(dict(role='assistant', metadata=dict(metrics={}))),),
            )
        self.assertEqual(verify._devin(self.db, cfg)['source_errors'], 1)
        path.unlink()
        self.assertEqual(verify._devin(self.db, cfg)['unavailable_sources'], 1)

    def test_devin_db_open_and_schema_failures_are_counted_but_strict_callers_get_errors(self):
        path = self.root / 'no-tables.db'
        cfg = dict(sources=[dict(kind='devin', path=str(path))])
        path.touch()
        with self.assertRaises(sqlite3.Error):
            verify._devin_expected(cfg, {})
        with patch.object(verify, '_devin_db', side_effect=PermissionError):
            self.assertEqual(verify._devin(self.db, cfg)['source_errors'], 1)
            with self.assertRaises(PermissionError):
                verify._devin_expected(cfg, {})
        self.assertEqual(verify._devin(path, cfg)['source_errors'], 1)
        path.unlink()
        self.assertEqual(verify._devin_expected(cfg, {}), {})

    def test_codex_unknown_baseline_and_invalid_components_never_give_full_matches(self):
        with self.store.connect() as c:
            for name, rows in {
                'baseline': [(10, usage(100, 20), usage(0, 0)), (11, usage(150, 25), usage(30, 3))],
                'invalid': [(20, usage(1, 1), usage(1, 1, cached=2))],
                'uncertain': [(30, usage(2, 1), usage(2, 1)), (30, usage(4, 2), usage(2, 1))],
            }.items():
                for ts, counts, last in rows:
                    self.store.codex_point(c, name, ts, 'OpenAI', 'codex', 'm', counts, last)
                if name != 'invalid':
                    self.store.rebuild_codex(c, identity(name))
        result = verify._codex(self.db)
        self.assertEqual(result['zero_request_baseline_sessions'], 1)
        self.assertEqual(result['inconsistent_component_sessions'], 1)
        self.assertEqual(result['ambiguous_timestamp_sessions'], 1)
        self.assertEqual(result['mismatches'], 0)
        self.assertTrue(verify.partial({'codex': result}))

    def test_ambiguous_timestamp_does_not_hide_native_projection_errors(self):
        path = self.root / 'file.jsonl'
        rows = [meta(), model(), response('one', usage(40, 3))]
        path.write_text(''.join(json.dumps(r) + '\n' for r in rows))
        collect_file(self.store, path, 'codex')
        with self.store.connect() as c:
            ts = c.execute('SELECT ts FROM codex_responses').fetchone()[0]
            self.store.codex_point(c, 'native', ts, 'OpenAI', 'codex', 'm', usage(45, 8), usage(45, 8))
        self.assertEqual(verify._codex(self.db)['mismatches'], 1)
        with self.store.connect() as c:
            c.execute('UPDATE codex_responses SET projected=0')
            self.store.codex_point(c, 'native', ts, 'OpenAI', 'codex', 'm', usage(65, 9), usage(20, 1))
        result = verify._codex(self.db)
        self.assertEqual(result['mismatches'], 1)
        self.assertTrue(result['mismatch_samples'][0]['native_mismatch'])
