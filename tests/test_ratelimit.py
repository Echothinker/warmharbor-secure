import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.ratelimit import RateLimiter  # noqa: E402


class RateLimitTest(unittest.TestCase):
    def test_burst_allows_then_blocks(self):
        rl = RateLimiter(per_minute=100, burst=3)
        results = [rl.allow("ip")[0] for _ in range(5)]
        self.assertEqual(results, [True, True, True, False, False])

    def test_blocked_returns_int_retry(self):
        rl = RateLimiter(per_minute=100, burst=1)
        rl.allow("ip")
        ok, retry = rl.allow("ip")
        self.assertFalse(ok)
        self.assertIsInstance(retry, int)

    def test_keys_are_independent(self):
        rl = RateLimiter(per_minute=100, burst=1)
        self.assertTrue(rl.allow("a")[0])
        self.assertTrue(rl.allow("b")[0])

    def test_default_construct_works(self):
        rl = RateLimiter()
        self.assertTrue(rl.allow("x")[0])


if __name__ == "__main__":
    unittest.main()
