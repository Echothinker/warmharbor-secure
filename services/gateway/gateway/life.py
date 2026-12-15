"""暖屿生活模拟引擎：1:1 世界钟、岛民作息、状态漂移、离线补全行迹。

设计目标：
- 确定性、可测试：通过注入 now() 回调可模拟时间推进。
- 限频：同一时段内重复 tick 不产生额外行迹/状态漂移，只刷新 last_tick。
- 离线补全：按经过的真实时段补全行迹；超过 48h 的部分仅推进状态不逐段记行迹，避免 DB 膨胀。
"""
from __future__ import annotations

import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

from .config import Config

DAY_MS = 24 * 3600 * 1000
MAX_BACKFILL_MS = 48 * 3600 * 1000  # 离线补全最多逐段记 48 小时的行迹

BOUNDARY_HOURS = [0, 6, 9, 11, 13, 17, 19]
BUCKET_LABELS = {
    "night": "夜晚", "morning": "清晨", "day": "白天",
    "noon": "正午", "evening": "黄昏",
}
DEFAULT_STATS = {"mood": 70, "stamina": 80, "satiety": 70, "cleanliness": 80, "coins": 0}
BUCKET_DELTA: Dict[str, Dict[str, int]] = {
    "morning": {"stamina": 5, "satiety": -5, "cleanliness": -1, "mood": 2},
    "day": {"stamina": -10, "satiety": -8, "cleanliness": -3, "coins": 15, "mood": -2},
    "noon": {"satiety": 30, "coins": -5, "cleanliness": -1, "stamina": 3},
    "evening": {"mood": 6, "stamina": -3, "satiety": -4, "cleanliness": -1},
    "night": {"stamina": 20, "satiety": -6, "cleanliness": -2, "mood": 3},
}
ACTIVITIES: Dict[str, List[str]] = {
    "morning": ["在{loc}整理房间，拉开窗帘让海风进来", "去{loc}转了转，泡了杯茶", "在{loc}喂了喂路过的猫"],
    "day": ["在{loc}忙了一阵活儿", "去{loc}帮了点忙", "在{loc}清点物资"],
    "noon": ["在{loc}吃了顿午饭", "去{loc}打了个尖"],
    "evening": ["在{loc}散步看日落", "去{loc}吹了吹海风", "在{loc}坐到天黑"],
    "night": ["回{loc}休息了", "在{loc}写了点日记", "在{loc}守夜"],
}


def bucket_of_hour(hour: int) -> str:
    if hour < 6:
        return "night"
    if hour < 9:
        return "morning"
    if hour < 11:
        return "day"
    if hour < 13:
        return "noon"
    if hour < 17:
        return "day"
    if hour < 19:
        return "evening"
    return "night"


def local_hour(ts: int) -> int:
    return time.localtime(ts / 1000.0).tm_hour


def local_day_start(ts: int) -> int:
    lt = time.localtime(ts / 1000.0)
    t = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1))
    return int(t * 1000)


def boundaries_between(since: int, now: int) -> List[Tuple[int, str]]:
    """返回 (since, now] 区间内跨过的时段边界 [(boundary_ts, bucket_entered), ...]，按时序升序。"""
    if since >= now:
        return []
    out: List[Tuple[int, str]] = []
    ds = local_day_start(since)
    end_day = local_day_start(now)
    while ds <= end_day:
        for h in BOUNDARY_HOURS:
            t = ds + h * 3600 * 1000
            if since < t <= now:
                out.append((t, bucket_of_hour(h)))
        ds += DAY_MS
    out.sort(key=lambda x: x[0])
    return out


def _stable_idx(seed: str, n: int) -> int:
    if n <= 0:
        return 0
    h = 0
    for ch in seed:
        h = (h * 131 + ord(ch)) & 0xFFFFFFFF
    return h % n


def _clamp_stats(stats: Dict[str, int]) -> Dict[str, int]:
    for k in ("mood", "stamina", "satiety", "cleanliness"):
        stats[k] = max(0, min(100, int(stats.get(k, 0))))
    stats["coins"] = max(0, int(stats.get("coins", 0)))
    return stats


class LifeEngine:
    def __init__(self, store: Any, config: Config,
                 now: Optional[Callable[[], int]] = None,
                 tick_interval_sec: Optional[int] = None) -> None:
        self.store = store
        self.config = config
        self._now = now or (lambda: int(time.time() * 1000))
        life = config.life or {}
        self.interval = int(tick_interval_sec if tick_interval_sec is not None
                            else life.get("tickIntervalSec", 300))
        self.enabled = bool(life.get("enabled", True))
        self._running = False
        self._thread: Optional[threading.Thread] = None

    # ---------- time ----------
    def now(self) -> int:
        return self._now()

    def clock_info(self, now: Optional[int] = None) -> Dict[str, Any]:
        ts = now if now is not None else self.now()
        lt = time.localtime(ts / 1000.0)
        h = lt.tm_hour
        m = lt.tm_min
        b = bucket_of_hour(int(h))
        return {
            "ts": ts, "hour": int(h), "minute": int(m),
            "bucket": b, "label": BUCKET_LABELS.get(b, b),
            "isDay": 6 <= h < 19,
        }

    # ---------- schedule ----------
    def location_name(self, loc_id: str) -> str:
        for l in self.config.locations:
            if l.get("id") == loc_id:
                return str(l.get("name", loc_id))
        return loc_id

    def schedule(self, model_id: str, bucket: str) -> Tuple[str, str]:
        locs = [l for l in self.config.locations if bucket in (l.get("tags") or [])]
        if not locs:
            locs = self.config.locations or [{"id": "plaza", "name": "小岛", "icon": "📍"}]
        loc = locs[_stable_idx(model_id + "|" + bucket, len(locs))]
        texts = ACTIVITIES.get(bucket) or ["在{loc}待了一会儿"]
        text = texts[_stable_idx(model_id + "|" + bucket + "|t", len(texts))]
        return loc["id"], text.format(loc=loc.get("name", ""))

    # ---------- tick ----------
    def tick(self, model_id: str, now: Optional[int] = None) -> Optional[Dict[str, Any]]:
        now = now if now is not None else self.now()
        state = self.store.get_state(model_id) or {}
        first = not bool(state)
        last = now if first else int(state.get("last_tick") or now)
        eff_since = max(last, now - MAX_BACKFILL_MS)
        crossed = boundaries_between(eff_since, now) if eff_since < now else []

        stats = {k: int(state.get(k, DEFAULT_STATS[k])) for k in DEFAULT_STATS}
        for (t, bucket) in crossed:
            loc_id, text = self.schedule(model_id, bucket)
            delta = dict(BUCKET_DELTA.get(bucket, {}))
            for k, v in delta.items():
                stats[k] = int(stats.get(k, 0)) + v
            stats = _clamp_stats(stats)
            self.store.add_activity(model_id, t, loc_id, text, delta=delta, source="schedule")

        cur_bucket = bucket_of_hour(local_hour(now))
        cur_loc, cur_text = self.schedule(model_id, cur_bucket)
        self.store.upsert_state(
            model_id, location=cur_loc, activity=cur_text,
            mood=stats["mood"], stamina=stats["stamina"], satiety=stats["satiety"],
            cleanliness=stats["cleanliness"], coins=stats["coins"], last_tick=now,
        )
        return self.store.get_state(model_id)

    def tick_all(self, now: Optional[int] = None) -> List[Dict[str, Any]]:
        now = now if now is not None else self.now()
        out: List[Dict[str, Any]] = []
        for m in self.config.models:
            st = self.tick(m.id, now)
            if st:
                out.append(st)
        return out

    def all_states(self, now: Optional[int] = None) -> Dict[str, Any]:
        """给 API 用：按需 tick 全部岛民后返回状态 + 时钟。"""
        now = now if now is not None else self.now()
        states = self.tick_all(now)
        by_id = {s["model_id"]: s for s in states}
        return {"clock": self.clock_info(now), "states": by_id}

    # ---------- background loop ----------
    def start(self) -> None:
        if not self.enabled or self._running:
            return
        self._running = True
        self._thread = threading.Thread(target=self._loop, name="life-tick", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._running = False

    def _loop(self) -> None:
        while self._running:
            try:
                if self.enabled:
                    self.tick_all()
            except Exception:  # noqa: BLE001
                pass
            # 分段 sleep，便于快速停止
            for _ in range(max(1, self.interval)):
                if not self._running:
                    return
                time.sleep(1)
