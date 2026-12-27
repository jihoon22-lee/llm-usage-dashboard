"""The owner can inspect an install and test a backup without changing the live DB."""

import contextlib
import gzip
import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import backup, cli, preflight
from llm_usage.db.migrations import SCHEMA_VERSION
from llm_usage.store import Store


class ToolTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.config = self.home / 'config.json'
        self.db = self.home / 'live.db'
        self.original = dict(
            database=str(self.db),
            homes=[str(self.home)],
            sources=[],
            secret_key='private-signature',
            opencode_auth='use-this-auth',
            other=dict(preserved=True),
        )
        self.enterContext(patch.dict(os.environ, {'LLM_USAGE_CONFIG': str(self.config)}))
        self.enterContext(patch.object(Path, 'home', return_value=self.home))

    def cli(self, *args):
        out = io.StringIO()
        with (
            contextlib.redirect_stdout(out),
            patch('sys.argv', ['llm-usage', *args]),
            patch.object(cli, 'Store', side_effect=AssertionError('opened live store')),
            patch.object(cli, 'settings', side_effect=AssertionError('ran recovery')),
            self.assertRaises(SystemExit) as stop,
        ):
            cli.main()
        self.assertNotIn('private-signature', out.getvalue())
        self.assertNotIn('private-login', out.getvalue())
        return stop.exception.code, json.loads(out.getvalue())

    def test_preflight_without_config_reports_conflicts_and_never_saves(self):
        status = dict(
            BackendState='Running', Self=dict(UserID=5, DNSName='example.'), User={'5': {'LoginName': 'private-login'}}
        )

        def tool(*args):
            if args[0] == 'uv':
                return 'uv ' + preflight.UV_VERSION
            if args[0] == 'node':
                return 'v24.4.1'
            if 'serve' in args:
                return json.dumps({'AllowFunnel': {'example:9444': True}})
            return json.dumps(status)

        with patch.object(preflight, '_output', side_effect=tool):
            code, data = self.cli('doctor', '--preflight', '--json')
        self.assertEqual(code, 2)
        self.assertIsNone(data['database'])
        results = {item['name']: item['status'] for item in data['checks']}
        self.assertEqual(results['uv'], 'ok')
        self.assertEqual(results['node'], 'ok')
        self.assertEqual(results['tailscale'], 'problem')
        self.assertFalse(any(self.home.iterdir()))

    def test_preflight_reports_missing_tools_and_invalid_configuration(self):
        self.config.write_text('{"database": null}')
        with (
            patch.object(preflight, '_output', side_effect=FileNotFoundError),
            patch.object(shutil, 'which', return_value=None),
        ):
            code, data = self.cli('doctor', '--preflight', '--json')
        self.assertEqual(code, 2)
        self.assertGreaterEqual(sum(item['status'] == 'problem' for item in data['checks']), 5)
        self.assertEqual(self.config.read_text(), '{"database": null}')
        self.assertFalse(self.db.exists())

    def test_rescan_preserves_custom_entries_and_requires_explicit_windows_selection(self):
        first = self.home / '.codex/sessions'
        second = self.home / '.claude/projects'
        first.mkdir(parents=True)
        second.mkdir(parents=True)
        stale = dict(name='WSL .claude/projects', path=str(first), kind='jsonl', route='codex', extra=True)
        self.original.update(sources=[stale], status_inboxes=['existing'])
        self.config.write_text(json.dumps(self.original))
        other = self.home / 'windows'
        (other / '.codex/sessions').mkdir(parents=True)
        with (
            patch('sys.argv', ['llm-usage', 'init', '--rescan']),
            patch('llm_usage.cli.subprocess.check_output', side_effect=AssertionError),
        ):
            cli.main()
        data = json.loads(self.config.read_text())
        self.assertEqual(data['sources'][0], stale)
        self.assertEqual(len(data['sources']), 2)
        self.assertEqual(data['sources'][1]['path'], str(second))
        self.assertNotEqual(data['sources'][1]['name'], stale['name'])
        self.assertEqual(
            {k: v for k, v in data.items() if k != 'sources'},
            {k: v for k, v in self.original.items() if k != 'sources'},
        )
        with patch('llm_usage.cli.atomic_json', side_effect=AssertionError('unexpected rewrite')):
            cli.rescan()
        with patch('llm_usage.cli.windows_homes', return_value=[other]):
            cli.rescan(['selected'])
        data = json.loads(self.config.read_text())
        self.assertEqual(data['homes'], [str(self.home), str(other)])
        self.assertEqual(len(data['sources']), 3)
        self.assertEqual(data['status_inboxes'][0], 'existing')
        self.assertEqual(data['secret_key'], 'private-signature')
        self.assertFalse(self.db.exists())

    def test_rescan_does_not_replace_malformed_settings(self):
        self.config.write_text('{')
        with self.assertRaises(ValueError):
            cli.rescan()
        self.assertEqual(self.config.read_text(), '{')

    def snapshot(self):
        self.config.write_text(json.dumps(self.original))
        (self.home / 'local.json').write_text(json.dumps({'notify': {'url': 'private-signature'}}))
        store = Store(self.db)
        with store.connect() as c:
            store.event(
                c,
                'e',
                1723000000,
                'OpenAI',
                'codex',
                'test',
                dict(uncached_input=30, cached_input=10, output=5, reasoning=2, cache_creation=4),
            )
        saved = backup.backup_now(self.db)
        self.assertTrue(saved['ok'])
        return self.home / 'backups' / saved['file']

    def test_verify_latest_and_gzip_without_writing_a_database_in_place(self):
        source = self.snapshot()
        before = {p.name: p.stat().st_mtime_ns for p in self.home.iterdir()}
        code, details = self.cli('backup', 'verify', '--json')
        self.assertEqual(code, 0, details)
        self.assertEqual(details['settings'], ['local.json'])
        self.assertEqual((details['requests'], details['recorded_tokens']), (1, 49))
        self.assertEqual(details['schema'], SCHEMA_VERSION)
        self.assertEqual(before, {p.name: p.stat().st_mtime_ns for p in self.home.iterdir()})
        legacy = self.home / 'copy.db.gz'
        with self.db.open('rb') as src, gzip.open(legacy, 'wb') as dst:
            shutil.copyfileobj(src, dst)
        self.db.unlink()
        self.config.unlink()
        code, details = self.cli('backup', 'verify', '--file', str(legacy), '--json')
        self.assertEqual(code, 0, details)
        self.assertEqual(details['requests'], 1)
        self.assertFalse(self.db.exists())
        self.assertTrue(source.is_file())

    def test_damaged_snapshot_and_settings_report_failure_without_content(self):
        source = self.snapshot()
        sidecar = source.with_name('local.json-' + backup.backup_stamp(source.name))
        sidecar.write_text('private-signature')
        code, result = self.cli('backup', 'verify', '--json')
        self.assertEqual(code, 2)
        self.assertIn('local.json', result['error'])
        sidecar.write_text('{}')
        source.write_bytes(source.read_bytes()[:24])
        self.assertEqual(self.cli('backup', 'verify', '--json')[0], 2)
        self.assertEqual(self.cli('backup', 'verify', '--file', str(self.db), '--json')[0], 2)

    def test_newer_schema_is_refused_and_older_snapshot_migrates_only_in_scratch(self):
        self.snapshot()
        store = Store(self.db)
        for version, expected in [(SCHEMA_VERSION - 1, 0), (SCHEMA_VERSION + 1, 2)]:
            with store.connect() as c:
                c.execute(f'PRAGMA user_version={version}')
            self.assertTrue(backup.backup_now(self.db)['ok'])
            code, result = self.cli('backup', 'verify', '--json')
            self.assertEqual(code, expected, result)
            with store.connect() as c:
                self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0], version)
