import datetime
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.store import Store  # noqa: E402
from gateway.config import Config, ModelConfig, DEFAULT_LOCATIONS, DEFAULT_LIFE  # noqa: E402
from gateway.life import (  # noqa: E402
    LifeEngine, bucket_of_hour, boundaries_between, _clamp_stats,
)


def ts(y, mo, d, h, mi=0):
    return int(datetime.datetime(y, mo, d, h, mi).timestamp() * 1000)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t

    def set(self, t):
        self.t = t


class LifeTest(unittest.TestCase):
    def setUp(self):
        fd, self.db = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.s = Store(self.db)
        self.cfg = Config(
            models=[ModelConfig(id="m1", name="小测", provider="mock")],
            locations=list(DEFAULT_LOCATIONS),
            life=dict(DEFAULT_LIFE),
        )

    def tearDown(self):
        self.s.close()
        if os.path.exists(self.db):
            os.remove(self.db)

    def test_bucket_of_hour(self):
        self.assertEqual(bucket_of_hour(3), "night")
        self.assertEqual(bucket_of_hour(7), "morning")
        self.assertEqual(bucket_of_hour(10), "day")
        self.assertEqual(bucket_of_hour(12), "noon")
        self.assertEqual(bucket_of_hour(15), "day")
        self.assertEqual(bucket_of_hour(18), "evening")
        self.assertEqual(bucket_of_hour(22), "night")

    def test_boundaries_between(self):
        # 10:00 -> 14:00 跨过 11:00(noon) 和 13:00(day)
        b = boundaries_between(ts(2026, 12, 14, 10, 0), ts(2026, 12, 14, 14, 0))
        self.assertEqual([x[1] for x in b], ["noon", "day"])
        self.assertEqual(boundaries_between(ts(2026, 12, 14, 10, 0),
                                            ts(2026, 12, 14, 10, 30)), [])

    def test_tick_crosses_bucket_changes_state(self):
        clock = Clock(ts(2026, 12, 14, 10, 0))  # day
        eng = LifeEngine(self.s, self.cfg, now=clock)
        s1 = eng.tick("m1")
        self.assertEqual(len(self.s.list_activities("m1")), 0)  # 首次不补全
        clock.set(ts(2026, 12, 14, 12, 30))  # noon，跨过 11:00
        s2 = eng.tick("m1")
        acts = self.s.list_activities("m1")
        self.assertEqual(len(acts), 1)
        self.assertEqual(acts[0]["location"], s2["location"])
        self.assertEqual(s2["location"], "foodstreet")  # 唯一带 noon 标签的地点
        self.assertNotEqual(s1["location"], s2["location"])
        self.assertGreater(s2["satiety"], s1["satiety"])  # 吃饭回饱腹

    def test_backfill_six_hours(self):
        start = ts(2026, 12, 14, 8, 0)  # morning
        clock = Clock(start)
        eng = LifeEngine(self.s, self.cfg, now=clock)
        eng.tick("m1")  # 初始化 last_tick=start
        clock.set(ts(2026, 12, 14, 14, 0))  # 6h 后，跨过 9/11/13
        eng.tick("m1")
        acts = self.s.list_activities("m1")  # 倒序
        self.assertEqual(len(acts), 3)
        asc = [a["ts"] for a in reversed(acts)]
        self.assertEqual(asc, sorted(asc))
        for t in asc:
            self.assertGreater(t, start)
            self.assertLessEqual(t, ts(2026, 12, 14, 14, 0))

    def test_same_bucket_no_extra_activity_or_drift(self):
        clock = Clock(ts(2026, 12, 14, 10, 0))
        eng = LifeEngine(self.s, self.cfg, now=clock)
        eng.tick("m1")
        clock.set(ts(2026, 12, 14, 10, 30))  # 仍在 day
        eng.tick("m1")
        self.assertEqual(len(self.s.list_activities("m1")), 0)
        self.assertEqual(self.s.get_state("m1")["satiety"], 70)  # 无漂移

    def test_stats_clamped(self):
        eng = LifeEngine(self.s, self.cfg, now=Clock(ts(2026, 12, 14, 16, 0)))
        self.s.upsert_state("m1", mood=98, coins=0,
                            last_tick=ts(2026, 12, 14, 16, 0))
        st = eng.tick("m1", now=ts(2026, 12, 14, 18, 0))  # 跨 17:00 evening: mood+6
        self.assertEqual(st["mood"], 100)  # 98+6=104 -> 100
        self.s.upsert_state("m1", coins=0, last_tick=ts(2026, 12, 14, 10, 0))
        st2 = eng.tick("m1", now=ts(2026, 12, 14, 12, 0))  # 跨 noon: coins-5
        self.assertEqual(st2["coins"], 0)  # 不小于 0

    def test_clamp_helper(self):
        r = _clamp_stats({"mood": 150, "stamina": -5, "coins": -3})
        self.assertEqual(r["mood"], 100)
        self.assertEqual(r["stamina"], 0)
        self.assertEqual(r["coins"], 0)


if __name__ == "__main__":
    unittest.main()
