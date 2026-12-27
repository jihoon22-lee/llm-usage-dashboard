"""Manual refresh acknowledgement, follow-up outcome and interruption recovery."""

from contextlib import ExitStack
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from llm_usage.collect import _finish_follow_up, _run_limits_pass, complete_refresh
from llm_usage.limits import poll_slow_sources
from test_pr3_new_capabilities import _client_helpers, _make_app


class RefreshFollowUpTest(unittest.TestCase):
    def setUp(self):
        stack = self.enterContext(ExitStack())
        app, self.store = _make_app(Path(stack.enter_context(tempfile.TemporaryDirectory())))
        self.get, self.post = _client_helpers(app)
        self.fast = stack.enter_context(
            patch('llm_usage.collect.poll_limits', return_value={'codex_thread_ready': True})
        )
        self.activity = stack.enter_context(patch('llm_usage.codex_activity_collect.collect'))
        self.providers = stack.enter_context(patch('llm_usage.collect.poll_provider_status'))
        for name in ('report_local_settings', 'check_hook_versions', '_run_post_poll_jobs'):
            stack.enter_context(patch('llm_usage.collect.' + name))

    def status(self):
        state = self.get('/api/collection').get_json()
        diag = self.get('/api/diagnostics/system').get_json()['refresh']
        for key in ('request_id', 'completed_id', 'follow_up'):
            self.assertEqual(state[key], diag[key])
        return state

    def run_pass(self, targets=None, once=False):
        body = {'targets': targets} if targets else {}
        ack = self.post('/api/refresh', body).get_json()
        return _run_limits_pass(self.store, {}, {}, once, True, ack['request_id'], ack['requested'], targets, targets)

    def test_writer_busy_keeps_a_single_request_until_the_collector_restarts(self):
        from llm_usage import collect, refresh
        from llm_usage.store import Store

        with self.store.write_transaction() as lock:
            self.store.save_state(lock, 'collector', dict(status='collecting'))
            ack = self.post('/api/refresh', {'targets': ['local']})
            self.assertEqual(ack.status_code, 202)
            self.assertEqual(ack.json, self.post('/api/refresh', {'targets': ['local']}).json)
            self.assertEqual(self.status()['request_id'], 1)
            self.assertEqual(self.status()['completed_id'], 0)
            self.assertEqual(self.get('/api/diagnostics/system').json['refresh']['pending_targets'], ['local'])
            refresh.deliver_pending(self.store)
            self.assertIsNone(self.store.state(lock, 'refresh_request_id'))
        queued = refresh._inbox(self.store)
        self.assertEqual(queued.stat().st_mode & 0o777, 0o600)
        self.assertNotIn('example.com', queued.read_text())
        again = Store(self.store.path)
        timers = dict.fromkeys(('local', 'limits', 'accounts', 'beat', 'prune'), float('inf'))
        with (
            patch('llm_usage.collect.collect_status'),
            patch('llm_usage.collect._run_local_pass', return_value=123) as local,
            patch('llm_usage.collect._run_limits_pass') as limits,
        ):
            collect._collector_tick(again, {}, {}, False, timers)
            self.assertFalse(queued.exists())
            self.assertEqual(self.status()['completed_id'], ack.json['request_id'])
            timers['local'] = float('inf')
            collect._collector_tick(again, {}, {}, False, timers)
            local.assert_called_once()
            limits.assert_not_called()

    def test_overlapping_targets_survive_a_slow_older_request_and_repeated_delivery(self):
        from llm_usage import refresh

        old = self.post('/api/refresh', {'targets': ['local']}).json
        with self.store.write_transaction() as c:
            newer = self.post('/api/refresh', {'targets': ['codex']}).json
            self.assertEqual(newer['targets'], ['local', 'codex'])
            self.assertEqual(newer['request_id'], old['request_id'] + 1)
            complete_refresh(self.store, c, old['request_id'], old['requested'], ['local'])
        self.assertEqual(self.status()['completed_id'], old['request_id'])
        with patch('llm_usage.refresh._retire'):
            refresh.deliver_pending(self.store)
        self.assertTrue(refresh._inbox(self.store).exists())
        with self.store.write_transaction() as c:
            self.assertEqual(self.store.state(c, 'refresh_targets'), newer['targets'])
            complete_refresh(self.store, c, newer['request_id'], newer['requested'], newer['targets'])
        refresh.deliver_pending(self.store)
        self.assertEqual(self.status()['completed_id'], newer['request_id'])
        with self.store.connect() as c:
            self.assertIsNone(self.store.state(c, 'refresh_targets'))
        self.assertFalse(refresh._inbox(self.store).exists())

    def test_pending_targets_coalesce_under_competing_writers(self):
        from concurrent.futures import ThreadPoolExecutor
        from llm_usage import refresh

        with self.store.write_transaction(), ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(refresh.enqueue, self.store, [name]) for name in ('local', 'codex')]
            ids = [result.result(10).request_id for result in futures]
            self.assertEqual(sorted(ids), [1, 2])
            self.assertEqual(
                set(self.get('/api/diagnostics/system').json['refresh']['pending_targets']), {'local', 'codex'}
            )
            all_targets = self.post('/api/refresh').json
            self.assertEqual(all_targets['targets'], ['all'])
            self.assertEqual(all_targets, self.post('/api/refresh', {'targets': ['devin']}).json)
        self.assertEqual(all_targets, self.post('/api/refresh').json)
        self.assertFalse(refresh._inbox(self.store).exists())
        with self.store.connect() as c:
            self.assertEqual(self.store.state(c, 'refresh_request_id'), all_targets['request_id'])

    def test_failed_persistence_is_never_acknowledged(self):
        from llm_usage import refresh

        with (
            self.store.write_transaction(),
            patch('llm_usage.refresh.atomic_json', side_effect=OSError('private data')),
        ):
            refused = self.post('/api/refresh')
            self.assertEqual(refused.status_code, 503)
            self.assertNotIn('private', refused.get_data(as_text=True))
            self.assertIn('저장하지 못', refused.json['error'])
            self.assertEqual(self.status()['request_id'], 0)
        self.assertFalse(refresh._inbox(self.store).exists())

    def test_unreadable_pending_request_keeps_status_readable_and_prevents_overwrite(self):
        from llm_usage import refresh

        with self.store.write_transaction():
            accepted = self.post('/api/refresh', {'targets': ['local']}).json
        path = refresh._inbox(self.store)
        read = Path.read_text

        def broken(p, *a, **kw):
            if p == path:
                raise PermissionError('hidden path')
            return read(p, *a, **kw)

        with patch.object(Path, 'read_text', broken):
            self.assertEqual(self.get('/api/collection').status_code, 200)
            self.assertEqual(self.post('/api/refresh').status_code, 503)
        refresh.deliver_pending(self.store)
        self.assertEqual(self.status()['request_id'], accepted['request_id'])

    def test_malformed_or_replaced_queue_cannot_trigger_a_full_poll(self):
        import json
        from llm_usage import refresh

        with self.store.write_transaction():
            self.assertEqual(self.post('/api/refresh', {'targets': ['codex']}).status_code, 202)
        path = refresh._inbox(self.store)
        prior = json.loads(path.read_text())
        for change in ({'targets': ['unrecognized']}, {'targets': []}, {'database': [-1, -1]}, {'requested': -1}):
            path.write_text(json.dumps({**prior, **change}))
            refresh.deliver_pending(self.store)
            self.assertEqual(self.status()['request_id'], 0)
        path.write_text('{')
        refresh.deliver_pending(self.store)
        self.assertEqual(self.status()['request_id'], 0)

    def test_fast_ack_is_visible_with_pending_follow_up_in_both_views(self):
        with self.store.connect() as c:
            self.store.source(c, 'unrelated', 'error', checked=1)
        self.assertIsNone(self.status()['follow_up'])
        during = []

        def capture(*args, **kwargs):
            during.append(self.status())
            return True

        with patch('llm_usage.limits.poll_slow_sources', side_effect=capture) as slow:
            self.assertEqual(self.run_pass(), (True, True))
        self.fast.assert_called_once_with(self.store, {}, manual=True, include_slow=False)
        slow.assert_called_once_with(self.store, {}, claude_accounts=[], poll_codex_threads=True)
        self.assertEqual(during[0]['completed_id'], 1)
        pending = during[0]['follow_up']
        self.assertEqual(pending['status'], 'pending')
        self.assertEqual(pending['request_id'], 1)
        self.assertIsNone(pending['finished'])
        final = self.status()['follow_up']
        self.assertEqual(final['status'], 'completed')
        self.assertEqual(final['started'], pending['started'])
        self.assertGreaterEqual(final['finished'], pending['started'])
        self.activity.assert_called_once()
        self.providers.assert_called_once()

    def test_recorded_source_problem_is_partial(self):
        def record(*args, **kwargs):
            with self.store.connect() as c:
                self.store.source(c, 'codex-thread-usage', 'unavailable')

        with patch('llm_usage.limits.poll_slow_sources', side_effect=record):
            self.assertEqual(self.run_pass(['codex']), (True, False))
        self.assertEqual(self.status()['follow_up']['status'], 'partial')
        self.providers.assert_not_called()

    def test_concurrent_failure_still_joins_the_other_probe(self):
        self.fast.return_value = {'claude_accounts': [None], 'codex_thread_ready': True}
        with (
            patch('llm_usage.limits._poll_claude_account_cloud', side_effect=OSError('private-path')),
            patch('llm_usage.limits.poll_codex_thread') as other,
            self.assertLogs('llm_usage', 'WARNING') as logged,
        ):
            self.run_pass()
        self.assertNotIn('private-path', str(logged.output))
        self.assertEqual(self.status()['follow_up']['status'], 'partial')
        other.assert_called_once()
        self.providers.assert_called_once()

    def test_failure_does_not_revoke_ack_or_log_exception_body(self):
        with (
            patch('llm_usage.limits.poll_codex_thread', side_effect=ValueError('private-path')),
            self.assertLogs('llm_usage', 'WARNING') as logged,
        ):
            self.assertEqual(self.run_pass(['codex']), (True, False))
        state = self.status()
        self.assertEqual(state['completed_id'], 1)
        self.assertEqual(state['follow_up']['status'], 'failed')
        self.assertNotIn('private-path', str(state) + str(logged.output))
        self.assertFalse(self.activity.called)

    def test_superseded_work_cannot_overwrite_current_status_or_local_ack(self):
        with self.store.connect() as c:
            complete_refresh(self.store, c, 2, 10, ['codex'], follow_up=True)
        _finish_follow_up(self.store, 1, 'failed')
        self.assertEqual(self.status()['follow_up']['status'], 'pending')
        _finish_follow_up(self.store, None, 'interrupted')
        _finish_follow_up(self.store, 2, 'completed')
        self.assertEqual(self.status()['follow_up']['status'], 'interrupted')
        with self.store.connect() as c:
            complete_refresh(self.store, c, 3, 20, ['local'])
        _finish_follow_up(self.store, None, 'interrupted')
        self.assertIsNone(self.status()['follow_up'])

    def test_once_uses_inline_slow_probes_and_propagates_errors(self):
        with patch('llm_usage.limits.poll_slow_sources') as slow:
            self.assertEqual(self.run_pass(['devin'], once=True), (False, False))
            self.fast.assert_called_once_with(self.store, {}, manual=True, include_slow=True, targets=['devin'])
            slow.assert_not_called()
            self.activity.assert_not_called()
            self.providers.assert_not_called()
            self.activity.side_effect = OSError()
            with self.assertRaises(OSError):
                self.run_pass(once=True)
        self.assertIsNone(self.status()['follow_up'])

    def test_empty_or_single_target_never_queries_an_unselected_account(self):
        with (
            patch('llm_usage.limits.claude_contexts', return_value=[{'route': 'claude-code'}]),
            patch('llm_usage.limits._poll_claude_account_cloud') as cloud,
            patch('llm_usage.limits.poll_codex_thread') as codex,
        ):
            self.assertTrue(poll_slow_sources(self.store, {}))
            self.assertTrue(poll_slow_sources(self.store, {}, claude_accounts=[], poll_codex_threads=True))
            cloud.assert_not_called()
            codex.assert_called_once()
