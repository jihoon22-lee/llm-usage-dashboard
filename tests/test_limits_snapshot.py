import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import cli
from llm_usage.collect_sources import SNAPSHOT_FILE, collect_status, status_files, write_summaries
from llm_usage.notify import limits_snapshot, snapshot_exit_code
from llm_usage.store import Store

HASH = '0123456789ab'
KEYS = {
    'schema',
    'generated',
    'windows',
}
WINDOW_KEYS = {
    'service',
    'account',
    'bucket',
    'label',
    'window_seconds',
    'remaining',
    'resets',
    'checked',
    'status',
    'blocked',
    'model',
    'baseline',
}


def row(route='codex', bucket='weekly', remaining=50.0, status='fresh', **extra):
    return dict(route=route, bucket=bucket, remaining=remaining, status=status, resets=2000, checked=1000, **extra)


def snapshot(*rows, now=1500):
    return limits_snapshot(dict(limits=list(rows), now=now, low_percent=15))


class SnapshotShapeTests(unittest.TestCase):
    def test_keys_are_exactly_the_documented_ones(self):
        base = {'elapsed_percent': 40.0, 'used_percent': 70.0}
        snap = snapshot(row(baseline=base), row(bucket='five_hour', blocked_by=dict(bucket='weekly')))
        self.assertEqual(set(snap), KEYS)
        self.assertEqual(snap['schema'], 'llm-usage.limits.v1')
        self.assertEqual(snap['generated'], 1500)
        for window in snap['windows']:
            self.assertEqual(set(window), WINDOW_KEYS)
        first, second = snap['windows']
        self.assertEqual(
            first,
            dict(
                service='codex',
                account=None,
                bucket='weekly',
                label='Codex 주간',
                window_seconds=604800,
                remaining=50.0,
                resets=2000,
                checked=1000,
                status='fresh',
                blocked=False,
                model=False,
                baseline=base,
            ),
        )
        self.assertEqual((second['blocked'], second['baseline'], second['window_seconds']), (True, None, 18000))

    def test_model_windows_are_marked(self):
        snap = snapshot(
            row(route='claude-code', bucket='seven_day'),
            row(route='claude-code', bucket='seven_day_fable'),
            row(bucket='codex_bengalfox · 10080분'),
        )
        self.assertEqual([w['model'] for w in snap['windows']], [False, True, True])

    def test_baseline_that_is_not_a_dict_is_null_and_missing_values_stay_null(self):
        snap = snapshot(row(baseline='x'), row(bucket='미제공', remaining=None, status='unavailable'))
        self.assertIsNone(snap['windows'][0]['baseline'])
        self.assertIsNone(snap['windows'][1]['remaining'])
        self.assertIsNone(snap['windows'][1]['window_seconds'])

    def test_account_route_hash_never_appears(self):
        snap = snapshot(
            row(route='claude-code'),
            row(route='claude-code:' + HASH, account_label='Max 5x · 기본', bucket='five_hour'),
            row(route='antigravity:' + HASH, account_label='보조', bucket='gemini-5h'),
            row(route='claude-code:unknown', bucket='five_hour'),
        )
        text = json.dumps(snap, ensure_ascii=False)
        self.assertNotIn(HASH, text)
        self.assertNotIn(HASH[:4], text)
        self.assertEqual(
            [(w['service'], w['account']) for w in snap['windows']],
            [('claude-code', None), ('claude-code', 'Max 5x · 기본'), ('antigravity', '보조'), ('claude-code', None)],
        )
        self.assertEqual(snap['windows'][2]['label'], 'Antigravity(보조) 5시간 Gemini')

    def test_retired_and_previous_account_rows_are_skipped_but_stale_ones_kept(self):
        snap = snapshot(
            row(bucket='five_hour', retired=True),
            row(bucket='seven_day', previous_account=True),
            row(bucket='weekly', status='stale', remaining=33.0),
        )
        self.assertEqual(
            [(w['bucket'], w['status'], w['remaining']) for w in snap['windows']], [('weekly', 'stale', 33.0)]
        )


class ExitCodeTests(unittest.TestCase):
    def code(self, *rows, low=15):
        return snapshot_exit_code(snapshot(*rows), low)

    def test_exit_codes(self):
        self.assertEqual(self.code(row(remaining=80), row(bucket='five_hour', remaining=16)), 0)
        self.assertEqual(self.code(row(remaining=80), row(bucket='five_hour', remaining=15)), 1)
        self.assertEqual(self.code(row(remaining=80), row(bucket='five_hour', remaining=0)), 2)
        self.assertEqual(self.code(row(remaining=0), row(bucket='five_hour', remaining=5)), 2)

    def test_undetermined_only_without_a_fresh_value(self):
        self.assertEqual(self.code(), 3)
        self.assertEqual(self.code(row(status='stale', remaining=0)), 3)
        self.assertEqual(self.code(row(remaining=None)), 3)
        self.assertEqual(self.code(row(retired=True, remaining=0)), 3)
        self.assertEqual(self.code(row(status='stale', remaining=0), row(bucket='five_hour', remaining=90)), 0)

    def test_blocked_window_is_not_low_but_a_fresh_exhausted_one_still_is(self):
        blocked = dict(bucket='weekly')
        self.assertEqual(self.code(row(bucket='five_hour', remaining=5, blocked_by=blocked), row(remaining=90)), 0)
        self.assertEqual(self.code(row(bucket='five_hour', remaining=0, blocked_by=blocked), row(remaining=90)), 2)

    def test_threshold_is_the_callers(self):
        self.assertEqual(self.code(row(remaining=30), low=30), 1)
        self.assertEqual(self.code(row(remaining=30), low=29), 0)


class CliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.config = dict(database=str(self.root / 'usage.db'))
        self.store = Store(self.config['database'])

    def run_cli(self, *args):
        out = io.StringIO()
        code = None
        with (
            patch('sys.argv', ['llm-usage', 'limits', *args]),
            patch.object(cli, 'settings', return_value=self.config),
            patch.object(cli.os, 'umask'),
            contextlib.redirect_stdout(out),
        ):
            try:
                cli.main()
            except SystemExit as exc:
                code = exc.code
        return out.getvalue(), code

    def test_plain_limits_is_the_full_dict_and_does_not_exit_nonzero(self):
        with patch.object(Store, 'limits', return_value={'limits': [], 'low_percent': 15, 'now': 1}):
            out, code = self.run_cli()
        self.assertEqual(
            out, json.dumps({'limits': [], 'low_percent': 15, 'now': 1}, ensure_ascii=False, indent=2) + '\n'
        )
        self.assertIsNone(code)

    def test_snapshot_and_exit_code_flags(self):
        data = {'limits': [row(remaining=10)], 'low_percent': 15, 'now': 1500, 'extra': 'internal'}
        with patch.object(Store, 'limits', return_value=data):
            out, code = self.run_cli('--snapshot')
            self.assertIsNone(code)
            self.assertEqual(set(json.loads(out)), KEYS)
            out, code = self.run_cli('--exit-code')
            self.assertEqual(code, 1)
            self.assertEqual(json.loads(out)['extra'], 'internal')
            out, code = self.run_cli('--snapshot', '--exit-code')
            self.assertEqual(code, 1)
            self.assertEqual(set(json.loads(out)), KEYS)

    def test_exit_code_uses_the_configured_low_threshold(self):
        self.config['thresholds'] = {'low_percent': 5}
        self.store = Store(self.config['database'], thresholds=self.config['thresholds'])
        data = {'limits': [row(remaining=10)], 'low_percent': self.store.thresholds['low_percent'], 'now': 1}
        with patch.object(Store, 'limits', return_value=data):
            self.assertEqual(self.run_cli('--exit-code')[1], 0)

    def test_empty_database_is_undetermined(self):
        out, code = self.run_cli('--snapshot', '--exit-code')
        self.assertEqual(code, 3)
        self.assertTrue(all(w['remaining'] is None and w['status'] != 'fresh' for w in json.loads(out)['windows']))


class StateFileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.inbox = self.root / 'inbox'
        self.inbox.mkdir()
        self.store = Store(self.root / 'usage.db')
        self.settings = {'status_inboxes': [str(self.inbox)], 'statusline_summary': True}

    def test_written_atomically_next_to_the_summary_with_owner_only_mode(self):
        write_summaries(self.store, self.settings)
        self.assertEqual(sorted(p.name for p in self.inbox.iterdir()), sorted(['summary.txt', SNAPSHOT_FILE]))
        path = self.inbox / SNAPSHOT_FILE
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        data = json.loads(path.read_text())
        self.assertEqual((data['schema'], set(data)), ('llm-usage.limits.v1', KEYS))

    def test_unwritable_inbox_is_skipped(self):
        write_summaries(self.store, {**self.settings, 'status_inboxes': [str(self.root / 'missing')]})

    def test_collect_loop_writes_it_only_with_the_opt_in(self):
        from llm_usage import collect

        source = Path(collect.__file__).read_text()
        self.assertIn("if current_settings.get('statusline_summary'):\n                    write_summaries(", source)

    def test_collector_does_not_ingest_the_snapshot_or_its_temp_file(self):
        write_summaries(self.store, self.settings)
        (self.inbox / (SNAPSHOT_FILE + '.tmp')).write_text('{"checked": 1, "data": {}}')
        self.assertEqual(status_files(self.inbox), [])
        (self.inbox / 'claude-code.json').write_text('{}')
        self.assertEqual([p.name for p, _ in status_files(self.inbox)], ['claude-code.json'])  # the control
        (self.inbox / 'claude-code.json').unlink()
        collect_status(self.store, self.settings)
        with self.store.connect() as c:
            names = [r[0] for r in c.execute('SELECT name FROM sources')]
            keys = [r[0] for r in c.execute('SELECT key FROM state')]
        self.assertFalse([n for n in names if n in ('claude-code', 'antigravity') or ':' in n])
        self.assertFalse([k for k in keys if k.startswith(('status:', 'status_route:'))])
        self.assertFalse([k for k in keys if 'limits-snapshot' in k])


if __name__ == '__main__':
    unittest.main()
