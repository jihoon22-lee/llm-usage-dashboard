"""Tests for multi-account Antigravity discovery, usage attribution, quota, efficiency, and APIs."""

from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import (
    antigravity_accounts as agy_accounts,
    limits,
    monthly,
    notify,
    overview,
    reports,
    simulator,
    statusline,
)
from llm_usage.antigravity import collect_database, collect_databases
from llm_usage.collect import collect_local, collect_status, model_provider
from llm_usage.db.migrations import SCHEMA_VERSION, current_version
from llm_usage.providers.antigravity import agy_zerosub_limits, poll_antigravity_zerosub, zerosub_bucket
from llm_usage.store import KST, Store
from llm_usage.verify import _alias, _antigravity as verify_antigravity
from llm_usage.webapp import create_app


def _varint(n):
    out = bytearray()
    while True:
        b = n & 127
        n >>= 7
        out.append(b | (128 if n else 0))
        if not n:
            return bytes(out)


def _uint(field, value):
    return _varint(field << 3) + _varint(value)


def _blob(field, data):
    return _varint((field << 3) | 2) + _varint(len(data)) + data


def _ts_msg(seconds, nanos=0):
    return _uint(1, int(seconds)) + (_uint(2, nanos) if nanos else b'')


def _write_convo_db(path, entries):
    """Create a minimal Antigravity conversation SQLite DB.

    entries: list of (req_id, ts, model_name, input_toks, cached_toks, output_toks, reasoning_toks)
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as c, c:
        c.execute('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
        c.execute('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB)')
        next_idx = c.execute('SELECT COALESCE(MAX(idx), 0) + 1 FROM steps').fetchone()[0]
        for idx, (req_id, ts, model_name, inp, cached, out, reason) in enumerate(entries, start=next_idx):
            usage_pb = (
                _uint(1, 100 + idx)
                + _uint(2, inp)
                + _uint(3, out)
                + _uint(5, cached)
                + _uint(6, 24)
                + _blob(7, req_id.encode())
                + (_uint(9, reason) if reason else b'')
            )
            chat_pb = _uint(3, 100 + idx) + _blob(4, usage_pb) + _blob(19, model_name.encode())
            gen_pb = _blob(1, chat_pb)
            step_pb = _blob(1, _ts_msg(ts)) + _blob(8, _ts_msg(ts + 1)) + _blob(9, usage_pb)
            c.execute('INSERT INTO gen_metadata VALUES (?,?)', (idx, gen_pb))
            c.execute('INSERT INTO steps VALUES (?,?)', (idx, step_pb))


def _write_oauth(home, email, expiry='2026-12-01T20:00:00+09:00', access_token='ya29.SECRET_TOKEN'):
    path = Path(home) / '.gemini/antigravity-cli/antigravity-oauth-token'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                'auth_method': 'consumer',
                'id_token_email': email,
                'token': {'access_token': access_token, 'expiry': expiry, 'token_type': 'Bearer'},
            }
        )
    )
    return path


class AntigravityMultiAccountTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / 'usage.db')
        self.main_home = self.root / 'user'
        self.paseo_dir = self.main_home / '.paseo'
        self.zs_home = self.paseo_dir / 'zerosub' / 'homes' / 'antigravity-second123'
        self.main_home.mkdir(parents=True)
        self.zs_home.mkdir(parents=True)
        _write_oauth(self.main_home, 'primary@example.com')
        _write_oauth(self.zs_home, 'secondary@example.com')
        (self.paseo_dir / 'zerosub' / 'state.json').write_text(
            json.dumps(
                {
                    'version': 1,
                    'accounts': [
                        {
                            'id': 'antigravity-main',
                            'family': 'antigravity',
                            'label': 'PRIMARY_PRIVATE_LABEL',
                            'kind': 'main',
                            'home': None,
                            'email': None,
                        },
                        {
                            'id': 'antigravity-second123',
                            'family': 'antigravity',
                            'label': 'SECONDARY_PRIVATE_LABEL',
                            'kind': 'managed',
                            'home': str(self.zs_home),
                            'email': 'secondary@example.com',
                        },
                    ],
                }
            )
        )
        self.settings = {'homes': [str(self.main_home)]}
        self.k_primary = agy_accounts.account_key('primary@example.com')
        self.k_second = agy_accounts.account_key('secondary@example.com')
        self.r_second = 'antigravity:' + self.k_second[:12]

    def tearDown(self):
        agy_accounts._identities.clear()
        self.tmp.cleanup()

    def test_schema_migrates_to_v5_and_discovery_hides_pii(self):
        with self.store.connect() as c:
            self.assertEqual(current_version(c), SCHEMA_VERSION)
        ctxs = agy_accounts.accounts(self.store, self.settings, now=1_796_120_000)
        self.assertEqual([c['route'] for c in ctxs], ['antigravity', self.r_second])
        self.assertEqual(ctxs[0]['zerosub_ids'], ['antigravity-main'])
        self.assertEqual(ctxs[1]['zerosub_ids'], ['antigravity-second123'])

        # Emails, tokens, and zerosub display labels (derived from emails) must never enter SQLite.
        with self.store.connect() as c:
            dump = ' '.join(
                str(tuple(r))
                for table in ('antigravity_accounts', 'state', 'sources')
                for r in c.execute(f'SELECT * FROM {table}')
            )
        for secret in (
            'primary@example.com',
            'secondary@example.com',
            'SECRET_TOKEN',
            'PRIMARY_PRIVATE_LABEL',
            'SECONDARY_PRIVATE_LABEL',
        ):
            self.assertNotIn(secret, dump)

        # Isolated config without homes/paseo_home must not scan real process HOME.
        isolated = agy_accounts.home_candidates({'sources': [{'kind': 'antigravity', 'path': str(self.root)}]})
        self.assertEqual(isolated, [])

    def test_primary_binding_survives_default_home_switch(self):
        agy_accounts.accounts(self.store, self.settings, now=1_796_120_000)
        # Swap default home login to secondary account: secondary keeps its hashed route!
        _write_oauth(self.main_home, 'secondary@example.com')
        agy_accounts._identities.clear()
        ctxs = agy_accounts.accounts(self.store, self.settings, now=1_796_120_100)
        self.assertEqual([c['route'] for c in ctxs], [self.r_second])

    def test_login_switch_preserves_known_requests_and_verifies_projection(self):
        convos = self.main_home / '.gemini/antigravity-cli/conversations'
        original_id = _alias(24, 'message', b'original')
        later_id = _alias(24, 'message', b'later')
        entry = ('original', 1_796_120_000, 'gemini-test', 1000, 200, 400, 100)
        _write_convo_db(convos / 'original.db', [entry])
        collect_database(self.store, convos / 'original.db', model_provider)
        with self.store.connect() as c:
            self.assertIsNone(c.execute('SELECT account FROM events').fetchone()[0])
        collect_databases(self.store, self.settings, model_provider)
        _write_oauth(self.main_home, 'secondary@example.com')
        _write_convo_db(convos / 'original.db', [('later', *entry[1:])])
        collect_databases(self.store, self.settings, model_provider)
        with self.store.connect() as c:
            owners = dict(c.execute('SELECT id,account FROM events'))
        self.assertEqual(owners, {original_id: 'antigravity', later_id: self.r_second})
        self.assertEqual(verify_antigravity(self.store.path, self.settings)['account_conflicts'], 0)
        # A differently owned copy supplies conflicting ownership evidence.
        _write_convo_db(self.zs_home / '.gemini/antigravity-cli/conversations/copy.db', [entry])
        collect_databases(self.store, self.settings, model_provider)
        verified = verify_antigravity(self.store.path, self.settings)
        self.assertEqual((verified['matched_requests'], verified['account_conflicts']), (2, 1))
        with self.store.connect() as c:
            c.execute('UPDATE events SET account=? WHERE id=?', (self.r_second, original_id))
        self.assertEqual(verify_antigravity(self.store.path, self.settings)['account_mismatches'], 1)

    def test_two_paseo_main_ids_use_their_own_caches_in_either_order(self):
        other = self.root / 'other'
        _write_oauth(other, 'third@example.com')
        for home, used in ((self.main_home, 10), (other, 80)):
            folder = home / '.paseo/zerosub'
            folder.mkdir(parents=True, exist_ok=True)
            (folder / 'state.json').write_text(
                json.dumps({'accounts': [dict(id='antigravity-main', family='antigravity', kind='main')]})
            )
            (folder / 'usage.json').write_text(
                json.dumps(
                    {
                        'antigravity-main': dict(
                            fetchedAt='2026-12-01T10:34:00Z',
                            windows=[dict(id='agy-gemini-models-5-hour', usedPercent=used)],
                        )
                    }
                )
            )
        for i, homes in enumerate(((self.main_home, other), (other, self.main_home))):
            store = Store(self.root / f'order-{i}.db')
            poll_antigravity_zerosub(store, dict(homes=list(map(str, homes))), now=1_796_122_000)
            with store.connect() as c:
                remaining = dict(
                    c.execute(
                        'SELECT a.account_key,l.remaining FROM antigravity_accounts a JOIN limits l ON l.route=a.route'
                    )
                )
            self.assertEqual(remaining, {self.k_primary: 90, agy_accounts.account_key('third@example.com'): 20})

    def test_malformed_paseo_state_is_reported_and_codex_poll_continues(self):
        state = self.paseo_dir / 'zerosub/state.json'
        for malformed in ([], {'accounts': {}}, None):
            state.write_text(json.dumps(malformed))
            with patch.object(limits, '_poll_codex_or_opencode') as codex, patch.object(limits, 'poll_antigravity_app'):
                limits.poll_limits(self.store, self.settings, targets=['antigravity', 'codex'], include_slow=False)
                codex.assert_called_once()
            with self.store.connect() as c:
                self.assertEqual(
                    c.execute("SELECT status FROM sources WHERE name='antigravity-zerosub-state'").fetchone()[0],
                    'error',
                )
        with patch('llm_usage.devin.collect_databases') as devin:
            collect_local(self.store, {**self.settings, 'sources': []})
            devin.assert_called_once()
        with self.store.connect() as c:
            self.assertIsNotNone(self.store.state(c, 'last_local'))
        state.write_text('{"accounts":[]}')
        agy_accounts.accounts(self.store, self.settings)
        with self.store.connect() as c:
            self.assertEqual(
                c.execute("SELECT status FROM sources WHERE name='antigravity-zerosub-state'").fetchone()[0], 'ok'
            )

    def test_late_account_usage_is_settled_without_assuming_its_current_price(self):
        start = datetime(2026, 11, 1, tzinfo=KST)
        now = datetime(2026, 12, 3, tzinfo=KST).timestamp()
        agy_accounts.accounts(self.store, self.settings, now)
        with self.store.connect() as c:
            self.store.event(
                c,
                'late',
                start.timestamp() + 3600,
                'Google',
                'antigravity',
                'gemini-test',
                dict(uncached_input=1600),
                account=self.r_second,
            )
        prices = {self.r_second: 20}
        for prior in (None, {'subscriptions': []}):
            month = monthly.build(self.store, start, now, prices=prices, stored=prior)
            row = next(r for r in month['subscriptions'] if r['route'] == self.r_second)
            self.assertEqual(
                (row['tokens'], row['monthly_usd'], row['list_usd'], row['ratio']), (1600, None, None, None)
            )

            with self.store.connect() as c:
                self.store.save_state(c, 'month:2026-11', month)
            summary = overview._month(self.store)
            self.assertIsNone(summary['price'])
            self.assertEqual(summary['subscriptions'][0]['tokens'], 1600)
            history = {self.r_second: [dict(until=now, usd=12)]}
            priced = monthly.build(self.store, start, now, prices=prices, stored=prior, history=history)
            self.assertEqual(priced['subscriptions'][0]['monthly_usd'], 12)

    def test_pending_paseo_login_defers_registration_and_conversations(self):
        auth = self.zs_home / agy_accounts.AUTH_RELATIVE
        auth.unlink()
        _write_convo_db(
            self.zs_home / '.gemini/antigravity-cli/conversations/pending.db',
            [('pending', 1_796_120_000, 'gemini-test', 1000, 200, 400, 100)],
        )
        # A state email alone, abandoned homes and a token without an identity are insufficient.
        for name in ('first', 'second', 'third'):
            (self.zs_home.parent / f'antigravity-{name}').mkdir()
            collect_databases(self.store, self.settings, model_provider)
        (self.paseo_dir / 'zerosub/state.json').write_text('{"accounts":[]}')
        _write_oauth(self.zs_home, None)
        collect_databases(self.store, self.settings, model_provider)
        _write_oauth(self.zs_home, 'secondary@example.com', access_token=' ')
        collect_databases(self.store, self.settings, model_provider)
        with self.store.connect() as c:
            self.assertEqual([a['route'] for a in agy_accounts.describe(c)], ['antigravity'])
            self.assertIsNone(c.execute('SELECT 1 FROM events').fetchone())
        self.assertEqual(verify_antigravity(self.store.path, self.settings)['source_dbs'], 0)

        _write_oauth(self.zs_home, 'secondary@example.com')
        collect_databases(self.store, self.settings, model_provider)
        self.assertEqual(verify_antigravity(self.store.path, self.settings)['matched_requests'], 1)
        with self.store.connect() as c:
            self.assertEqual(c.execute('SELECT account FROM events').fetchone()[0], self.r_second)

    def test_expiry_and_relogin_in_new_home_keep_existing_route(self):
        now = 1_796_120_000
        agy_accounts.accounts(self.store, self.settings, now)
        _write_oauth(self.zs_home, 'secondary@example.com', expiry=now - 1)
        agy_accounts.accounts(self.store, self.settings, now + 1)
        with self.store.connect() as c:
            self.assertFalse(agy_accounts.describe(c)[1]['token_valid'])
        self.zs_home.rename(self.root / 'removed')
        agy_accounts.accounts(self.store, self.settings, now + 2)
        _write_oauth(self.zs_home.parent / 'antigravity-new', 'SECONDARY@example.com', expiry=now + 60)
        agy_accounts.accounts(self.store, self.settings, now + 3)
        with self.store.connect() as c:
            rows = agy_accounts.describe(c)
            self.assertEqual([r['route'] for r in rows], ['antigravity', self.r_second])
            self.assertEqual(rows[1]['first_seen'], now)
            self.assertTrue(rows[1]['token_valid'])

    def test_registered_directory_scoped_home_survives_missing_credentials(self):
        (self.zs_home / agy_accounts.AUTH_RELATIVE).unlink()
        (self.paseo_dir / 'zerosub/state.json').write_text('{"accounts":[]}')
        key = agy_accounts.account_key(('zerosub-home', str(self.paseo_dir.resolve()), self.zs_home.name))
        route = agy_accounts.route_for(key, None)
        with self.store.connect() as c:
            c.execute("INSERT INTO antigravity_accounts VALUES (?,?,1,1,'{}')", (route, key))
        contexts = agy_accounts.accounts(self.store, self.settings)
        self.assertEqual([ctx['route'] for ctx in contexts], ['antigravity', route])

    def test_legacy_id_only_home_keeps_its_route_when_another_paseo_uses_the_same_id(self):
        aid = self.zs_home.name
        (self.zs_home / agy_accounts.AUTH_RELATIVE).unlink()
        (self.paseo_dir / 'zerosub/state.json').write_text('{"accounts":[]}')
        legacy = agy_accounts.account_key(('zerosub-home', aid))
        old_route = agy_accounts.route_for(legacy, None)
        with self.store.connect() as c:
            c.execute("INSERT INTO antigravity_accounts VALUES (?,?,1,1,'{}')", (old_route, legacy))
        first = agy_accounts.accounts(self.store, self.settings)
        self.assertIn(old_route, [ctx['route'] for ctx in first])
        other = self.root / 'other'
        (other / '.paseo/zerosub/homes' / aid).mkdir(parents=True)
        contexts = agy_accounts.accounts(self.store, dict(homes=[str(other), str(self.main_home)]))
        routes = {ctx['home']['path']: ctx['route'] for ctx in contexts}
        self.assertEqual(routes[str(self.zs_home)], old_route)
        self.assertNotIn(str(other / '.paseo/zerosub/homes' / aid), routes)

    def test_conversation_collection_and_verification_split_accounts(self):
        now = datetime(2026, 12, 1, 12, 0, tzinfo=KST).timestamp()
        _write_convo_db(
            self.main_home / '.gemini/antigravity-cli/conversations/main-chat.db',
            [('req-main-1', now - 3600, 'gemini-2.5-pro', 1000, 200, 400, 100)],
        )
        _write_convo_db(
            self.zs_home / '.gemini/antigravity-cli/conversations/zs-chat.db',
            [('req-zs-1', now - 1800, 'gemini-2.5-pro', 3000, 500, 800, 200)],
        )
        collect_databases(self.store, self.settings, model_provider)
        with self.store.connect() as c:
            rows = {
                r['account']: (r['uncached_input'], r['output'])
                for r in c.execute("SELECT account,uncached_input,output FROM events WHERE route='antigravity'")
            }
        self.assertEqual(rows, {'antigravity': (1000, 400), self.r_second: (3000, 800)})

        # Daily source verification must cover both homes' DBs cleanly.
        verified = verify_antigravity(self.store.path, self.settings)
        self.assertEqual(verified['source_dbs'], 2)
        self.assertEqual(verified['matched_requests'], 2)
        self.assertEqual(verified['missing_events'], 0)
        self.assertEqual(verified['mismatched_events'], 0)
        self.assertEqual(verified['retained_without_current_source'], 0)

    def test_zerosub_quota_polling_handles_buckets_unused_errors_and_ended(self):
        now = datetime(2026, 12, 1, 19, 35, tzinfo=KST).timestamp()
        usage_file = self.paseo_dir / 'zerosub' / 'usage.json'
        usage_file.write_text(
            json.dumps(
                {
                    'antigravity-main': {
                        'fetchedAt': '2026-12-01T10:34:00.000Z',
                        'error': None,
                        'windows': [
                            {
                                'id': 'agy-gemini-models-5-hour',
                                'usedPercent': 75,
                                'resetsAt': '2026-12-01T12:00:00.000Z',
                            },
                            {
                                'id': 'agy-gemini-models-weekly',
                                'usedPercent': 100,
                                'resetsAt': '2026-12-08T07:00:00.000Z',
                            },
                            {
                                'id': 'agy-claude-and-gpt-models-5-hour',
                                'usedPercent': 0,
                                'resetsAt': '1970-01-01T00:00:00.000Z',
                            },
                            {
                                'id': 'agy-claude-and-gpt-models-weekly',
                                'usedPercent': 0,
                                'resetsAt': '1970-01-01T00:00:00.000Z',
                            },
                        ],
                    },
                    'antigravity-second123': {
                        'fetchedAt': '2026-12-01T10:34:30.000Z',
                        'error': None,
                        'windows': [
                            {
                                'id': 'agy-gemini-models-5-hour',
                                'usedPercent': 5,
                                'resetsAt': '2026-12-01T15:30:00.000Z',
                            },
                            {
                                'id': 'agy-gemini-models-weekly',
                                'usedPercent': 2,
                                'resetsAt': '2026-12-08T10:30:00.000Z',
                            },
                            {
                                'id': 'agy-claude-and-gpt-models-5-hour',
                                'usedPercent': 0,
                                'resetsAt': '1970-01-01T00:00:00.000Z',
                            },
                            {
                                'id': 'agy-claude-and-gpt-models-weekly',
                                'usedPercent': 0,
                                'resetsAt': '1970-01-01T00:00:00.000Z',
                            },
                        ],
                    },
                }
            )
        )
        self.assertEqual(zerosub_bucket('agy-gemini-argon-wtu-weekly'), 'gemini-argon-wtu-weekly')
        updated = poll_antigravity_zerosub(self.store, self.settings, now=now)
        self.assertEqual(updated, 2)

        data = self.store.limits(now=now, names={'antigravity': '메인', self.r_second: '보조'})
        by_key = {(r['route'], r['bucket']): r for r in data['limits']}
        self.assertEqual(by_key[('antigravity', 'gemini-5h')]['remaining'], 25.0)
        self.assertEqual(by_key[('antigravity', 'gemini-weekly')]['remaining'], 0.0)
        # Main gemini-5h is blocked by main gemini-weekly, NOT affecting secondary!
        self.assertEqual(by_key[('antigravity', 'gemini-5h')]['blocked_by']['bucket'], 'gemini-weekly')
        self.assertIsNone(by_key[(self.r_second, 'gemini-5h')]['blocked_by'])
        self.assertEqual(by_key[(self.r_second, 'gemini-5h')]['remaining'], 95.0)
        self.assertEqual(by_key[(self.r_second, '3p-5h')]['remaining'], 100.0)
        self.assertEqual(by_key[(self.r_second, '3p-5h')]['resets'], 0.0)
        self.assertEqual(by_key[('antigravity', 'gemini-5h')]['account_label'], '메인')
        self.assertEqual(by_key[(self.r_second, 'gemini-5h')]['account_label'], '보조')
        self.assertEqual(len(data['antigravity_accounts']), 2)

        # Cross-account notification hints work for Antigravity too.
        others = notify.other_accounts(data['limits'], by_key[('antigravity', 'gemini-weekly')])
        self.assertEqual(others, ['Antigravity(보조) 주간 Gemini 98.0%'])

        # Error entry in zerosub usage.json is reported without leaking raw error text.
        with self.store.connect() as c:
            agy_zerosub_limits(
                self.store,
                c,
                self.r_second,
                {'fetchedAt': '2026-12-01T10:34:40.000Z', 'error': 'token expired for secondary@example.com'},
                now,
            )
            src = dict(
                c.execute(
                    'SELECT status,detail FROM sources WHERE name=?', ('antigravity-zerosub:' + self.k_second[:12],)
                ).fetchone()
            )
        self.assertEqual(src['status'], 'error')
        self.assertNotIn('secondary@example.com', src['detail'])

        # Ended secondary account is skipped by poll_limits and marked ended.
        with patch.object(limits, 'poll_antigravity_app'):
            limits.poll_limits(
                self.store,
                {**self.settings, 'ended_subscriptions': {self.r_second: {'since': now - 10}}},
                targets=['antigravity'],
            )
        with self.store.connect() as c:
            src = c.execute(
                'SELECT status FROM sources WHERE name=?', ('antigravity-zerosub:' + self.k_second[:12],)
            ).fetchone()
        self.assertEqual(src['status'], 'ended')

    def test_statusline_isolates_secondary_antigravity_home(self):
        agy_accounts.accounts(self.store, self.settings, now=1_796_120_000)
        inbox = self.root / 'status'
        inbox.mkdir()
        name1, acct1 = statusline.antigravity_target(inbox, {'HOME': str(self.main_home)})
        name2, acct2 = statusline.antigravity_target(inbox, {'ANTIGRAVITY_HOME': str(self.zs_home)})
        self.assertEqual(name1, 'antigravity.json')
        self.assertTrue(name2.startswith('antigravity@') and name2.endswith('.json'))
        self.assertEqual(acct1, self.k_primary)
        self.assertEqual(acct2, self.k_second)
        now = 1_796_120_000.0
        (inbox / name1).write_text(
            json.dumps(
                {
                    'route': 'antigravity',
                    'checked': now,
                    'account': acct1,
                    'data': {'quota': {'gemini-5h': {'remaining_fraction': 0.8}}},
                }
            )
        )
        (inbox / name2).write_text(
            json.dumps(
                {
                    'route': 'antigravity',
                    'checked': now,
                    'account': acct2,
                    'data': {'quota': {'gemini-5h': {'remaining_fraction': 0.3}}},
                }
            )
        )
        collect_status(self.store, {'status_inboxes': [str(inbox)]})
        rows = {(r['route'], r['bucket']): r['remaining'] for r in self.store.limits(now=now)['limits']}
        self.assertEqual(rows[('antigravity', 'gemini-5h')], 80.0)
        self.assertEqual(rows[(self.r_second, 'gemini-5h')], 30.0)

    def test_usage_efficiency_overview_reports_monthly_simulator_and_config_api(self):
        now_dt = datetime(2026, 12, 10, 12, 0, tzinfo=KST)
        now = now_dt.timestamp()
        nov_ts = datetime(2026, 11, 15, 12, 0, tzinfo=KST).timestamp()
        dec_ts = datetime(2026, 12, 5, 12, 0, tzinfo=KST).timestamp()
        # Register accounts with first_seen before November for settlement test.
        agy_accounts.accounts(self.store, self.settings, now=nov_ts - 86400)
        _write_convo_db(
            self.main_home / '.gemini/antigravity-cli/conversations/nov-main.db',
            [
                ('nov-m1', nov_ts, 'gemini-2.5-pro', 1_000_000, 0, 500_000, 0),
                ('dec-m1', dec_ts, 'gemini-2.5-pro', 2_000_000, 0, 1_000_000, 0),
            ],
        )
        _write_convo_db(
            self.zs_home / '.gemini/antigravity-cli/conversations/nov-zs.db',
            [
                ('nov-z1', nov_ts + 60, 'gemini-2.5-pro', 4_000_000, 0, 2_000_000, 0),
                ('dec-z1', dec_ts + 60, 'gemini-2.5-pro', 6_000_000, 0, 3_000_000, 0),
            ],
        )
        collect_databases(self.store, self.settings, model_provider)
        pricing = {'gemini-2.5-pro': {'input': 1.25, 'cached': 0.3125, 'output': 10.0}}
        prices = {'antigravity': 15, self.r_second: 20}
        names = {'antigravity': '메인', self.r_second: '보조'}

        # 1. Usage query: antigravity_split, scope_options, and per-account subscription efficiency.
        u = self.store.usage(
            period='30d',
            group='account',
            pricing=pricing,
            subscriptions=prices,
            names=names,
            now=now,
        )
        self.assertIn('antigravity', u['scope_options']['account'])
        self.assertIn(self.r_second, u['scope_options']['account'])
        split = {e['account']: e for e in u['antigravity_split']}
        self.assertEqual(split['antigravity']['tokens'], 4_500_000)
        self.assertEqual(split[self.r_second]['tokens'], 15_000_000)
        subs = {s['route']: s for s in u['subscriptions']}
        self.assertAlmostEqual(subs['antigravity']['period_cost'], 3 * 1.25 + 1.5 * 10.0, places=3)
        self.assertAlmostEqual(subs[self.r_second]['period_cost'], 10 * 1.25 + 5 * 10.0, places=3)
        self.assertEqual(subs['antigravity']['monthly_usd'], 15)
        self.assertEqual(subs[self.r_second]['monthly_usd'], 20)

        # 2. Scope filtering by individual Antigravity account.
        scoped = self.store.usage(period='30d', scope='account:' + self.r_second, pricing=pricing, now=now)
        self.assertEqual(scoped['totals']['uncached_input'], 10_000_000)

        # 3. Overview current_month efficiency lists both Antigravity accounts separately.
        ov = overview.build(self.store, now=now, pricing=pricing, subscriptions=prices, names=names)
        cm_subs = {s['route']: s for s in ov['current_month']['subscriptions']}
        self.assertEqual(cm_subs['antigravity']['label'], '메인')
        self.assertEqual(cm_subs[self.r_second]['label'], '보조')
        self.assertGreater(cm_subs[self.r_second]['value'], cm_subs['antigravity']['value'])
        self.assertGreater(cm_subs[self.r_second]['ratio'], 1.0)

        # 4. Monthly settlement settles both accounts separately.
        settled = monthly.build(
            self.store,
            datetime(2026, 11, 1, 0, 0, tzinfo=KST),
            now,
            pricing=pricing,
            prices=prices,
        )
        m_subs = {s['route']: s for s in settled['subscriptions']}
        self.assertIn('antigravity', m_subs)
        self.assertIn(self.r_second, m_subs)
        self.assertAlmostEqual(m_subs['antigravity']['value'], 1.25 + 5.0, places=3)
        self.assertAlmostEqual(m_subs[self.r_second]['value'], 5.0 + 20.0, places=3)

        # 5. Weekly report splits Antigravity accounts in report & plain-text summary.
        week_rep = reports.build(self.store, now, pricing=pricing)
        self.assertEqual({a['account'] for a in week_rep['accounts']}, {'antigravity', self.r_second})
        text = reports.summary(week_rep, names=names)
        self.assertIn('Antigravity 계정별', text)
        self.assertIn('메인', text)
        self.assertIn('보조', text)

        # 6. Simulator splits by_route per Antigravity account.
        sim = simulator.simulate(self.store, period='30d', pricing=pricing, subscriptions=prices, now=now)
        sim_routes = {r['route']: r for r in sim['by_route']}
        self.assertEqual(sim_routes['antigravity']['tokens'], 4_500_000)
        self.assertEqual(sim_routes[self.r_second]['tokens'], 15_000_000)

        # 7. Web config API: get/set/export/import antigravity_account_names and prices.
        app = create_app(
            {
                'database': str(self.store.path),
                'origin': 'https://test.example',
                'allowed_logins': ['me@example.com'],
                'secret_key': 'test-secret',
            }
        )
        client = app.test_client()

        class _FakeUnixSock:
            family = 1  # AF_UNIX

        env = {'gunicorn.socket': _FakeUnixSock()}
        headers = {'Host': 'test.example', 'Tailscale-User-Login': 'me@example.com', 'Origin': 'https://test.example'}
        csrf = client.get('/api/bootstrap', headers=headers, environ_base=env).get_json()['csrf']
        post_headers = {**headers, 'X-CSRF-Token': csrf}

        cfg = client.get('/api/config', headers=headers, environ_base=env).get_json()
        self.assertIn('antigravity', cfg['subscription_routes'])
        self.assertIn(self.r_second, cfg['subscription_routes'])
        self.assertEqual(len(cfg['antigravity_accounts']), 2)

        resp = client.post(
            '/api/config/subscription-prices',
            json={'prices': prices, 'antigravity_names': names},
            headers=post_headers,
            environ_base=env,
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()['antigravity_account_names'], names)

        # Reject non-antigravity route in antigravity_names.
        bad = client.post(
            '/api/config/subscription-prices',
            json={'prices': prices, 'antigravity_names': {'codex': 'bad'}},
            headers=post_headers,
            environ_base=env,
        )
        self.assertEqual(bad.status_code, 400)

        exported = client.get('/api/config/export', headers=headers, environ_base=env).get_json()
        self.assertEqual(exported['settings']['antigravity_account_names'], names)
        imp = client.post('/api/config/import', json=exported, headers=post_headers, environ_base=env)
        self.assertEqual(imp.status_code, 200)


if __name__ == '__main__':
    unittest.main()
