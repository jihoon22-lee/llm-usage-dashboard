"""Tests for PR 2: backend subpackage layout, PRAGMA user_version migrations, and API type contracts."""

import sqlite3
import tempfile
import unittest
from pathlib import Path

from llm_usage import api_types
from llm_usage.db.migrations import SCHEMA_VERSION, current_version, migrate
from llm_usage.providers import antigravity, claude, codex, devin, http, opencode
from llm_usage.store import Store


class MigrationTests(unittest.TestCase):
    def test_fresh_store_sets_schema_user_version(self):
        with tempfile.TemporaryDirectory() as folder:
            store = Store(Path(folder) / 'usage.db')
            with store.connect() as c:
                self.assertEqual(current_version(c), SCHEMA_VERSION)
                # Running migrate again is a fast no-op.
                self.assertEqual(migrate(c), SCHEMA_VERSION)

    def test_legacy_v0_database_upgrades_without_losing_rows(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Path(folder) / 'legacy.db'
            conn = sqlite3.connect(db)
            conn.executescript(
                '''
                CREATE TABLE events (
                  id TEXT PRIMARY KEY, ts REAL NOT NULL, provider TEXT NOT NULL,
                  route TEXT NOT NULL, model TEXT NOT NULL,
                  uncached_input INTEGER NOT NULL, cached_input INTEGER NOT NULL,
                  output INTEGER NOT NULL, cache_creation INTEGER NOT NULL, reasoning INTEGER NOT NULL,
                  session TEXT, project TEXT, agent_kind TEXT);
                INSERT INTO events VALUES ('legacy-1', 1760000000.0, 'Anthropic', 'claude-code', 'claude-sonnet-4-5',
                  100, 200, 50, 40, 10, 's1', 'proj', 'main');
                '''
            )
            conn.commit()
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 0)
            conn.close()

            store = Store(db)
            with store.connect() as c:
                self.assertEqual(current_version(c), SCHEMA_VERSION)
                row = c.execute("SELECT * FROM events WHERE id='legacy-1'").fetchone()
                self.assertIsNotNone(row)
                self.assertEqual(row['output'], 50)
                self.assertEqual(row['cache_creation_unknown'], 40)
                self.assertEqual(row['reasoning_observed'], 1)
                self.assertEqual(row['requests'], 1)

    def test_v8_indexes_compaction_and_lossless_limit_history_dedup(self):
        from llm_usage.db.migrations import dedup_limit_history
        from llm_usage.record_files import scan_record_tree

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = Store(root / 'usage.db')
            with store.connect() as c:
                indexes = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='index'")}
                self.assertIn('usage_origins_nonlocal', indexes)
                self.assertIn('resource_history_time', indexes)
                self.assertIn('limit_history_covering', indexes)
                for tbl in ('usage_links', 'usage_origins'):
                    ddl = c.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (tbl,)).fetchone()[0]
                    self.assertIn('WITHOUT ROWID', ddl)
                # Populate >24h old rows inside one 5-minute slot: 3 identical middle rows + 1 transition.
                base = 1_760_000_100.0
                rows = [
                    ('codex', 'weekly', base + 0, 80.0, base + 99999, 'codex'),
                    ('codex', 'weekly', base + 60, 80.0, base + 99999, 'codex'),
                    ('codex', 'weekly', base + 120, 80.0, base + 99999, 'codex'),
                    ('codex', 'weekly', base + 180, 75.0, base + 99999, 'codex'),
                    ('codex', 'weekly', base + 240, 75.0, base + 99999, 'codex'),
                ]
                c.executemany('INSERT INTO limit_history VALUES (?,?,?,?,?,?)', rows)
            with store.connect() as c:
                deleted = dedup_limit_history(c, now=base + 100_000)
                self.assertEqual(deleted, 1)
                kept = c.execute('SELECT checked, remaining FROM limit_history ORDER BY checked').fetchall()
                self.assertEqual(
                    [(r[0], r[1]) for r in kept],
                    [(base, 80.0), (base + 120, 80.0), (base + 180, 75.0), (base + 240, 75.0)],
                )
                # Second call is a no-op once stamped.
                self.assertEqual(dedup_limit_history(c, now=base + 100_000), 0)

            # limits(include_history=False) preserves trends/decreases/events while omitting history array.
            import time

            now = time.time()
            with store.connect() as c:
                store.limit(c, 'codex', 'weekly', 75.0, now + 3600, now - 300, 'codex')
                store.limit(c, 'codex', 'weekly', 70.0, now + 3600, now - 60, 'codex')
                store.source(c, 'codex', 'ok', '', now - 60)
            full = store.limits(now=now, include_history=True)['limits'][0]
            slim = store.limits(now=now, include_history=False)['limits'][0]
            self.assertGreater(len(full['history']), 0)
            self.assertEqual(slim['history'], [])
            self.assertEqual(slim['trends'], full['trends'])
            self.assertEqual(slim['decreases'], full['decreases'])
            self.assertEqual(slim['events'], full['events'])

            # Single-pass scan_record_tree finds .jsonl/.jsonl.zst and counts unsupported compressed files.
            tree = root / 'logs'
            (tree / 'sub').mkdir(parents=True)
            (tree / 'a.jsonl').write_text('{}\n')
            (tree / 'sub' / 'b.jsonl.zst').write_bytes(b'x')
            (tree / 'sub' / 'c.jsonl.gz').write_bytes(b'y')
            (tree / 'ignore.txt').write_text('noop')
            matched, unsupported = scan_record_tree(tree)
            self.assertEqual([p.name for p, _ in matched], ['a.jsonl', 'b.jsonl.zst'])
            self.assertEqual(unsupported, 1)


class ModuleSplitTests(unittest.TestCase):
    def test_provider_modules_and_api_types_are_importable(self):
        self.assertTrue(callable(claude.poll_claude))
        self.assertTrue(callable(codex.codex_limits))
        self.assertTrue(callable(antigravity.poll_antigravity_app))
        self.assertTrue(callable(devin.poll_devin))
        self.assertTrue(callable(opencode.go_limits))
        self.assertTrue(callable(http.account_poll))
        for name in (
            'LimitsResponse',
            'OverviewResponse',
            'UsageResponse',
            'ReportsResponse',
            'CollectionStatusResponse',
        ):
            self.assertTrue(hasattr(api_types, name))
