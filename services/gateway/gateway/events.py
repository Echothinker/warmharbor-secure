"""事件总线：持久化到 events 表 + 内存订阅队列，供 SSE 推送。"""

from __future__ import annotations

import queue
import threading
from typing import Optional


class EventBus:
    def __init__(self, store):
        self.store = store
        self._subs: dict = {}   # chat_id(or None) -> list[Queue]
        self._lock = threading.Lock()

    def publish(self, chat_id: Optional[str], type: str, data: dict) -> int:
        eid = self.store.add_event(chat_id, type, data)
        payload = (eid, type, data)
        with self._lock:
            for q in list(self._subs.get(chat_id, [])):
                try:
                    q.put_nowait(payload)
                except Exception:
                    pass
            # 全局订阅者（chat_id=None）接收所有事件
            if chat_id is not None:
                for q in list(self._subs.get(None, [])):
                    try:
                        q.put_nowait(payload)
                    except Exception:
                        pass
        return eid

    def subscribe(self, chat_id: Optional[str] = None) -> "queue.Queue":
        q: "queue.Queue" = queue.Queue()
        with self._lock:
            self._subs.setdefault(chat_id, []).append(q)
        return q

    def unsubscribe(self, chat_id: Optional[str], q: "queue.Queue") -> None:
        with self._lock:
            subs = self._subs.get(chat_id)
            if subs and q in subs:
                subs.remove(q)
