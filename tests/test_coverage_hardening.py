"""Targeted unit tests for hook scripts, backfill, reconcile worker, simulator, CLI, and packaging."""

import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from llm_usage import claudehook, cli, collect_backfill, diagnostics, reconcile_job, simulator, statusline
from llm_usage.providers import codex as codex_provider
from llm_usage.store import Store, identity, stamp


def _load_packaging(name: str):
    pkg_dir = str(Path(__file__).resolve().parents[1] / 'packaging')
    if pkg_dir not in sys.path:
        sys.path.insert(0, pkg_dir)
    spec = importlib.util.spec_from_file_location(name, Path(pkg_dir) / f'{name}.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class StatuslineAndHookTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_statusline_sanitize_and_validate_errors(self):
        self.assertEqual(
            statusline.sanitize(
                'claude-code',
                {
                    'rate_limits': {
                        'invalid!bucket': {'used_percentage': 10},
                        'five_hour': {'used_percentage': 42.5, 'resets_at': 12345},
                        'bad_row': 'not-a-dict',
                    }
                },
            ),
            {'rate_limits': {'five_hour': {'used_percentage': 42.5, 'resets_at': 12345}}},
        )
        with self.assertRaises(ValueError):
            statusline.validate_observation('not-a-dict')
        with self.assertRaises(ValueError):
            statusline.validate_observation(
                {'session': 'bad-hex', 'context_state': 'missing', 'current_state': 'missing'}
            )
        with self.assertRaises(ValueError):
            statusline.validate_observation({'session': None, 'context_state': 'bogus', 'current_state': 'missing'})

    def test_statusline_targets_and_main(self):
        cfg_home = self.root / 'claude-alt'
        cfg_home.mkdir()
        (cfg_home / '.claude.json').write_text(
            json.dumps({'oauthAccount': {'accountUuid': 'user-1', 'organizationUuid': 'org-1'}})
        )
        name, acct = statusline.claude_target({'CLAUDE_CONFIG_DIR': str(cfg_home)})
        self.assertTrue(name.startswith('claude-code@'))
        self.assertIsNotNone(acct)

        default_name, _ = statusline.claude_target({})
        self.assertEqual(default_name, 'claude-code.json')

        # Antigravity target: explicit ANTIGRAVITY_HOME with malformed token & valid token
        agy_home = self.root / 'agy-home'
        tok = agy_home / '.gemini/antigravity-cli/antigravity-oauth-token'
        tok.parent.mkdir(parents=True)
        tok.write_text('not-json')
        name2, acct2 = statusline.antigravity_target(self.root, {'ANTIGRAVITY_HOME': str(agy_home)})
        self.assertTrue(name2.startswith('antigravity@'))
        self.assertIsNone(acct2)

        tok.write_text(json.dumps({'id_token_email': 'User@Example.COM'}))
        _, acct3 = statusline.antigravity_target(self.root, {'ANTIGRAVITY_HOME': str(agy_home)})
        self.assertEqual(len(acct3), 64)

        # Alternate HOME relative to login_home triggers antigravity@<tag>.json
        fake_login = self.root / 'login-home'
        inbox = fake_login / 'inbox'
        inbox.mkdir(parents=True)
        with patch('pwd.getpwuid', return_value=SimpleNamespace(pw_dir=str(fake_login))):
            alt_name, _ = statusline.antigravity_target(inbox, {'HOME': str(agy_home)})
        self.assertTrue(alt_name.startswith('antigravity@'))

        # statusline.main() for claude-code with summary.txt & original command
        inbox_dir = self.root / 'status-inbox'
        inbox_dir.mkdir()
        (inbox_dir / 'summary.txt').write_text('5h 80%')
        (inbox_dir / 'claude-code-original.json').write_text(json.dumps({'command': f'{sys.executable} -c "pass"'}))
        raw = json.dumps({'rate_limits': {'five_hour': {'used_percentage': 20, 'resets_at': 9999999999}}}).encode()
        stdout = io.StringIO()
        with (
            patch.object(sys, 'argv', ['statusline.py', '--route', 'claude-code', '--directory', str(inbox_dir)]),
            patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(raw))),
            patch.object(sys, 'stdout', stdout),
            patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop('CLAUDE_CONFIG_DIR', None)
            code = statusline.main()
        self.assertEqual(code, 0)
        self.assertIn('5h 80%', stdout.getvalue())
        self.assertTrue((inbox_dir / 'claude-code.json').exists())

        # statusline.main() for antigravity + invalid JSON error isolation
        with (
            patch.object(sys, 'argv', ['statusline.py', '--route', 'antigravity', '--directory', str(inbox_dir)]),
            patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(b'{bad-json'))),
            patch.object(sys, 'stdout', io.StringIO()),
        ):
            self.assertEqual(statusline.main(), 0)

        # statusline.main() unidentified account home raises internally and still returns 0
        with (
            patch.object(sys, 'argv', ['statusline.py', '--route', 'claude-code', '--directory', str(inbox_dir)]),
            patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(raw))),
            patch.object(statusline, 'claude_target', return_value=(None, None)),
            patch.object(sys, 'stdout', io.StringIO()),
        ):
            self.assertEqual(statusline.main(), 0)

    def test_claudehook_main_and_prune(self):
        # Malformed UUID returns None
        bad_acct = self.root / 'bad.json'
        bad_acct.write_text(json.dumps({'oauthAccount': {'accountUuid': 'bad uuid!', 'organizationUuid': 'org'}}))
        self.assertIsNone(claudehook.native_account(bad_acct))

        # Prune branch when int(now) % 50 == 0
        inbox = self.root / 'hook-inbox'
        self.assertTrue(claudehook.record(inbox, 'SessionStart', 'sess-1', now=100.0))
        self.assertTrue(claudehook.record(inbox, 'Stop', 'sess-2', now=2000000.0))

        # main() valid & invalid stdin
        payload = json.dumps({'hook_event_name': 'UserPromptSubmit', 'session_id': 'sess-main'}).encode()
        with (
            patch.object(sys, 'argv', ['claudehook.py', '--directory', str(inbox)]),
            patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(payload))),
        ):
            self.assertEqual(claudehook.main(), 0)
        with (
            patch.object(sys, 'argv', ['claudehook.py', '--directory', str(inbox)]),
            patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(b'{broken'))),
        ):
            self.assertEqual(claudehook.main(), 0)


class BackfillAndReconcileWorkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')

    def test_backfill_jsonl_opencode_devin_and_attribution(self):
        # 1. Codex JSONL: invalid JSON line + missing sid + valid meta
        codex_bad = self.root / 'codex_bad.jsonl'
        codex_bad.write_text('{"type":"session_meta"\n{"type":"session_meta","payload":{}}\n')
        collect_backfill.backfill_jsonl(self.store, codex_bad, 'codex')

        # 2. Claude JSONL: invalid JSON, non-assistant, duplicate mid, valid assistant
        claude_file = self.root / 'claude.jsonl'
        claude_file.write_text(
            '{"type":"assistant"\n'
            '{"type":"user","text":"assistant"}\n'
            '{"type":"assistant","sessionId":"s-c1","cwd":"/work/proj","isSidechain":true,"message":{"id":"m1"}}\n'
            '{"type":"assistant","sessionId":"s-c1","cwd":"/work/proj","message":{"id":"m1"}}\n'
        )
        with self.store.connect() as c:
            self.store.event(
                c, identity('claude-code', 'm1'), 1000, 'Anthropic', 'claude-code', 'claude-sonnet-4-6', {'output': 10}
            )
        collect_backfill.backfill_jsonl(self.store, claude_file, 'claude-code')
        with self.store.connect() as c:
            row = c.execute(
                'SELECT session, project, agent_kind FROM events WHERE id=?', (identity('claude-code', 'm1'),)
            ).fetchone()
        self.assertEqual((row['session'], row['project'], row['agent_kind']), ('s-c1', 'proj', 'sub'))

        # 3. OpenCode SQLite: with session table AND without session table
        from contextlib import closing

        oc1 = self.root / 'opencode1.db'
        with closing(sqlite3.connect(oc1)) as oc, oc:
            oc.execute('CREATE TABLE session (id TEXT, directory TEXT, parent_id TEXT)')
            oc.execute('CREATE TABLE message (id TEXT, session_id TEXT)')
            oc.execute("INSERT INTO session VALUES ('oc-s1', '/code/alpha', 'parent-1')")
            oc.execute("INSERT INTO message VALUES ('oc-m1', 'oc-s1')")
        with self.store.connect() as c:
            self.store.event(c, identity('opencode', 'oc-m1'), 1000, 'OpenCode', 'opencode-go', 'glm-5', {'output': 5})
        collect_backfill.backfill_opencode(self.store, oc1)
        with self.store.connect() as c:
            row = c.execute(
                'SELECT session, project, agent_kind FROM events WHERE id=?', (identity('opencode', 'oc-m1'),)
            ).fetchone()
        self.assertEqual((row['session'], row['project'], row['agent_kind']), ('oc-s1', 'alpha', 'sub'))

        oc2 = self.root / 'opencode2.db'
        with closing(sqlite3.connect(oc2)) as oc, oc:
            oc.execute('CREATE TABLE message (id TEXT)')
            oc.execute("INSERT INTO message VALUES ('oc-m2')")
        collect_backfill.backfill_opencode(self.store, oc2)

        # 4. Devin SQLite: with sessions table + malformed/user/missing-rid rows
        devin_db = self.root / 'sessions.db'
        with closing(sqlite3.connect(devin_db)) as dv, dv:
            dv.execute('CREATE TABLE sessions (id TEXT, working_directory TEXT)')
            dv.execute('CREATE TABLE message_nodes (session_id TEXT, chat_message TEXT)')
            dv.execute("INSERT INTO sessions VALUES ('dv-s1', '/repo/beta')")
            dv.execute("INSERT INTO message_nodes VALUES ('dv-s1', 'not-json')")
            dv.execute("INSERT INTO message_nodes VALUES ('dv-s1', ?)", (json.dumps({'role': 'user'}),))
            dv.execute(
                "INSERT INTO message_nodes VALUES ('dv-s1', ?)", (json.dumps({'role': 'assistant', 'metadata': {}}),)
            )
            dv.execute(
                "INSERT INTO message_nodes VALUES ('dv-s1', ?)",
                (json.dumps({'role': 'assistant', 'metadata': {'metrics': {'x': 1}, 'request_id': 'dv-r1'}}),),
            )
        with self.store.connect() as c:
            self.store.event(c, identity('devin', 'dv-r1'), 1000, 'Devin', 'devin', 'swe-1.5', {'output': 8})
        cfg = {'sources': [{'name': 'Devin', 'kind': 'devin', 'path': str(devin_db)}], 'homes': []}
        collect_backfill.backfill_devin(self.store, cfg)
        with self.store.connect() as c:
            row = c.execute('SELECT session, project FROM events WHERE id=?', (identity('devin', 'dv-r1'),)).fetchone()
        self.assertEqual((row['session'], row['project']), ('dv-s1', 'beta'))

        # 5. backfill_attribution failure path + success path
        bad_oc = self.root / 'bad_oc.db'
        bad_oc.write_text('not a sqlite db')
        cfg_fail = {
            'sources': [{'name': 'BrokenOC', 'kind': 'opencode', 'route': 'opencode-go', 'path': str(bad_oc)}],
            'homes': [],
        }
        with patch.object(collect_backfill, 'backfill_devin', side_effect=OSError('boom')):
            collect_backfill.backfill_attribution(self.store, cfg_fail)
        with self.store.connect() as c:
            self.assertFalse(self.store.state(c, 'backfill_v2'))

        cfg_ok = {
            'sources': [
                {'name': 'OC', 'kind': 'opencode', 'route': 'opencode-go', 'path': str(oc1)},
                {'name': 'Claude', 'kind': 'jsonl', 'route': 'claude-code', 'path': str(claude_file.parent)},
            ],
            'homes': [],
        }
        collect_backfill.backfill_attribution(self.store, cfg_ok)
        with self.store.connect() as c:
            self.assertTrue(self.store.state(c, 'backfill_v2'))

    def test_reconcile_job_main_and_helpers(self):
        self.assertEqual(reconcile_job.exit_text(-999), 'signal 999')
        self.assertEqual(reconcile_job.exit_text(2), 'exit 2')
        self.assertIsNone(reconcile_job._decode(b'not-json'))

        # stop() escalates to kill() on TimeoutExpired
        proc = MagicMock()
        proc.poll.return_value = None
        proc.wait.side_effect = [subprocess.TimeoutExpired('x', 10), 0]
        proc.stdin = MagicMock()
        proc.stdout = MagicMock()
        reconcile_job.stop(proc)
        proc.send_signal.assert_called_once_with(signal.SIGABRT)
        proc.kill.assert_called_once()

        # main() success path
        out = io.StringIO()
        req = json.dumps({'database': str(self.store.path), 'settings': {'homes': [], 'sources': []}})
        with (
            patch('faulthandler.enable'),
            patch.object(sys, 'stdin', io.StringIO(req)),
            patch.object(sys, 'stdout', out),
            patch('llm_usage.verify.reconcile', return_value={'ok': True}),
        ):
            reconcile_job.main()
        self.assertEqual(json.loads(out.getvalue()), {'ok': True})

        # main() error path writes sanitized error JSON and exits 1
        out_err = io.StringIO()
        with (
            patch('faulthandler.enable'),
            patch.object(sys, 'stdin', io.StringIO(req)),
            patch.object(sys, 'stdout', out_err),
            patch('llm_usage.verify.reconcile', side_effect=RuntimeError('secret-path')),
            self.assertRaises(SystemExit) as ex,
        ):
            reconcile_job.main()
        self.assertEqual(ex.exception.code, 1)
        self.assertIn('RuntimeError', json.loads(out_err.getvalue())['error'])

        # run_reconcile non-dict output raises ReconcileFailed('ValueError')
        with self.assertRaises(reconcile_job.ReconcileFailed) as ex2:
            reconcile_job.run_reconcile(
                self.store.path,
                {},
                command=[sys.executable, '-c', 'import sys; sys.stdin.read(); print("[1, 2]")'],
            )
        self.assertEqual(str(ex2.exception), 'ValueError')


class SimulatorCliDiagnosticsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')

    def test_simulator_edge_cases(self):
        import re

        mre = re.compile(r'^[A-Za-z0-9._:/-]+$')
        self.assertEqual(simulator.validate_substitutions(None, mre), [])
        for bad in (
            'not-a-list',
            [{} for _ in range(21)],
            ['not-a-dict'],
            [{'from_model': 'bad!', 'to_model': 'm2', 'ratio': 0.5}],
            [{'from_model': 'm1', 'to_model': 'm2', 'ratio': True}],
            [{'from_model': 'm1', 'to_model': 'm2', 'ratio': 1.5}],
        ):
            with self.assertRaises(ValueError):
                simulator.validate_substitutions(bad, mre)
        self.assertEqual(
            simulator.validate_substitutions(
                [
                    {'from_model': 'm1', 'to_model': 'm1', 'ratio': 0.5},
                    {'from_model': 'm1', 'to_model': 'm2', 'ratio': 0},
                ],
                mre,
            ),
            [],
        )

        now = stamp('2026-10-15T12:00:00Z')
        # Empty DB 'all', 'today', 'month', '1h', invalid period, invalid scope, empty aliased project
        for period in ('all', 'today', 'month', '1h'):
            res = simulator.simulate(self.store, period=period, now=now)
            self.assertEqual(res['total_tokens'], 0)
        with self.assertRaises(ValueError):
            simulator.simulate(self.store, period='bogus', now=now)
        with self.assertRaises(ValueError):
            simulator.simulate(self.store, period='7d', scope='unknown:x', now=now)
        res_empty_alias = simulator.simulate(
            self.store, period='7d', scope='project:nonexistent', project_aliases={'raw': 'other'}, now=now
        )
        self.assertEqual(res_empty_alias['total_tokens'], 0)

        # Unpriced source model substituted to priced & unpriced targets + custom period + scope
        with self.store.connect() as c:
            self.store.event(
                c,
                'e-sim-1',
                now - 1800,
                'Anthropic',
                'claude-code',
                'unpriced-src',
                {'uncached_input': 1000, 'output': 500},
                project='raw-proj',
            )
        pricing = {'priced-dst': {'input': 1.0, 'output': 2.0}}
        res2 = simulator.simulate(
            self.store,
            period='custom',
            start='2026-10-14',
            end='2026-10-15',
            scope='project:Unified',
            project_aliases={'raw-proj': 'Unified'},
            substitutions=[{'from_model': 'unpriced-src', 'to_model': 'priced-dst', 'ratio': 0.5}],
            pricing=pricing,
            subscriptions={'claude-code': 20},
            now=now,
        )
        self.assertIsNone(res2['baseline_api_period'])
        self.assertIsNone(res2['simulated_api_period'])
        self.assertEqual(res2['breakdown'][0]['baseline_cost'], None)

        res3 = simulator.simulate(self.store, period='all', pricing=pricing, now=now)
        self.assertEqual(res3['total_tokens'], 1500)

    def test_diagnostics_validation_and_backup_listing(self):
        self.assertIsNone(diagnostics.validate_refresh_targets(None))
        self.assertIsNone(diagnostics.validate_refresh_targets(['codex', 'all']))
        with self.assertRaises(ValueError):
            diagnostics.validate_refresh_targets([])
        with self.assertRaises(ValueError):
            diagnostics.validate_refresh_targets(['invalid-target'])

        bdir = Path(self.store.path).parent / 'backups'
        bdir.mkdir()
        (bdir / 'usage-20260101.db.gz').write_bytes(b'1234')
        info = diagnostics.system_diagnostics(self.store)
        self.assertEqual(info['backups']['count'], 1)
        self.assertEqual(info['backups']['total_bytes'], 4)

    def test_codex_thread_poll_and_cli_dispatch(self):
        # poll_codex_thread success (with valid & bad groups), empty, and exception paths
        with self.store.connect() as c:
            self.store.event(c, 'cx1', 1000, 'OpenAI', 'codex', 'gpt-5', {'output': 10}, session='thread-1')

        def fake_read(_bin, extra=None, **_kw):
            extra['account/usage/read'] = {
                'threadUsage': {
                    'groups': [
                        {'totalTokens': 'bad'},
                        {'model': 'bad!model', 'totalTokens': 50, 'inputTokens': 30, 'outputTokens': 20},
                        {'model': 'gpt-5', 'totalTokens': 100, 'inputTokens': 80, 'outputTokens': 20},
                    ]
                }
            }

        with patch.object(codex_provider, 'read_codex', side_effect=fake_read):
            codex_provider.poll_codex_thread(self.store, {'codex_binary': 'codex'})
        with self.store.connect() as c:
            saved = self.store.state(c, 'codex-thread:usage')
        self.assertEqual(len(saved['groups']), 2)

        # Reset checked time and exercise error branch
        with self.store.connect() as c:
            self.store.save_state(c, 'codex-thread:checked', 0)
        with patch.object(codex_provider, 'read_codex', side_effect=RuntimeError('cli failed')):
            codex_provider.poll_codex_thread(self.store, {'codex_binary': 'codex'})
        with self.store.connect() as c:
            row = c.execute("SELECT status FROM sources WHERE name='codex-thread-usage'").fetchone()
        self.assertEqual(row['status'], 'error')

        # CLI main() subcommands (doctor, init, install-hooks, collect, telemetry, brief, usage, error)
        cfg = {'database': str(self.store.path), 'thresholds': {}}
        with (
            patch.object(sys, 'argv', ['llm-usage', 'doctor', '--json']),
            patch('llm_usage.doctor.main', return_value=0),
        ):
            with self.assertRaises(SystemExit) as ex:
                cli.main()
            self.assertEqual(ex.exception.code, 0)
        with patch.object(sys, 'argv', ['llm-usage', 'init']), patch.object(cli, 'initialize') as init_m:
            cli.main()
            init_m.assert_called_once()
        with (
            patch.object(sys, 'argv', ['llm-usage', 'install-hooks']),
            patch.object(cli, 'install_hooks', side_effect=ValueError('bad')),
        ):
            with self.assertRaises(SystemExit):
                cli.main()
        with (
            patch.object(sys, 'argv', ['llm-usage', 'collect', '--once']),
            patch.object(cli, 'settings', return_value=cfg),
            patch('llm_usage.collect.run') as run_m,
        ):
            cli.main()
            run_m.assert_called_once_with(cfg, True)
        with (
            patch.object(sys, 'argv', ['llm-usage', 'telemetry', '--token-file', str(self.root / 'tok')]),
            patch.object(cli, 'settings', return_value=cfg),
            patch('llm_usage.telemetry.serve') as serve_m,
        ):
            cli.main()
            serve_m.assert_called_once()
        buf = io.StringIO()
        with (
            patch.object(sys, 'argv', ['llm-usage', 'brief']),
            patch.object(cli, 'settings', return_value=cfg),
            patch.object(sys, 'stdout', buf),
        ):
            cli.main()
        self.assertTrue(buf.getvalue().strip())
        buf2 = io.StringIO()
        with (
            patch.object(sys, 'argv', ['llm-usage', 'usage', '--period', '7d']),
            patch.object(cli, 'settings', return_value=cfg),
            patch.object(sys, 'stdout', buf2),
        ):
            cli.main()
        self.assertIn('"totals"', buf2.getvalue())


class PackagingCoverageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_system_update_helpers_and_branches(self):
        su = _load_packaging('system_update')
        self.assertIn('alice ALL=(root) NOPASSWD:', su.sudoers_text('alice'))
        self.assertIsNone(su.service_value('[Unit]\nFoo=1\n', 'ExecStart'))

        # healthy() ok and timeout
        resp_ok = MagicMock()
        resp_ok.__enter__.return_value = SimpleNamespace(status=200)
        opener_ok = MagicMock()
        opener_ok.open.return_value = resp_ok
        with patch('urllib.request.build_opener', return_value=opener_ok):
            self.assertTrue(su.healthy(seconds=1))
        opener_fail = MagicMock()
        opener_fail.open.side_effect = OSError('refused')
        with patch('urllib.request.build_opener', return_value=opener_fail), patch.object(su.time, 'sleep'):
            self.assertFalse(su.healthy(seconds=0.001))

        # restart_and_check() all 4 outcomes
        with patch.object(su.subprocess, 'run', return_value=SimpleNamespace(returncode=1)):
            self.assertEqual(su.restart_and_check(), '재시작')
        with (
            patch.object(su.subprocess, 'run', return_value=SimpleNamespace(returncode=0)),
            patch.object(su, 'healthy', return_value=False),
        ):
            self.assertEqual(su.restart_and_check(), '웹 health')
        with (
            patch.object(su.subprocess, 'run', return_value=SimpleNamespace(returncode=0)),
            patch.object(su, 'healthy', return_value=True),
            patch.object(su, 'collector_running', return_value=False),
        ):
            self.assertEqual(su.restart_and_check(), '수집기 실행')
        with (
            patch.object(su.subprocess, 'run', return_value=SimpleNamespace(returncode=0)),
            patch.object(su, 'healthy', return_value=True),
            patch.object(su, 'collector_running', return_value=True),
        ):
            self.assertIsNone(su.restart_and_check())

        # install_sudoers() new, unchanged, replaced
        sudoers_file = self.root / 'sudoers'
        backup_dir = self.root / 'bak'
        backup_dir.mkdir()
        with patch.object(su, 'SUDOERS', sudoers_file), patch.object(su.subprocess, 'run'):
            self.assertTrue(su.install_sudoers('alice', backup_dir))
            self.assertFalse(su.install_sudoers('alice', backup_dir))
            sudoers_file.chmod(0o644)
            sudoers_file.write_text('# old\n')
            self.assertTrue(su.install_sudoers('alice', backup_dir))
            self.assertTrue((backup_dir / 'sudoers-llm-usage').exists())

        # main() non-root error
        with (
            patch.object(sys, 'argv', ['system_update.py']),
            patch.object(su.os, 'geteuid', return_value=1000),
            self.assertRaises(SystemExit),
        ):
            su.main()

    def test_install_helpers_and_guards(self):
        inst = _load_packaging('install')
        with patch.object(inst.subprocess, 'run', return_value=SimpleNamespace(stdout='ok')):
            self.assertEqual(inst.run('echo', 'ok', capture=True), 'ok')

        # build_frontend skips when dist already exists
        fake_proj = self.root / 'proj'
        (fake_proj / 'frontend').mkdir(parents=True)
        (fake_proj / 'frontend/package.json').write_text('{}')
        (fake_proj / 'llm_usage/web/dist').mkdir(parents=True)
        (fake_proj / 'llm_usage/web/dist/index.html').write_text('<html/>')
        with patch.object(inst, 'PROJECT', fake_proj), patch.object(inst.subprocess, 'run') as sub_m:
            inst.build_frontend(SimpleNamespace(pw_dir=str(self.root), pw_name='owner'))
            sub_m.assert_not_called()

        # _register_resource_guard missing directory raises RuntimeError
        with patch.object(
            inst, 'Path', side_effect=lambda p: self.root / 'missing-rg' if p == '/opt/wsl-resource-guard' else Path(p)
        ):
            with self.assertRaises(RuntimeError):
                inst._register_resource_guard('https://host.example:9444')

        # main() non-root error
        with (
            patch.object(sys, 'argv', ['install.py']),
            patch.object(inst.os, 'geteuid', return_value=1000),
            self.assertRaises(SystemExit),
        ):
            inst.main()

    def test_deploy_helpers_and_error_paths(self):
        dep = _load_packaging('deploy')
        with patch.object(dep, 'run', return_value=SimpleNamespace(stdout=' 42 \n')):
            self.assertEqual(dep.unit('llm-usage.service', 'MainPID'), '42')
            self.assertEqual(dep.started('llm-usage.service'), 42)

        # wait() true and false
        self.assertTrue(dep.wait(lambda: True, 1))
        with patch.object(dep.time, 'sleep'):
            self.assertFalse(dep.wait(lambda: False, 0.001))

        # healthy() true and false
        resp = MagicMock()
        resp.__enter__.return_value = SimpleNamespace(status=200)
        opener = MagicMock()
        opener.open.return_value = resp
        with patch('urllib.request.build_opener', return_value=opener):
            self.assertTrue(dep.healthy())
        opener.open.side_effect = OSError
        with patch('urllib.request.build_opener', return_value=opener):
            self.assertFalse(dep.healthy())

        # build_frontend skips when no package.json or dist exists, runs npm otherwise
        rel = self.root / 'rel1'
        rel.mkdir()
        dep.build_frontend(rel)
        (rel / 'frontend').mkdir()
        (rel / 'frontend/package.json').write_text('{}')
        (rel / 'frontend/node_modules').mkdir()
        with patch.object(dep.subprocess, 'run'):
            with self.assertRaises(RuntimeError):
                dep.build_frontend(rel)
        (rel / 'llm_usage/web/dist').mkdir(parents=True)
        (rel / 'llm_usage/web/dist/index.html').write_text('<html/>')
        dep.build_frontend(rel)

        # switch() replaces pre-existing current.new symlink
        root = self.root / 'deploy-root'
        (root / 'releases/abc').mkdir(parents=True)
        (root / 'current.new').symlink_to(root / 'releases/abc')
        dep.switch(root / 'releases/abc', root=root)
        self.assertEqual(dep.current_release(root=root), root / 'releases/abc')

        # previous_release() ignores bad lines and non-healthy entries
        (root / 'history').write_text('bad line\n100 abc healthy\n101 def failed\n')
        self.assertIsNone(dep.previous_release(root=root))

        # running_release() returns False when PID invalid or OSError
        with patch.object(dep, 'unit', return_value='0'):
            self.assertFalse(dep.running_release(root / 'releases/abc', self.root / 'u.db'))

        # restart() all failure branches
        with patch.object(dep, 'run', return_value=SimpleNamespace(returncode=1)):
            self.assertEqual(dep.restart(1, 1, self.root / 'u.db'), 'denied')
        with (
            patch.object(dep, 'run', return_value=SimpleNamespace(returncode=0)),
            patch.object(dep, 'wait', side_effect=[False]),
        ):
            self.assertEqual(dep.restart(1, 1, self.root / 'u.db'), 'unhealthy')
        with (
            patch.object(dep, 'run', return_value=SimpleNamespace(returncode=0)),
            patch.object(dep, 'wait', side_effect=[True, False]),
        ):
            self.assertEqual(dep.restart(1, 1, self.root / 'u.db'), 'not restarted')
        with (
            patch.object(dep, 'run', return_value=SimpleNamespace(returncode=0)),
            patch.object(dep, 'wait', side_effect=[True, True, False]),
        ):
            self.assertEqual(dep.restart(1, 1, self.root / 'u.db'), 'no heartbeat')

        # tree_checks() rejects non-main and dirty tree
        with patch.object(dep, 'run', return_value=SimpleNamespace(stdout='feat/x\n')), self.assertRaises(SystemExit):
            dep.tree_checks()
        with (
            patch.object(dep, 'run', side_effect=[SimpleNamespace(stdout='main\n'), SimpleNamespace(stdout=' M x\n')]),
            self.assertRaises(SystemExit),
        ):
            dep.tree_checks()


class CollectorAndTelemetryCoverageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')

    def test_codex_activity_collect_client_auth_and_guards(self):
        from llm_usage import codex_activity_collect as cac

        client = cac.Client({'Authorization': 'Bearer tok'}, budget=30)
        with self.assertRaises(ValueError):
            client('https://evil.example/x')
        with self.assertRaises(ValueError):
            client('/tasks/list')
        # Valid chunked response
        resp = MagicMock()
        resp.__enter__.return_value = resp
        resp.read1.side_effect = [b'{"ok":', b' true}', b'']
        client.opener = MagicMock()
        client.opener.open.return_value = resp
        self.assertEqual(client('tasks/list', body={'a': 1}), {'ok': True})
        # Oversized response
        resp_big = MagicMock()
        resp_big.__enter__.return_value = resp_big
        resp_big.read1.return_value = b'x' * (cac.MAX_RESPONSE + 1)
        client.opener.open.return_value = resp_big
        with self.assertRaises(ValueError):
            client('tasks/list')
        # Budget exhausted
        expired = cac.Client({}, budget=0)
        with self.assertRaises(cac.BudgetExhausted):
            expired('tasks/list')

        # authentication() valid & error branches
        auth_file = self.root / 'auth.json'
        auth_file.write_text(json.dumps({'tokens': 'not-a-dict'}))
        with self.assertRaises(PermissionError):
            cac.authentication({'codex_auth': str(auth_file)})
        auth_file.write_text(json.dumps({'tokens': {'account_id': 'acct-1', 'access_token': ''}}))
        with self.assertRaises(PermissionError):
            cac.authentication({'codex_auth': str(auth_file)})
        auth_file.write_text(json.dumps({'tokens': {'account_id': 'acct-1', 'access_token': 'tok-123'}}))
        acct, hdrs, sig = cac.authentication({'codex_auth': str(auth_file)})
        self.assertEqual(hdrs['ChatGPT-Account-Id'], 'acct-1')
        self.assertGreater(sig, 0)

        # collect() disabled, ended, auth failure, and BudgetExhausted
        cac.collect(self.store, {'codex_binary': 'codex', 'codex_activity_enabled': False}, now=1000.0)
        cac.collect(self.store, {'codex_binary': 'codex', 'ended_subscriptions': {'codex': {'since': 1}}}, now=1000.0)
        cac.collect(self.store, {'codex_binary': 'codex', 'codex_auth': str(self.root / 'missing.json')}, now=1000.0)
        with self.store.connect() as c:
            self.assertEqual(self.store.state(c, 'codex_activity:account')['status'], 'unavailable')

        def boom_budget(path, body=None):
            raise cac.BudgetExhausted()

        cac.collect(
            self.store,
            {'codex_binary': 'codex', 'codex_auth': str(auth_file)},
            fetch=boom_budget,
            now=2000.0,
        )

    def test_antigravity_proc_discovery_and_post_errors(self):
        import urllib.error
        from llm_usage.providers import antigravity as agy_prov

        # _listening_ports when /proc/<pid>/fd is unreadable returns []
        self.assertEqual(agy_prov._listening_ports(999999999), [])
        # _listening_ports with mocked /proc
        tcp_content = (
            '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
            '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55555\n'
        )
        with (
            patch('os.listdir', return_value=['3']),
            patch('os.readlink', return_value='socket:[55555]'),
            patch('builtins.open', side_effect=[io.StringIO(tcp_content), OSError('no tcp6')]),
        ):
            self.assertEqual(agy_prov._listening_ports(1234), [('127.0.0.1', 0x1F90)])

        # agy_app_servers() parses --csrf_token and --csrf_token=
        with (
            patch('os.path.isdir', return_value=True),
            patch('os.listdir', return_value=['notpid', '101', '102']),
            patch('os.stat', return_value=SimpleNamespace(st_uid=os.getuid())),
            patch(
                'builtins.open',
                side_effect=[
                    io.BytesIO(b'/opt/antigravity/language_server\x00--csrf_token\x00tok1\x00'),
                    io.BytesIO(b'/opt/antigravity/language_server\x00--csrf_token=tok2\x00'),
                ],
            ),
        ):
            self.assertEqual(agy_prov.agy_app_servers(), [(101, 'tok1'), (102, 'tok2')])

        # _tls_ready failure on unreachable port
        with patch('socket.create_connection', side_effect=OSError('refused')):
            self.assertFalse(agy_prov._tls_ready('127.0.0.1', 1, MagicMock(), 0.1))

        # _agy_post handles HTTPError and OSError across endpoints
        agy_prov._agy_endpoints[999] = ('127.0.0.1', 1234)
        opener = MagicMock()
        opener.open.side_effect = [
            urllib.error.HTTPError('https://127.0.0.1:443', 500, 'err', {}, io.BytesIO(b'')),
            OSError('reset'),
        ]
        with (
            patch('llm_usage.limits._listening_ports', return_value=[('127.0.0.1', 443), ('127.0.0.1', 444)]),
            patch('llm_usage.limits._tls_ready', return_value=True),
            patch('urllib.request.build_opener', return_value=opener),
            self.assertRaises(ConnectionError),
        ):
            agy_prov._agy_post([(101, 'tok')], 'GetUserStatus')

    def test_telemetry_serve_and_ingest_edge_cases(self):
        from llm_usage import telemetry

        tok_file = self.root / 'otlp.tok'
        tok_file.write_text('a' * 40)
        tok_file.chmod(0o644)
        with self.assertRaises(ValueError):
            telemetry.serve(self.store, 0, tok_file)
        tok_file.chmod(0o600)
        tok_file.write_text('short')
        with self.assertRaises(ValueError):
            telemetry.serve(self.store, 0, tok_file)
        tok_file.write_text('a' * 40)
        mock_srv = MagicMock()
        mock_srv.__enter__.return_value = mock_srv
        with patch.object(telemetry, 'ThreadingHTTPServer', return_value=mock_srv):
            telemetry.serve(self.store, 0, tok_file)
            mock_srv.serve_forever.assert_called_once()

        # ingest() ignored event, non-completed codex sse_event, invalid reasoning > output
        payload = {
            'resourceLogs': [
                {
                    'resource': {'attributes': []},
                    'scopeLogs': [
                        {
                            'logRecords': [
                                {'attributes': [{'key': 'event.name', 'value': {'stringValue': 'other.event'}}]},
                                {
                                    'attributes': [
                                        {'key': 'event.name', 'value': {'stringValue': 'codex.sse_event'}},
                                        {'key': 'kind', 'value': {'stringValue': 'response.in_progress'}},
                                    ]
                                },
                                {
                                    'timeUnixNano': str(int(1700000000 * 1e9)),
                                    'attributes': [
                                        {'key': 'event.name', 'value': {'stringValue': 'claude_code.api_request'}},
                                        {'key': 'model', 'value': {'stringValue': 'claude-sonnet-4-6'}},
                                        {'key': 'request_id', 'value': {'stringValue': 'req-bad'}},
                                        {'key': 'input_tokens', 'value': {'intValue': '10'}},
                                        {'key': 'output_tokens', 'value': {'intValue': '5'}},
                                        {'key': 'reasoning_output_tokens', 'value': {'intValue': '99'}},
                                    ],
                                },
                            ]
                        }
                    ],
                }
            ]
        }
        res = telemetry.ingest(self.store, payload, now=1700000000.0)
        self.assertEqual(res['ignored'], 2)
        self.assertEqual(res['invalid'], 1)

    def test_config_util_sqlite_ro_and_install_edge_branches(self):
        import errno
        import sys
        import urllib.error
        from llm_usage import config as cfg_mod, sqlite_ro, util

        # config.py branches: local_problem, account_names, ended_routes, missing database
        self.assertIsNone(cfg_mod.local_problem({}))
        self.assertEqual(cfg_mod.account_names(None), {})
        self.assertEqual(cfg_mod.ended_routes({'ended_subscriptions': 'invalid'}), set())
        bad_local = self.root / 'local.json'
        bad_local.write_text('[]')
        self.assertEqual(cfg_mod.local_problem({'database': str(self.root / 'usage.db')}), 'NotAnObject')
        bad_local.write_text('{broken')
        self.assertEqual(cfg_mod.local_problem({'database': str(self.root / 'usage.db')}), 'JSONDecodeError')

        # util.py branches: IPv6, IPv4-mapped IPv6, private hostnames, ports, error_kind
        self.assertTrue(util.is_public_ip('::ffff:93.184.216.34'))
        self.assertFalse(util.is_public_ip('::ffff:127.0.0.1'))
        self.assertEqual(
            util.validate_https_url('https://[2606:2800:220:1:248:1893:25c8:1946]:443/hook', reject_private=True).port,
            443,
        )
        for bad_url in (
            '',
            'http://example.com/a',
            'https://user@example.com/',
            'https://example.com:99999/',
            'https://localhost/a',
            'https://svc.internal/a',
            'https://10.0.0.1/a',
            'https://[::1]/a',
            'https://bad\\path',
        ):
            with self.assertRaises(ValueError, msg=bad_url):
                util.validate_https_url(bad_url, reject_private=True)
        with self.assertRaises(ValueError):
            util.check_public_host('127.0.0.1')
        self.assertEqual(util.check_public_host('93.184.216.34'), ['93.184.216.34'])
        self.assertEqual(
            util.error_kind(urllib.error.URLError(OSError(errno.EACCES, 'denied'))),
            'URLError(PermissionError(EACCES))',
        )

        # sqlite_ro._closed_wal edge branches
        self.assertFalse(sqlite_ro._closed_wal(self.root / 'missing.db'))
        short = self.root / 'short.db'
        short.write_bytes(b'short')
        self.assertFalse(sqlite_ro._closed_wal(short))

        # packaging/install.py unit rendering & healthy() timeout path
        packaging_dir = str(Path(__file__).resolve().parents[1] / 'packaging')
        if packaging_dir not in sys.path:
            sys.path.insert(0, packaging_dir)
        import install as install_mod

        web, collector = install_mod._render_units('svc', 1000, '/home/svc', '/etc/cfg.json', '/var/lib/data')
        self.assertIn('MemoryHigh=192M', web)
        self.assertIn('WatchdogSec=1800', collector)
        with patch('urllib.request.build_opener') as mock_opener:
            mock_opener.return_value.open.side_effect = OSError('refused')
            self.assertFalse(install_mod.healthy(seconds=0.05))


if __name__ == '__main__':
    unittest.main()
