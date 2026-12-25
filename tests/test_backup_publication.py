"""Backups of one day are a single publication, including absent settings."""

from contextlib import closing
from datetime import datetime
import gzip
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from llm_usage import backup
from llm_usage.diagnostics import system_diagnostics
from llm_usage.store import KST, Store


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.db = self.root / 'usage.db'
        self.store = Store(self.db)
        self.stamp = datetime.now(KST).strftime('%Y%m%d')
        self.directory = self.root / 'backups'
        self.database = self.directory / f'usage-{self.stamp}.db.zst'
        self.settings = self.directory / f'local.json-{self.stamp}'
        self.prices = self.directory / f'pricing.json-{self.stamp}'
        self.files = (self.database, self.settings, self.prices)
        self.prepare(1)
        self.save()
        self.assert_snapshot(1)

    def prepare(self, version):
        with self.store.connect() as c:
            self.store.save_state(c, 'version', version)
        for file in ('local.json', 'pricing.json'):
            (self.root / file).write_text(json.dumps(dict(version=version)))

    def save(self):
        result = backup.backup_now(self.db)
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['file'], self.database.name)
        self.assertEqual(result['size'], self.database.stat().st_size)

    def assert_snapshot(self, version, *, pricing=True, local=True):
        plain = self.root / 'restore.db'
        backup.decompress_backup(self.database, plain)
        with closing(sqlite3.connect(plain)) as con:
            self.assertEqual(con.execute('PRAGMA quick_check').fetchone()[0], 'ok')
            self.assertEqual(self.store.state(con, 'version'), version)
        for path, present in ((self.settings, local), (self.prices, pricing)):
            self.assertEqual(path.exists(), present)
            if present:
                self.assertEqual(json.loads(path.read_text()), dict(version=version))

    def test_failure_before_each_publication_step_preserves_previous_set(self):
        self.prepare(2)
        replace = os.replace
        for name in [p.name for p in self.files] + ['.daily-' + self.stamp]:
            with self.subTest(name=name):

                def interrupt(src, dest, *, fail=name):
                    if Path(dest).name == fail:
                        raise OSError(28, 'disk full')
                    replace(src, dest)

                with patch('llm_usage.backup.os.replace', side_effect=interrupt):
                    result = backup.backup_now(self.db)
                self.assertFalse(result['ok'])
                self.assert_snapshot(1)
        self.save()
        self.assert_snapshot(2)
        self.assertEqual(len(system_diagnostics(self.store)['backups']['files']), 1)

    def test_no_previous_sidecar_leaks_into_a_new_generation(self):
        self.prepare(2)
        (self.root / 'pricing.json').unlink()
        self.save()
        self.assert_snapshot(2, pricing=False)
        self.prepare(3)
        (self.root / 'local.json').unlink()
        self.save()
        self.assert_snapshot(3, local=False)

    def test_legacy_files_survive_failure_during_conversion(self):
        for file in self.files:
            data = file.read_bytes()
            file.unlink()
            file.write_bytes(data)
        self.prepare(2)
        replace = os.replace

        def interrupt(src, dest):
            if Path(dest) == self.settings:
                raise OSError('interrupted')
            replace(src, dest)

        with patch('llm_usage.backup.os.replace', side_effect=interrupt):
            self.assertFalse(backup.backup_now(self.db)['ok'])
        self.assert_snapshot(1)
        self.save()
        self.assert_snapshot(2)

    def test_crash_before_switch_is_recoverable_and_cleanup_obeys_retention(self):
        self.prepare(2)
        crash = """
import os, sys
from pathlib import Path
from llm_usage import backup
replace = os.replace
def interrupt(src, dest):
    if Path(dest).name.startswith('.daily-'):
        os._exit(19)
    replace(src,dest)
backup.os.replace=interrupt
backup.backup_now(sys.argv[1])
"""
        result = subprocess.run([sys.executable, '-c', crash, str(self.db)], timeout=30)
        self.assertEqual(result.returncode, 19)
        self.assert_snapshot(1)
        self.save()
        self.assert_snapshot(2)
        self.assertEqual(len(list(self.directory.glob('.snapshot-*'))), 1)
        with patch('llm_usage.backup.time.time', return_value=time.time() + 40 * 86400):
            backup._prune(self.directory)
        self.assertEqual({f.name for f in self.directory.iterdir()}, {'.backup.lock'})

    def test_unfinished_import_cannot_mix_settings_and_prices(self):
        self.prepare(2)
        (self.root / '.restore-pending').mkdir()
        self.assertFalse(backup.backup_now(self.db)['ok'])
        self.assert_snapshot(1)

    def test_prune_failure_is_reported_after_a_successful_switch(self):
        self.prepare(2)
        with patch.object(backup, '_prune', side_effect=OSError(28, 'disk full')):
            result = backup.backup_now(self.db)
        self.assertTrue(result['ok'])
        self.assertEqual(result['cleanup_error'], 'OSError: disk full')
        self.assert_snapshot(2)
        with self.store.connect() as c:
            self.store.save_state(c, 'backup', result)
        row = next(s for s in self.store.usage(period='all')['sources'] if s['name'] == '일일 백업')
        self.assertEqual(row['status'], 'partial')
        self.assertIn('정리 확인', row['detail'])

    def test_same_day_legacy_gz_is_replaced_cleanly_by_zst(self):
        legacy = self.directory / f'usage-{self.stamp}.db.gz'
        legacy.write_bytes(gzip.compress(b'legacy'))
        self.prepare(2)
        self.save()
        self.assert_snapshot(2)
        self.assertFalse(legacy.exists() or legacy.is_symlink())
        listed = [f['name'] for f in system_diagnostics(self.store)['backups']['files']]
        self.assertEqual(listed, [self.database.name])
