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
