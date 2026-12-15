"""按 IP 令牌桶限流。"""

from __future__ import annotations

import threading
import time


class RateLimiter:
    def __init__(self, per_minute: int = 240, burst: int = 40):
        self.per_minute = float(per_minute)
        self.burst = float(burst)
        self._buckets: dict = {}
        self._lock = threading.Lock()

    def allow(self, key: str):
        """返回 (allowed, retry_after_seconds)。"""
        now = time.time()
        with self._lock:
            b = self._buckets.get(key)
            if b is None:
                b = [self.burst, now]
                self._buckets[key] = b
            tokens, last = b
            elapsed = now - last
            tokens = min(self.burst, tokens + elapsed * (self.per_minute / 60.0))
            if tokens >= 1.0:
                b[0] = tokens - 1.0
                b[1] = now
                return True, 0
            need = 1.0 - tokens
            retry = need / (self.per_minute / 60.0) if self.per_minute > 0 else 60
            b[0] = tokens
            b[1] = now
            return False, max(1, int(retry + 0.999))
