"""Deployment reads the service's DB and never signals a process group."""

from contextlib import ExitStack, closing, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import pwd
import shlex
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from test_deploy_preflight import deploy


class DeploySafetyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.config = self.root / 'config.json'
        self.database = self.root / 'custom.db'
        self.config.write_text(json.dumps({'database': str(self.database)}))
        self.user = pwd.getpwuid(os.getuid()).pw_name

    def unit(self, name, prop):
        return {
            'Environment': 'LLM_USAGE_CONFIG=' + shlex.quote(str(self.config)),
            'EnvironmentFiles': '',
            'User': self.user,
            'MainPID': '0',
        }.get(prop, '')

    def test_service_database_and_heartbeat_use_custom_configuration(self):
        import sqlite3, time

        with closing(sqlite3.connect(self.database)) as c, c:
            c.execute('CREATE TABLE state(key TEXT PRIMARY KEY,data TEXT)')
            c.execute('INSERT INTO state VALUES (?,?)', ('collector', json.dumps({'checked': time.time()})))
        with patch.object(deploy, 'unit', side_effect=self.unit), patch.dict(os.environ, {}, clear=True):
            database = deploy.deployment_database()
        self.assertEqual(database, self.database)
        self.assertGreater(deploy.heartbeat(database), 0)
        self.assertFalse((self.root / 'usage.db').exists())

    def test_service_mismatch_invalid_config_and_shell_override_rejected(self):
        other = self.root / 'other.json'
        other.write_text(json.dumps({'database': str(self.root / 'other.db')}))
        for case in ('units', 'override', 'relative', 'invalid', 'envfile', 'unset', 'no-user', 'relative-config'):
            with self.subTest(case=case):
                self.config.write_text(
                    json.dumps({'database': 'relative.db' if case == 'relative' else str(self.database)})
                )
                if case == 'invalid':
                    self.config.write_text('{bad')

                def unit(name, prop):
                    if case == 'units' and name.endswith('collector.service') and prop == 'Environment':
                        return 'LLM_USAGE_CONFIG=' + str(other)
                    if case == 'envfile' and prop == 'EnvironmentFiles':
                        return '/some/file (ignore_errors=no)'
                    if case == 'unset' and prop == 'UnsetEnvironment':
                        return 'LLM_USAGE_CONFIG'
                    if case == 'no-user' and prop == 'User':
                        return ''
                    if case == 'relative-config' and prop == 'Environment':
                        return 'LLM_USAGE_CONFIG=relative.json'
                    return self.unit(name, prop)

                with (
                    patch.object(deploy, 'unit', side_effect=unit),
                    patch.dict(os.environ, {'LLM_USAGE_CONFIG': str(other)} if case == 'override' else {}, clear=True),
                ):
                    with self.assertRaises(ValueError):
                        deploy.deployment_database()

    def test_preflight_failure_prevents_service_and_release_mutation(self):
        with (
            patch.object(sys, 'argv', ['deploy.py']),
            patch.object(deploy, 'deployment_database', side_effect=ValueError('fixture')),
            patch.object(deploy, 'switch') as switch,
            patch.object(deploy, 'restart') as restart,
        ):
            with self.assertRaises(SystemExit):
                deploy.main()
            switch.assert_not_called()
            restart.assert_not_called()

    def test_default_config_uses_service_home_and_missing_database_is_not_created(self):
        directory = self.root / '.config/llm-usage'
        directory.mkdir(parents=True)
        (directory / 'config.json').write_text(json.dumps({'database': str(self.database)}))

        def unit(name, prop):
            return 'HOME=' + str(self.root) if prop == 'Environment' else self.unit(name, prop)

        with patch.object(deploy, 'unit', side_effect=unit), patch.dict(os.environ, {}, clear=True):
            self.assertEqual(deploy.deployment_database(), self.database)
        self.assertEqual(deploy.heartbeat(self.database), 0)
        self.assertFalse(self.database.exists())

    def test_nonpositive_or_invalid_pid_never_sends_a_signal(self):
        for pid in ('0', '-1', '', 'broken'):
            with self.subTest(pid=pid), ExitStack() as stack:
                stack.enter_context(patch.object(sys, 'argv', ['deploy.py']))
                stack.enter_context(patch.object(deploy, 'checks'))
                stack.enter_context(
                    patch.object(deploy, 'deployment_database', return_value=self.database, create=True)
                )
                stack.enter_context(patch.object(deploy, 'run', return_value=SimpleNamespace(stdout='head')))
                stack.enter_context(patch.object(deploy, 'release_mode', return_value=False))
                stack.enter_context(patch.object(deploy, 'started', return_value=1))
                stack.enter_context(patch.object(deploy, 'restart', return_value='denied'))
                stack.enter_context(patch.object(deploy, 'unit', return_value=pid))
                stack.enter_context(patch.object(deploy, 'wait', return_value=True))
                signal = stack.enter_context(patch.object(deploy.os, 'kill'))
                with self.assertRaises(SystemExit):
                    deploy.main()
                signal.assert_not_called()

    def test_healthy_seed_requires_both_live_units_a_fresh_heartbeat_and_the_expected_directory(self):
        pid = str(os.getpid())
        with (
            patch.object(deploy, 'unit', return_value=pid) as unit,
            patch.object(deploy, 'healthy', return_value=True) as healthy,
            patch.object(deploy, 'heartbeat', return_value=999) as beat,
            patch.object(deploy.time, 'time', return_value=1000),
        ):
            self.assertTrue(deploy.running_release(Path.cwd(), self.database))
            self.assertEqual(
                [c.args[0] for c in unit.call_args_list], ['llm-usage.service', 'llm-usage-collector.service']
            )
            for timestamp in (819, 1001):
                beat.return_value = timestamp
                self.assertFalse(deploy.running_release(Path.cwd(), self.database))
            beat.return_value = 999
            healthy.return_value = False
            self.assertFalse(deploy.running_release(Path.cwd(), self.database))
            healthy.return_value = True
            self.assertFalse(deploy.running_release(self.root, self.database))
            unit.side_effect = [pid, '2147483647']
            self.assertFalse(deploy.running_release(Path.cwd(), self.database))

    def test_restart_refusal_restores_link_without_pruning_or_retrying(self):
        current, candidate = self.root / 'old', self.root / 'new'
        current.mkdir()
        candidate.mkdir()
        deploy.switch(current, self.root)
        self.assertIsNone(deploy.previous_release(self.root))
        switch, record = deploy.switch, deploy.record_health
        with (
            patch.object(deploy, 'switch', side_effect=lambda t: switch(t, self.root)),
            patch.object(deploy, 'record_health', side_effect=lambda t, s: record(t, s, self.root)),
            patch.object(deploy, 'started', return_value=1),
            patch.object(deploy, 'running_release', return_value=True),
            patch.object(deploy, 'restart', return_value='denied') as restart,
            patch.object(deploy, 'prune') as prune,
            self.assertRaisesRegex(SystemExit, '재시작 권한'),
        ):
            deploy.deploy_release(candidate, current, 'release', self.database)
        self.assertEqual(deploy.current_release(self.root), current)
        self.assertEqual(
            [line.split()[1:] for line in (self.root / 'history').read_text().splitlines()],
            [['old', 'healthy'], ['new', 'pending']],
        )
        restart.assert_called_once()
        prune.assert_not_called()

    def test_fallback_rejects_rollback_when_there_is_no_verified_release(self):
        for mode in (True, False):
            with (
                self.subTest(mode=mode),
                patch.object(sys, 'argv', ['deploy.py', '--rollback']),
                patch.object(deploy, 'deployment_database', return_value=self.database),
                patch.object(deploy, 'unit', return_value=str(deploy.RELEASE_ROOT / 'current') if mode else 'checkout'),
                patch.object(deploy, 'previous_release', return_value=None),
                patch.object(deploy, 'deploy_release') as activate,
                self.assertRaisesRegex(SystemExit, '이전 릴리스'),
            ):
                deploy.main()
            activate.assert_not_called()

    def test_checkout_smoke_only_runs_after_health_confirmation(self):
        for reason, healthy in (('no heartbeat', False), ('denied', False), ('denied', True), (None, True)):
            with self.subTest(reason=reason, healthy=healthy), ExitStack() as stack:
                stack.enter_context(redirect_stdout(StringIO()))
                origin = 'https://fixture.example'
                stack.enter_context(patch.object(sys, 'argv', ['deploy.py', '--smoke', '--smoke-origin', origin]))
                stack.enter_context(patch.object(deploy, 'deployment_database', return_value=self.database))
                stack.enter_context(patch.object(deploy, 'checks'))
                stack.enter_context(patch.object(deploy, 'started', return_value=1))
                stack.enter_context(patch.object(deploy, 'unit', return_value='123'))
                stack.enter_context(patch.object(deploy, 'restart', return_value=reason))
                stack.enter_context(patch.object(deploy, 'wait', return_value=healthy))
                signal = stack.enter_context(patch.object(deploy.os, 'kill'))
                run = stack.enter_context(patch.object(deploy, 'run', return_value=SimpleNamespace(stdout='head')))
                if healthy:
                    deploy.main()
                    self.assertEqual(run.call_args.args[1:], ('tests/browser_smoke.py', '--origin', origin))
                else:
                    with self.assertRaises(SystemExit):
                        deploy.main()
                    run.assert_called_once()
                self.assertEqual(signal.call_count, int(reason == 'denied'))

    def test_code_checks_use_requested_interpreter_and_lockfile_setup_only_if_needed(self):
        frontend = self.root / 'frontend'
        frontend.mkdir()
        with (
            patch.object(deploy, 'PROJECT', self.root),
            patch.object(deploy, 'run') as run,
            patch.object(deploy.subprocess, 'run') as npm,
        ):
            deploy.code_checks('fixture-python')
            npm.assert_not_called()
            (frontend / 'package.json').write_text('{}')
            deploy.code_checks('fixture-python')
            self.assertEqual([c.args[0][1] for c in npm.call_args_list], ['ci', 'run', 'test'])
            (frontend / 'node_modules').mkdir()
            npm.reset_mock()
            deploy.code_checks('fixture-python')
            self.assertEqual([c.args[0][1] for c in npm.call_args_list], ['run', 'test'])
            self.assertEqual(run.call_args.args[:3], ('fixture-python', '-m', 'unittest'))
