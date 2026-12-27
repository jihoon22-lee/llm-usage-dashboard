"""Small correctness and budget regression sample for every Python CI job."""

import tempfile
import unittest
from pathlib import Path
from performance import bench, stats, violations


class PerformanceSmoke(unittest.TestCase):
    def test_small_replay_and_explicit_budget_failure(self):
        with tempfile.TemporaryDirectory() as folder:
            report = bench(Path(folder), 1000, 100, 20, 1, history_days=1)
        self.assertEqual(report['rows']['events'], 1000)
        self.assertEqual(report['rows']['limit_history'], 1728)
        # Broad smoke limit for shared runners. Reference hardware uses --check.
        self.assertLess(report['concurrent_ms']['max'], 10000)
        report['api']['Overview']['after_write_ms']['p95'] = 801
        self.assertIn('overview after write p95', violations(report))

    def test_percentiles_use_nearest_rank(self):
        self.assertEqual(stats(range(1, 101)), dict(p50=50, p95=95, max=100))
