"""Schema 6 keeps request aliases as 32-byte digests; the daily backup is a compact copy."""

from contextlib import closing
from datetime import datetime
import gzip
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

from llm_usage.backup import backup_now
from llm_usage.db.migrations import SCHEMA_VERSION, current_version
from llm_usage.reconciliation import _unhex, aliases, find_alias
from llm_usage.store import KST, Store, identity

OLD_TABLE = 'CREATE TABLE usage_aliases (route TEXT, alias TEXT, event_id TEXT, PRIMARY KEY(route,alias))'


def as_before_schema_6(path, rows):
    """Put the alias table back to what releases before schema 6 created and wrote."""
    with closing(sqlite3.connect(path)) as c, c:
        c.execute('DROP TABLE usage_aliases')
        c.execute(OLD_TABLE)
        c.executemany('INSERT INTO usage_aliases VALUES (?,?,?)', rows)
        c.execute('PRAGMA user_version = 5')


def stored(path):
    with closing(sqlite3.connect(path)) as c:
        return c.execute(
            'SELECT route,typeof(alias),length(alias),typeof(event_id),length(event_id) FROM usage_aliases'
        ).fetchall()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.path = self.root / 'usage.db'


class AliasMigrationTests(Base):
    def test_a_new_database_starts_with_the_compact_table(self):
        store = Store(self.path)
        with store.connect() as c:
            self.assertEqual(current_version(c), SCHEMA_VERSION)
            self.assertGreaterEqual(SCHEMA_VERSION, 6)
            columns = {row[1]: row[2] for row in c.execute('PRAGMA table_info(usage_aliases)')}
            definition = c.execute("SELECT sql FROM sqlite_master WHERE name='usage_aliases'").fetchone()[0]
        self.assertEqual(columns, dict(route='TEXT', alias='BLOB', event_id='BLOB'))
        self.assertIn('WITHOUT ROWID', definition)

    def test_text_rows_of_an_older_release_become_digests_and_stay_found(self):
        Store(self.path)
        good = [
            ('claude-code', identity('request-1'), identity('claude-code', 'm1')),
            ('claude-code', identity('m1'), identity('claude-code', 'm1')),
            ('codex', identity('request-1'), identity('codex-response', 'codex', 'r1')),  # same alias, other route
        ]
        unusable = [
            ('claude-code', None, identity('x')),
            ('claude-code', 'short', identity('x')),
            ('claude-code', 'z' * 64, identity('x')),
            ('claude-code', identity('no-event'), None),
            ('claude-code', identity('odd-event'), 'not-a-digest'),
            (None, identity('no-route'), identity('x')),
        ]
        as_before_schema_6(self.path, good + unusable)
        store = Store(self.path)
        self.assertEqual(sorted(stored(self.path)), sorted((route, 'blob', 32, 'blob', 32) for route, _, _ in good))
        with store.connect() as c:
            self.assertEqual(current_version(c), SCHEMA_VERSION)
            for route, alias, event in good:
                self.assertEqual(find_alias(c, route, alias), event)
            self.assertIsNone(find_alias(c, 'codex', identity('m1')))
            tables = {row[0] for row in c.execute("SELECT name FROM sqlite_master WHERE name LIKE 'usage_aliases%'")}
        self.assertEqual(tables, {'usage_aliases'})
        before = Path(self.path).read_bytes()
        Store(self.path)  # nothing left to do
        self.assertEqual(sorted(stored(self.path)), sorted((route, 'blob', 32, 'blob', 32) for route, _, _ in good))
        self.assertEqual(Path(self.path).read_bytes(), before)

    def test_a_table_left_by_an_interrupted_attempt_does_not_stop_the_next_one(self):
        Store(self.path)
        row = ('codex', identity('r'), identity('e'))
        as_before_schema_6(self.path, [row])
        with closing(sqlite3.connect(self.path)) as c, c:
            c.execute('CREATE TABLE usage_aliases_compact (stale)')
        with Store(self.path).connect() as c:
            self.assertEqual(find_alias(c, *row[:2]), row[2])

    def test_two_processes_starting_together_convert_once(self):
        Store(self.path)
        rows = [('claude-code', identity('alias', n), identity('event', n)) for n in range(40_000)]
        as_before_schema_6(self.path, rows)
        ready = threading.Barrier(2)
        failures = []

        def start():
            try:
                ready.wait(timeout=10)
                Store(self.path)
            except Exception as exc:
                failures.append(exc)

        threads = [threading.Thread(target=start) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=60)
        self.assertEqual(failures, [])
        self.assertEqual(set(stored(self.path)), {('claude-code', 'blob', 32, 'blob', 32)})
        with Store(self.path).connect() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM usage_aliases').fetchone()[0], len(rows))
            self.assertEqual(find_alias(c, *rows[-1][:2]), rows[-1][2])
            self.assertEqual(current_version(c), SCHEMA_VERSION)

    def test_a_failed_conversion_keeps_the_old_table(self):
        Store(self.path)
        row = ('codex', identity('r'), identity('e'))
        as_before_schema_6(self.path, [row])
        with patch('llm_usage.reconciliation.ALIAS_TABLE', '(route TEXT, alias BLOB, event_id BLOB, broken'):
            with self.assertRaises(sqlite3.OperationalError):
                Store(self.path)
        with closing(sqlite3.connect(self.path)) as c:
            self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0], 5)
            self.assertEqual(c.execute('SELECT route,alias,event_id FROM usage_aliases').fetchall(), [row])
            names = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE name LIKE 'usage_aliases%'")}
        self.assertEqual(names, {'usage_aliases'})
        with Store(self.path).connect() as c:  # the next start converts
            self.assertEqual(find_alias(c, *row[:2]), row[2])


class OlderSqliteTests(Base):
    def test_the_stand_in_for_unhex_accepts_what_sqlite_accepts(self):
        # SQLite before 3.41 has no unhex(); the conversion registers this in its place.
        self.assertEqual(_unhex('00ffAB'), b'\x00\xff\xab')
        self.assertEqual(_unhex(identity('x')), bytes.fromhex(identity('x')))
        for unusable in ('z' * 64, 'abc', 'ab cd', None, 7, b'ab'):
            self.assertIsNone(_unhex(unusable), unusable)

    def test_the_conversion_gives_the_same_rows_with_the_stand_in(self):
        Store(self.path)
        rows = [('codex', identity('r', n), identity('e', n)) for n in range(20)]
        as_before_schema_6(self.path, rows + [('codex', 'z' * 64, identity('x'))])
        real = sqlite3.connect

        def without_unhex(*args, **kwargs):
            # Refuses the first use of unhex() on a connection: the probe, as an older SQLite would.
            connection = real(*args, **kwargs)
            refused = []

            def authorize(action, _, name, *rest):
                if action == sqlite3.SQLITE_FUNCTION and name == 'unhex' and not refused:
                    refused.append(1)
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            connection.set_authorizer(authorize)
            return connection

        calls = []
        stand_in = _unhex
        with patch('llm_usage.reconciliation._unhex', side_effect=lambda value: calls.append(1) or stand_in(value)):
            with patch('llm_usage.store.sqlite3.connect', side_effect=without_unhex):
                store = Store(self.path)
        self.assertGreaterEqual(len(calls), 2 * len(rows))
        with store.connect() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM usage_aliases').fetchone()[0], len(rows))
            for route, alias, event in rows:
                self.assertEqual(find_alias(c, route, alias), event)


class AliasAccessTests(Base):
    def test_written_aliases_are_digests_and_found_by_their_route(self):
        store = Store(self.path)
        event = identity('claude-code', 'm1')
        with store.connect() as c:
            aliases(c, 'claude-code', event, 'request-1', None, '', 'x' * 201, 7, 'm1')
            aliases(c, 'claude-code', identity('other'), 'request-1')  # the first event keeps the alias
            self.assertEqual(find_alias(c, 'claude-code', identity('request-1')), event)
            self.assertEqual(find_alias(c, 'claude-code', identity('m1')), event)
            self.assertIsNone(find_alias(c, 'codex', identity('request-1')))
            self.assertIsNone(find_alias(c, 'claude-code', identity('unknown')))
        self.assertEqual(stored(self.path), [('claude-code', 'blob', 32, 'blob', 32)] * 2)

    def test_text_rows_written_by_a_rolled_back_release_are_still_found(self):
        store = Store(self.path)
        event = identity('claude-code', 'm1')
        with store.connect() as c:
            # What 0.16.4 executes against the compact table after a rollback.
            c.execute(
                'INSERT OR IGNORE INTO usage_aliases VALUES (?,?,?)', ('claude-code', identity('request-1'), event)
            )
            self.assertEqual(find_alias(c, 'claude-code', identity('request-1')), event)
        self.assertEqual(stored(self.path), [('claude-code', 'text', 64, 'text', 64)])


class CompactBackupTests(Base):
    def restore(self, result):
        plain = self.root / 'restored.db'
        plain.write_bytes(gzip.decompress((self.root / 'backups' / result['file']).read_bytes()))
        return plain

    def test_the_backup_leaves_free_pages_out_and_restores_every_row(self):
        store = Store(self.path)
        with store.connect() as c:
            for n in range(50):
                store.event(c, f'k{n}', 1_800_000_000 + n, 'OpenAI', 'codex', 'model', dict(uncached_input=n, output=1))
            aliases(c, 'codex', identity('e'), 'r')
            c.execute('CREATE TABLE dropped (x)')
            c.executemany('INSERT INTO dropped VALUES (?)', [(bytes(900),) for _ in range(3000)])
        with store.connect() as c:
            c.execute('DROP TABLE dropped')
        with closing(sqlite3.connect(self.path)) as c:
            free = c.execute('PRAGMA freelist_count').fetchone()[0] * c.execute('PRAGMA page_size').fetchone()[0]
            c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        self.assertGreater(free, 2_000_000)
        result = backup_now(str(self.path))
        self.assertTrue(result['ok'], result)
        plain = self.restore(result)
        self.assertLess(plain.stat().st_size, self.path.stat().st_size - free // 2)
        with closing(sqlite3.connect(plain)) as c:
            self.assertEqual(c.execute('PRAGMA quick_check').fetchone()[0], 'ok')
            self.assertEqual(c.execute('PRAGMA freelist_count').fetchone()[0], 0)
            self.assertEqual(c.execute('SELECT COUNT(*),SUM(uncached_input) FROM events').fetchone()[:], (50, 1225))
        restored = Store(plain)  # the app starts on the restored file
        with restored.connect() as c:
            self.assertEqual(find_alias(c, 'codex', identity('r')), identity('e'))
            self.assertTrue(restored.rollup_matches())

    def test_a_copy_left_by_an_interrupted_backup_is_replaced(self):
        store = Store(self.path)
        with store.connect() as c:
            store.event(c, 'k', 1_800_000_000, 'OpenAI', 'codex', 'model', dict(uncached_input=1))
        backups = self.root / 'backups'
        backups.mkdir(mode=0o700)
        stale = backups / f'usage-{datetime.now(KST):%Y%m%d}.db.tmp'
        stale.write_bytes(b'interrupted')
        result = backup_now(str(self.path))
        self.assertTrue(result['ok'], result)
        self.assertFalse(stale.exists())
        with closing(sqlite3.connect(self.restore(result))) as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM events').fetchone()[0], 1)

    def test_rows_written_during_the_copy_do_not_break_it(self):
        store = Store(self.path)
        with store.connect() as c:
            store.event(c, 'k', 1_800_000_000, 'OpenAI', 'codex', 'model', dict(uncached_input=1))
        writer = sqlite3.connect(self.path)
        self.addCleanup(writer.close)
        writer.execute('BEGIN IMMEDIATE')  # a collector write in progress
        writer.execute("INSERT INTO state VALUES ('pending', '1')")
        result = backup_now(str(self.path))
        writer.rollback()
        self.assertTrue(result['ok'], result)
        with closing(sqlite3.connect(self.restore(result))) as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM events').fetchone()[0], 1)
            self.assertIsNone(c.execute("SELECT 1 FROM state WHERE key='pending'").fetchone())


if __name__ == '__main__':
    unittest.main()
