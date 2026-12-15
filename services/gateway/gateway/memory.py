"""记忆服务：HashEmbedding（非语义，标注 semantic=false）+ 混合排序。

score = (0.6*similarity + 0.25*recency + 0.15*importance) * retention
生产环境应替换为语义 embedding（配置接入）。
"""

from __future__ import annotations

import hashlib
import math
import time
from typing import List

from .store import Store, new_id

EMBED_DIM = 64


def _normalize(vec: List[float]) -> List[float]:
    n = math.sqrt(sum(x * x for x in vec))
    return [x / n for x in vec] if n > 0 else vec


class HashEmbedding:
    """基于字符与 2-gram 哈希的占位 embedding。非语义。"""

    dim = EMBED_DIM
    semantic = False

    def embed(self, text: str) -> List[float]:
        vec = [0.0] * self.dim
        s = (text or "").lower()
        tokens = [ch for ch in s]
        tokens += [s[i:i + 2] for i in range(max(0, len(s) - 1))]
        for tok in tokens:
            if not tok:
                continue
            h = int(hashlib.md5(tok.encode("utf-8")).hexdigest(), 16)
            vec[h % self.dim] += 1.0
        return _normalize(vec)


def cosine(a: List[float], b: List[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    return sum(x * y for x, y in zip(a, b))  # 输入已归一化


class MemoryService:
    def __init__(self, store: Store):
        self.store = store
        self.embedding = HashEmbedding()

    def write(self, scope_id: str, kind: str, content: str,
              importance: float = 0.5, retention: float = 1.0):
        content = " ".join(str(content).split())
        # 去重：同一范围内完全相同的记忆只保留一条，避免召回时重复、互相矛盾
        for old in self.store.list_memories(scope_id):
            if old.get("content") == content:
                merged = self.store.update_memory(
                    old["id"], scope_id,
                    importance=max(float(old.get("importance") or 0.0), importance)) or old
                merged["duplicate"] = True
                return merged
        vec = self.embedding.embed(content)
        return self.store.add_memory(
            new_id("mem_"), scope_id, kind, content, vec,
            importance=max(0.0, min(1.0, importance)),
            retention=max(0.0, min(1.0, retention)),
        )

    def recent(self, scope_id: str, limit: int = 1):
        """按时间倒序返回最近若干条记忆（供限频/去重判断用）。"""
        rows = self.store.list_memories(scope_id)
        rows = sorted(rows, key=lambda m: -int(m.get("created_at") or 0))
        out = []
        for m in rows[:max(1, int(limit))]:
            item = {k: v for k, v in m.items() if k != "vector"}
            item["engine"] = "builtin"
            out.append(item)
        return out

    def search(self, scope_id: str, query: str, limit: int = 8):
        qv = self.embedding.embed(query)
        now = time.time() * 1000
        rows = self.store.list_memories(scope_id)
        max_age = 1
        for m in rows:
            age = max(1, now - m.get("created_at", now))
            max_age = max(max_age, age)
        scored = []
        for m in rows:
            sim = max(0.0, cosine(qv, m.get("vector", [])))
            age = max(1, now - m.get("created_at", now))
            recency = 1.0 - (age / max_age)
            imp = float(m.get("importance", 0.5))
            retention = float(m.get("retention", 1.0))
            score = (0.6 * sim + 0.25 * recency + 0.15 * imp) * retention
            scored.append((score, sim, m))
        scored.sort(key=lambda x: -x[0])
        out = []
        for score, sim, m in scored[:limit]:
            item = {k: v for k, v in m.items() if k != "vector"}
            item["similarity"] = round(sim, 4)
            item["score"] = round(score, 4)
            item["semantic"] = False
            out.append(item)
        return out

    def recall(self, query: str, scopes=None, limit: int = 3,
               min_similarity: float = 0.05):
        """跨作用域召回：返回可直接注入提示词的记忆文本列表（去重）。"""
        scopes = list(scopes or ["personal"])
        seen = set()
        out = []
        for scope in scopes:
            for item in self.search(scope, query, limit=limit * 2):
                content = str(item.get("content") or "").strip()
                if not content or content in seen:
                    continue
                if float(item.get("similarity") or 0) < min_similarity:
                    continue
                seen.add(content)
                out.append(content)
                if len(out) >= limit:
                    return out
        return out

    def forget(self, scope_id: str, mem_id: str) -> bool:
        return self.store.delete_memory(mem_id, scope_id)

    def update(self, scope_id: str, mem_id: str, content=None, kind=None,
               importance=None):
        payload = {}
        if content is not None:
            text = str(content).strip()
            if not text:
                return None
            payload["content"] = text
            payload["vector"] = self.embedding.embed(text)
        if kind is not None:
            payload["kind"] = str(kind)[:20]
        if importance is not None:
            payload["importance"] = max(0.0, min(1.0, float(importance)))
        # store.update_memory 接受内容 / 类别 / 重要度；内容变化时同步刷新向量
        return self.store.update_memory(mem_id, scope_id, **payload)
