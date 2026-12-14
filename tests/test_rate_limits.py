import json
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from preview.rate_limits import QuotaExceeded, RateLimits
from preview.storage import DAY


class RateLimitTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.policy = self.root / "limits.json"
        self.now = 9 * DAY + 7
        self.limiter = self.open_limiter()

    def open_limiter(self):
        limiter = RateLimits(self.root, self.policy, lambda: self.now)
        self.addCleanup(limiter.db.close)
        self.addCleanup(limiter.visits.close)
        return limiter

    def test_daily_defaults_survive_restart_and_are_independent_per_ip_and_owner(self):
        for _ in range(100):
            with self.limiter.visit("101/1", "203.0.113.1"):
                pass
            with self.limiter.upload("77"):
                pass
        self.limiter = self.open_limiter()
        with self.assertRaises(QuotaExceeded) as error, self.limiter.visit("101/1", "::ffff:203.0.113.1"):
            self.fail("IPv4-mapped addresses must use the same bucket")
        self.assertEqual(error.exception.retry_after, DAY - 7)
        with self.assertRaises(QuotaExceeded), self.limiter.upload("77"):
            self.fail("The upload quota must survive restart")
        with self.limiter.visit("101/1", "203.0.113.2"):
            pass
        with self.limiter.upload("78"):
            pass
        self.now = 10 * DAY
        with self.limiter.visit("101/1", "203.0.113.1"):
            pass
        with self.limiter.upload("77"):
            pass

    def test_hourly_limit_is_shared_atomically_without_charging_denied_requests(self):
        self.policy.write_text(json.dumps({"previewPerIpDay": 1, "previewPerPrHour": 2}))
        with self.limiter.visit("101/1", "203.0.113.1"):
            pass

        def try_visit(index):
            try:
                with self.limiter.visit("101/1", f"203.0.113.{index}"):
                    return True
            except QuotaExceeded:
                return False

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(try_visit, range(2, 6)))
        self.assertEqual(sum(results), 1)
        self.now += 3600
        self.assertFalse(try_visit(1))
        rejected = 2 + results.index(False)
        self.assertTrue(try_visit(rejected))

    def test_full_visit_counter_does_not_take_down_upload_quota(self):
        db = self.limiter.visits
        pages, = db.execute("PRAGMA page_count").fetchone()
        db.execute(f"PRAGMA max_page_count = {pages}")
        with self.assertRaises(sqlite3.OperationalError):
            for index in range(500):
                with self.limiter.visit(f"101/{index}", "203.0.113.1"):
                    pass
        with self.limiter.upload("77"):
            pass

    def test_unsuccessful_grant_does_not_spend_an_upload(self):
        self.policy.write_text(json.dumps({"uploadsPerOwnerDay": 1}))
        with self.assertRaises(ValueError), self.limiter.upload("77"):
            raise ValueError("grant rejected")
        with self.limiter.upload("77"):
            pass
        with self.assertRaises(QuotaExceeded), self.limiter.upload("77"):
            self.fail("Unexpected extra upload")
