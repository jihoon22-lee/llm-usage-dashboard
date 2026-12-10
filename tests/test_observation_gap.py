"""Observed quota time follows each source's own cadence (reports.observation_gap)."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from llm_usage import reports
from llm_usage.store import Store, stamp

START = stamp('2026-09-28T00:00:00+09:00')  # a Monday
END = START + 7 * 86400
SLOW = 'antigravity-zerosub:0123456789ab'
ROUTE = 'antigravity:0123456789ab'
MINUTE = 60


class ObservationGapTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(Path(self.tmp.name) / 'usage.db')

    def read(self, source, minutes, remaining=50, resets=None, route=ROUTE, bucket='Gemini · 5시간'):
        """Readings of one source at the given minutes after the week's start."""
        remaining = remaining if isinstance(remaining, list) else [remaining] * len(minutes)
        resets = resets if isinstance(resets, list) else [resets or END + 86400] * len(minutes)
        with patch('llm_usage.store.time.time', return_value=END + 3600), self.store.connect() as c:
            for minute, left, reset in zip(minutes, remaining, resets):
                self.store.limit(c, route, bucket, left, reset, START + minute * MINUTE, source)

    def use(self):
        with self.store.connect() as c:
            return reports.quota_use(c, START, END)

    def test_each_source_has_the_gap_of_its_own_cadence(self):
        self.assertEqual(reports.observation_gap('codex'), 600)
        self.assertEqual(reports.observation_gap('claude-oauth:abc'), 600)
        self.assertEqual(reports.observation_gap('antigravity:0123456789ab'), 600)
        self.assertEqual(reports.observation_gap('antigravity-zerosub'), 1500)
        self.assertEqual(reports.observation_gap(SLOW), 1500)
        self.assertEqual(reports.observation_gap('antigravity-zerosub-other:abc'), 600)
        self.assertGreaterEqual(reports.SETTLE_AFTER, max(reports.SOURCE_GAPS.values()))

    def test_a_cache_refreshed_every_20_minutes_is_observed(self):
        self.read(SLOW, range(0, 241, 20))
        (row,) = self.use()
        self.assertEqual((row['route'], row['observed_hours'], row['zero_hours']), (ROUTE, 4.0, 0.0))

    def test_the_same_readings_from_a_5_minute_source_stay_unobserved(self):
        self.read(ROUTE, range(0, 241, 20))
        self.assertEqual(self.use(), [])

    def test_two_missed_refreshes_are_a_gap(self):
        # 0-20-40 observed, 40→80 is two intervals without a reading, 80-100 observed.
        self.read(SLOW, [0, 20, 40, 80, 100])
        (row,) = self.use()
        self.assertEqual(row['observed_hours'], 1.0)

    def test_25_minutes_is_one_interval_and_26_is_not(self):
        self.read(SLOW, [0, 25, 51])
        (row,) = self.use()
        self.assertEqual(row['observed_hours'], round(25 / 60, 2))

    def test_a_recorded_failure_between_two_readings_still_leaves_them_unobserved(self):
        self.read(SLOW, [0, 20, 40])
        with self.store.connect() as c:
            c.execute('INSERT INTO quota_interruptions VALUES (?,?,?)', (SLOW, START + 30 * MINUTE, 'error'))
        (row,) = self.use()
        self.assertEqual(row['observed_hours'], round(20 / 60, 2))

    def test_time_at_zero_and_a_reset_seen_across_a_slow_interval(self):
        reset = START + 50 * MINUTE
        self.read(SLOW, [0, 20, 40, 60, 80], remaining=[0, 0, 0, 100, 90], resets=[reset] * 3 + [reset + 18000] * 2)
        (row,) = self.use()
        self.assertEqual((row['observed_hours'], row['zero_hours']), (1.33, 0.67))
        self.assertEqual((row['resets_observed'], row['before_reset']), (1, dict(avg=0, min=0, max=0)))

    def test_a_reading_up_to_one_gap_outside_the_week_closes_its_edge(self):
        week = 7 * 24 * 60
        self.read(SLOW, [-20, 0, 20, week - 10, week + 10])
        (row,) = self.use()
        # 0→20 and the 10 minutes of the last interval that lie inside the week.
        self.assertEqual(row['observed_hours'], 0.5)


if __name__ == '__main__':
    unittest.main()
