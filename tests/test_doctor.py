"""`llm-usage doctor`: read-only, honest about missing values, never fails on systemd."""

import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from llm_usage import cli, doctor
from llm_usage.db.migrations import SCHEMA_VERSION
from llm_usage.store import Store
from llm_usage.verify import VERIFY_FORMAT

NOW = 1_800_000_000.0
RUNNING = dict(LoadState='loaded', ActiveState='active', SubState='running', NRestarts='0', Result='success')
DISK = type('Usage', (), {'total': 0, 'used': 0, 'free': 50 * 1024**3})


def running(unit):
    return dict(RUNNING)


class DoctorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.db = self.dir / 'data' / 'usage.db'
        self.config = self.dir / 'config.json'
        self.config.write_text(json.dumps(dict(database=str(self.db))))
        env = patch.dict(os.environ, {'LLM_USAGE_CONFIG': str(self.config)})
        env.start()
        self.addCleanup(env.stop)
        disk = patch.object(doctor.shutil, 'disk_usage', return_value=DISK)
        disk.start()
        self.addCleanup(disk.stop)

    def healthy(self):
        Store(self.db)
        self.put('collector', dict(status='idle', checked=NOW - 30))
        self.put('backup', dict(ts=NOW - 3600, ok=True, file='usage-x.db.gz', size=1000))
        self.put('verify', dict(ts=NOW - 3600, format=VERIFY_FORMAT, ok=True, rollup=dict(matches=True)))
        self.sql("INSERT INTO sources VALUES ('codex', ?, 'ok', '')", (NOW,))

    def sql(self, statement, params=()):
        with contextlib.closing(sqlite3.connect(self.db)) as c, c:
            c.execute(statement, params)

    def put(self, key, value):
        self.sql('INSERT OR REPLACE INTO state VALUES (?,?)', (key, json.dumps(value)))

    def run_checks(self, show=running):
        path, checks = doctor.run_checks(now=NOW, show=show)
        return {c['name']: c for c in checks}, doctor.exit_code(checks)

    def text(self, as_json=False, show=running):
        lines = []
        code = doctor.main(as_json, now=NOW, show=show, out=lines.append)
        return '\n'.join(lines), code

    def test_a_healthy_install_exits_zero(self):
        self.healthy()
        checks, code = self.run_checks()
        self.assertEqual(code, 0)
        self.assertEqual({c['status'] for c in checks.values()}, {'ok'}, checks)
        self.assertEqual(checks['schema']['details']['version'], SCHEMA_VERSION)
        self.assertIsNone(checks['database']['details']['wal_bytes'])  # absent, not 0
        output, code = self.text()
        self.assertEqual(code, 0)
        self.assertIn('[정상] 수집기 heartbeat', output)

    def test_a_stale_heartbeat_is_a_problem(self):
        self.healthy()
        self.put('collector', dict(status='idle', checked=NOW - 3600))
        checks, code = self.run_checks()
        self.assertEqual(checks['collector']['status'], 'problem')
        self.assertEqual(code, 2)

    def test_the_heartbeat_allowance_follows_the_configured_threshold(self):
        self.healthy()
        self.put('collector', dict(status='idle', checked=NOW - 900))
        self.assertEqual(self.run_checks()[0]['collector']['status'], 'problem')
        (self.db.parent / 'local.json').write_text(json.dumps(dict(thresholds=dict(stale_seconds=1200))))
        self.assertEqual(self.run_checks()[0]['collector']['status'], 'ok')

    def test_failed_backup_and_verify_show_the_error_type_only(self):
        self.healthy()
        self.put('backup', dict(ts=NOW - 60, ok=False, error='OSError: No space left on device /home/example/x'))
        self.put('verify', dict(ts=NOW - 60, format=VERIFY_FORMAT, ok=False, error='TimeoutError'))
        checks, code = self.run_checks()
        self.assertEqual(checks['backup']['status'], 'problem')
        self.assertEqual(checks['backup']['details']['error_type'], 'OSError')
        self.assertEqual(checks['verify']['status'], 'problem')
        self.assertIn('TimeoutError', checks['verify']['message'])
        self.assertEqual(code, 2)
        self.assertNotIn('/home/example', self.text()[0])

    def test_partial_verification_and_backup_cleanup_have_distinct_warnings(self):
        self.healthy()
        self.put('verify', dict(ts=NOW - 60, format=VERIFY_FORMAT, ok=True, devin={'pending_records': 1}))
        self.put('backup', dict(ts=NOW - 60, ok=True, cleanup_error='hidden path'))
        checks, code = self.run_checks()
        self.assertEqual(code, 1)
        self.assertEqual(checks['verify']['status'], 'warning')
        self.assertTrue(checks['verify']['details']['partial'])
        self.assertIn('부분 확인', checks['verify']['message'])
        self.assertEqual(checks['backup']['status'], 'warning')
        self.assertNotIn('hidden path', checks['backup']['message'])

    def test_an_old_backup_is_a_warning_and_a_missing_one_is_unknown(self):
        self.healthy()
        self.put('backup', dict(ts=NOW - 3 * 86400, ok=True))
        self.assertEqual(self.run_checks()[0]['backup']['status'], 'warning')
        self.sql("DELETE FROM state WHERE key='backup'")
        checks, code = self.run_checks()
        self.assertEqual(checks['backup']['status'], 'unknown')
        self.assertEqual(code, 0)

    def test_missing_or_unreadable_values_are_not_reported_healthy(self):
        self.healthy()
        self.put('backup', dict(ts=NOW - 60))  # no ok flag
        self.sql("UPDATE state SET data='{broken' WHERE key='verify'")
        self.sql("DELETE FROM state WHERE key='collector'")
        checks, _ = self.run_checks()
        self.assertEqual(checks['backup']['status'], 'unknown')
        self.assertIsNone(checks['backup']['details']['ok'])
        self.assertEqual(checks['verify']['status'], 'warning')
        self.assertEqual(checks['collector']['status'], 'unknown')
        self.assertIsNone(checks['collector']['details']['checked'])

    def test_absurd_or_malformed_values_are_findings_not_tracebacks(self):
        self.healthy()
        self.put('collector', dict(status='idle', checked=1e30))
        self.put('backup', dict(ts=1e30, ok=True))
        self.put('verify', dict(ts=NOW - 60, format=VERIFY_FORMAT, ok=True, claude='x'))
        checks, code = self.run_checks()
        for name in ('collector', 'backup', 'verify'):
            self.assertEqual(checks[name]['status'], 'warning', checks[name])
        self.assertEqual(code, 1)

    def test_local_thresholds_replace_the_config_ones_as_in_the_app(self):
        self.healthy()
        self.config.write_text(json.dumps(dict(database=str(self.db), thresholds=dict(stale_seconds=1200))))
        self.put('collector', dict(status='idle', checked=NOW - 900))
        self.assertEqual(self.run_checks()[0]['collector']['status'], 'ok')
        (self.db.parent / 'local.json').write_text(json.dumps(dict(thresholds=dict(low_percent=10))))
        self.assertEqual(self.run_checks()[0]['collector']['status'], 'problem')

    def test_a_missing_table_is_a_finding_not_a_traceback(self):
        self.healthy()
        self.sql('DROP TABLE sources')
        checks, code = self.run_checks()
        self.assertEqual(checks['sources']['status'], 'problem')
        self.assertIn('OperationalError', checks['sources']['message'])
        self.assertEqual(checks['collector']['status'], 'ok')
        self.assertEqual(code, 2)

    def test_a_source_in_error_is_named_without_its_detail(self):
        self.healthy()
        self.sql(
            "INSERT INTO sources VALUES ('claude-oauth', ?, 'error', 'login someone@example.com at /home/example')",
            (NOW,),
        )
        checks, code = self.run_checks()
        self.assertEqual(checks['sources']['status'], 'warning')
        self.assertEqual(checks['sources']['details']['errors'], [dict(name='claude-oauth', status='error')])
        self.assertEqual(code, 1)
        for as_json in (False, True):
            output = self.text(as_json)[0]
            self.assertIn('claude-oauth', output)
            self.assertNotIn('someone', output)

    def test_a_missing_database_is_reported_and_not_created(self):
        checks, code = self.run_checks()
        self.assertEqual(checks['database']['status'], 'problem')
        self.assertEqual(checks['collector']['status'], 'unknown')
        self.assertEqual(code, 2)
        self.assertFalse(self.db.exists())
        self.assertFalse(self.db.parent.exists())

    def test_a_missing_config_is_a_problem(self):
        self.config.unlink()
        checks, code = self.run_checks()
        self.assertEqual(checks['config']['status'], 'problem')
        self.assertIn('FileNotFoundError', checks['config']['message'])
        self.assertEqual(checks['unit:llm-usage.service']['status'], 'ok')
        self.assertEqual(code, 2)

    def test_a_schema_version_other_than_the_code_is_a_warning(self):
        self.healthy()
        for version in (SCHEMA_VERSION + 1, SCHEMA_VERSION - 1):
            self.sql(f'PRAGMA user_version = {version}')
            checks, code = self.run_checks()
            self.assertEqual(checks['schema']['status'], 'warning')
            self.assertEqual(checks['schema']['details']['version'], version)
            self.assertEqual(code, 1)

    def test_low_disk_space(self):
        self.healthy()
        with patch.object(doctor.shutil, 'disk_usage', return_value=type('U', (), {'free': 100 * 1024**2})):
            self.assertEqual(self.run_checks()[0]['disk']['status'], 'warning')
        with patch.object(doctor.shutil, 'disk_usage', return_value=type('U', (), {'free': 10})):
            self.assertEqual(self.run_checks()[0]['disk']['status'], 'problem')

    def test_systemctl_unavailable_is_unknown_not_failure(self):
        self.healthy()
        with patch.object(doctor.shutil, 'which', return_value=None):
            checks, code = self.run_checks(show=doctor.systemctl_show)
        self.assertEqual(checks['unit:llm-usage.service']['status'], 'unknown')
        self.assertEqual(checks['unit:llm-usage-collector.service']['status'], 'unknown')
        self.assertEqual(code, 0)

    def test_systemctl_errors_and_missing_units_are_unknown(self):
        self.healthy()
        failures = [
            OSError(2, 'gone'),
            subprocess.TimeoutExpired('systemctl', 5),
            subprocess.CompletedProcess([], 1, stdout='', stderr='no bus'),
            subprocess.CompletedProcess([], 0, stdout='LoadState=not-found\nActiveState=inactive\n', stderr=''),
        ]
        for failure in failures:
            effect = dict(side_effect=failure) if isinstance(failure, BaseException) else dict(return_value=failure)
            with (
                patch.object(doctor.shutil, 'which', return_value='/usr/bin/systemctl'),
                patch.object(doctor.subprocess, 'run', **effect),
            ):
                checks, code = self.run_checks(show=doctor.systemctl_show)
            self.assertEqual(checks['unit:llm-usage.service']['status'], 'unknown', failure)
            self.assertEqual(code, 0)

    def test_unit_states(self):
        self.healthy()
        states = {
            'failed': 'problem',
            'inactive': 'problem',
            'activating': 'warning',
        }
        for active, expected in states.items():
            checks, _ = self.run_checks(
                show=lambda unit, a=active: {**RUNNING, 'ActiveState': a, 'Result': 'exit-code'}
            )
            self.assertEqual(checks['unit:llm-usage-collector.service']['status'], expected)
        # Restarts alone are shown, not judged: the counter stays after one watchdog restart.
        checks, _ = self.run_checks(show=lambda unit: {**RUNNING, 'NRestarts': '3'})
        self.assertEqual(checks['unit:llm-usage.service']['status'], 'ok')
        self.assertIn('재시작 3회', checks['unit:llm-usage.service']['message'])

    def cli(self, *args):
        out = io.StringIO()
        with (
            patch('sys.argv', ['llm-usage', 'doctor', *args]),
            patch.object(cli, 'Store', side_effect=AssertionError('Store opened')),
            patch.object(cli, 'settings', side_effect=AssertionError('settings read')),
            patch.object(doctor.shutil, 'which', return_value=None),
            contextlib.redirect_stdout(out),
            self.assertRaises(SystemExit) as exited,
        ):
            cli.main()
        return out.getvalue(), exited.exception.code

    def test_json_output_shape_and_exit_code_through_the_cli(self):
        self.healthy()
        self.put('collector', dict(status='idle', checked=time.time() - 30))
        self.put('backup', dict(ts=time.time() - 60, ok=True))
        self.put('verify', dict(ts=time.time() - 60, format=VERIFY_FORMAT, ok=True))
        output, code = self.cli('--json')
        data = json.loads(output)
        self.assertEqual(set(data), {'status', 'exit_code', 'database', 'checked', 'checks'})
        self.assertEqual(data['exit_code'], code)
        self.assertEqual(code, 0)
        self.assertEqual(data['database'], str(self.db))
        for item in data['checks']:
            self.assertEqual(set(item), {'name', 'title', 'status', 'message', 'details'})
            self.assertIn(item['status'], ('ok', 'warning', 'problem', 'unknown'))
        names = [c['name'] for c in data['checks']]
        for name in ('config', 'database', 'schema', 'collector', 'backup', 'verify', 'sources', 'disk'):
            self.assertIn(name, names)
        text, code = self.cli()
        self.assertEqual(code, 0)
        self.assertIn('결과: 문제 0 · 경고 0 · 미확인 2', text)

    def test_doctor_does_not_modify_the_database_or_its_directory(self):
        self.healthy()
        before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.db.parent.iterdir()}
        self.assertEqual(set(before), {'usage.db'})  # cleanly closed WAL database
        for as_json in (False, True):
            self.text(as_json)
        self.cli()
        after = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.db.parent.iterdir()}
        self.assertEqual(after, before)

    def test_doctor_reads_a_database_held_open_by_a_writer_without_writing(self):
        self.healthy()
        writer = sqlite3.connect(self.db)
        self.addCleanup(writer.close)
        writer.execute('PRAGMA journal_mode=WAL')
        writer.execute("INSERT OR REPLACE INTO state VALUES ('other', '1')")
        writer.commit()
        main = self.db.read_bytes()
        checks, _ = self.run_checks()
        self.assertEqual(checks['collector']['status'], 'ok')
        self.assertIsNotNone(checks['database']['details']['wal_bytes'])
        self.assertEqual(self.db.read_bytes(), main)

    def test_error_type_keeps_only_a_type_shaped_prefix(self):
        cases = {
            'OSError: No space left on device': 'OSError',
            'PermissionError(EACCES)': 'PermissionError(EACCES)',
            'HTTPError 429': 'HTTPError 429',
            'signal SIGABRT': 'signal SIGABRT',
            'exit 3': 'exit 3',
            'someone@example.com failed': None,
            '/home/example/usage.db': None,
            None: None,
        }
        for stored, expected in cases.items():
            self.assertEqual(doctor.error_type(stored), expected, stored)


if __name__ == '__main__':
    unittest.main()
