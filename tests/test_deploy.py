"""Release directories used by packaging/deploy.py (no services are touched)."""

import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'packaging'))
import deploy  # noqa: E402


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'llm-usage'
        self.head = deploy.run('git', 'rev-parse', 'HEAD', capture=True).stdout.strip()

    def test_release_is_an_export_of_the_commit_built_once(self):
        target = deploy.build_release(self.head, self.root)
        self.assertTrue((target / 'llm_usage/webapp.py').is_file())
        self.assertFalse((target / '.git').exists())
        self.assertFalse((target / '.venv').exists())
        self.assertEqual((target / 'RELEASE').read_text().split()[0], self.head)
        stamp = (target / 'RELEASE').stat().st_mtime_ns
        self.assertEqual(deploy.build_release(self.head, self.root), target)
        self.assertEqual((target / 'RELEASE').stat().st_mtime_ns, stamp)
        self.assertEqual([p.name for p in (self.root / 'releases').iterdir()], [self.head])

    def test_checkout_replaces_index_only_after_successful_frontend_build(self):
        frontend = self.root / 'frontend'
        dist = self.root / 'llm_usage/web/dist'
        frontend.mkdir(parents=True)
        (frontend / 'package.json').write_text('{}')
        dist.mkdir(parents=True)
        index = dist / 'index.html'
        index.write_text('old')

        def npm(command, cwd, check):
            self.assertEqual(cwd, frontend)
            if command[1] == 'ci':
                return
            self.assertEqual(command[:5], ['npm', 'run', 'build', '--', '--outDir'])
            stage = Path(command[-1])
            (stage / 'index.html').write_text('new')
            (stage / 'assets').mkdir()
            if build_ok:
                (stage / 'assets/test.js').write_text('bundle')

        with (
            patch.object(deploy, 'PROJECT', self.root),
            patch.object(deploy, 'tree_checks'),
            patch.object(deploy, 'code_checks'),
            patch.object(deploy.subprocess, 'run', side_effect=npm),
        ):
            build_ok = False
            with self.assertRaises(RuntimeError):
                deploy.checks()
            self.assertEqual(index.read_text(), 'old')
            build_ok = True
            deploy.checks()
            self.assertEqual(index.read_text(), 'new')
            self.assertEqual((dist / 'assets/test.js').read_text(), 'bundle')

    def fake(self, name, age):
        folder = self.root / 'releases' / name
        (folder / 'llm_usage').mkdir(parents=True)
        os.utime(folder, (time.time() - age, time.time() - age))
        return folder

    def test_switch_previous_and_prune_keep_the_two_live_releases(self):
        releases = [self.fake(f'r{i}', 1000 - i) for i in range(8)]  # r7 newest
        deploy.switch(releases[1], self.root)
        deploy.record_health(releases[1], 'healthy', self.root)
        deploy.switch(releases[2], self.root)
        deploy.record_health(releases[2], 'healthy', self.root)
        self.assertEqual(deploy.current_release(self.root), releases[2])
        self.assertEqual(deploy.previous_release(self.root), releases[1])
        self.assertFalse((self.root / 'current.new').exists())
        deploy.prune(self.root, keep=3)
        left = {p.name for p in (self.root / 'releases').iterdir()}
        # The three newest plus the current (r2) and previous (r1) ones survive.
        self.assertEqual(left, {'r7', 'r6', 'r5', 'r2', 'r1'})
        # Rolling back makes the release we left the new "previous".
        deploy.switch(releases[1], self.root)
        deploy.record_health(releases[1], 'healthy', self.root)
        self.assertEqual(deploy.previous_release(self.root), releases[2])

    def test_failed_activation_and_preparation_do_not_become_rollback_candidates(self):
        a, b, c = [self.fake(name, 0) for name in ('A', 'B', 'C')]
        select = deploy.switch
        record = deploy.record_health
        with (
            patch.object(deploy, 'switch', side_effect=lambda target: select(target, self.root)),
            patch.object(deploy, 'record_health', side_effect=lambda target, status: record(target, status, self.root)),
            patch.object(deploy, 'started', return_value=1),
            patch.object(deploy, 'running_release', return_value=False),
            patch.object(deploy, 'prune'),
            patch.object(deploy, 'restart', side_effect=[None, None, 'unhealthy', None]),
        ):
            deploy.deploy_release(a, None, 'A', 'fixture')
            deploy.deploy_release(b, a, 'B', 'fixture')
            with self.assertRaises(SystemExit):
                deploy.deploy_release(c, b, 'C', 'fixture')
        # Old versions recorded all link changes, including failed or prepared targets.
        with (self.root / 'history').open('a') as history:
            history.write('1 C\n')
        self.assertEqual(deploy.current_release(self.root), b)
        self.assertEqual(deploy.previous_release(self.root), a)

    def test_previous_skips_releases_that_no_longer_exist(self):
        a, b = self.fake('a', 30), self.fake('b', 20)
        deploy.switch(a, self.root)
        deploy.record_health(a, 'healthy', self.root)
        deploy.switch(b, self.root)
        deploy.record_health(b, 'healthy', self.root)
        import shutil

        shutil.rmtree(a)
        self.assertIsNone(deploy.previous_release(self.root))


if __name__ == '__main__':
    unittest.main()
