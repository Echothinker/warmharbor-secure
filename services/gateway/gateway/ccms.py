"""CCMS 认知记忆引擎客户端（Node 子进程 NDJSON 桥接）。

设计要点：
- CCMS 是零依赖 Node ESM 模块（geminichan/ccms-memory@1.3.0），只能跑在 Node 里，
  所以这里用一个长驻子进程做「Python ⇄ Node」的 JSON 行桥接。
- 对外暴露与 ``MemoryService`` **完全一致** 的接口（write/search/recall/update/forget），
  另有 recent/status。上层业务（聊天沉淀、行迹生成、明信片、记忆簿 UI）无需感知引擎差异。
- 任何环节失败（未装 Node、子进程崩溃、合规拦截、超时）都自动降级到内置 MemoryService，
  保证「居民记得你」永远不会因为引擎故障而彻底失效。
"""

from __future__ import annotations

import json
import logging
import os
import queue
import shutil
import subprocess
import threading
import time
from typing import Any, Dict, List, Optional

from .memory import MemoryService
from .store import Store

log = logging.getLogger("warmharbor.ccms")

# Node 子进程在 Windows 下不应弹出控制台窗口
_CREATE_NO_WINDOW = 0x08000000


def pack_root() -> str:
    """CCMS 包所在目录：services/gateway/ccms"""
    return os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "ccms"))


def bridge_path() -> str:
    return os.path.join(pack_root(), "bridge.mjs")


def node_binary() -> Optional[str]:
    """按 环境变量 → PATH 的顺序找 node 可执行文件。"""
    explicit = (os.environ.get("WARMHARBOR_NODE") or "").strip()
    if explicit and os.path.isfile(explicit):
        return explicit
    return shutil.which("node") or shutil.which("node.exe")


def is_available() -> bool:
    """模块与 Node 都齐备才算可用。"""
    return os.path.isfile(bridge_path()) and bool(node_binary())


class CcmsUnavailable(RuntimeError):
    """桥接不可用（无 Node / 启动失败 / 超时）。"""


class CcmsCallError(RuntimeError):
    """引擎返回了业务错误（合规拦截、重复、目标不存在等）。"""

    def __init__(self, code: str, message: str, details: Any = None):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.details = details


class CcmsMemory:
    """CCMS 支撑的记忆服务，接口与 MemoryService 对齐。"""

    engine = "ccms"

    def __init__(self, store: Store, data_dir: str, fallback: Optional[MemoryService] = None,
                 timeout: float = 25.0):
        self.store = store
        self.data_dir = os.path.abspath(data_dir)
        self.timeout = timeout
        self._fallback = fallback or MemoryService(store)
        self._proc: Optional[subprocess.Popen] = None
        self._queue: "queue.Queue[Optional[str]]" = queue.Queue()
        self._lock = threading.RLock()
        self._degraded = False
        self._degrade_reason = ""
        self._stderr_tail: List[str] = []
        self._version = ""

    # ---------- 生命周期 ----------
    def _ensure(self) -> None:
        if self._proc and self._proc.poll() is None:
            return
        node = node_binary()
        if not node:
            raise CcmsUnavailable("未找到 node 可执行文件")
        if not os.path.isfile(bridge_path()):
            raise CcmsUnavailable(f"缺少 CCMS 桥接脚本：{bridge_path()}")
        os.makedirs(self.data_dir, exist_ok=True)
        flags = _CREATE_NO_WINDOW if os.name == "nt" else 0
        try:
            self._proc = subprocess.Popen(
                [node, bridge_path(), self.data_dir],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                creationflags=flags,
            )
        except OSError as e:
            raise CcmsUnavailable(f"启动 CCMS 桥接失败：{e}") from e
        self._queue = queue.Queue()
        threading.Thread(target=self._read_stdout, args=(self._proc, self._queue),
                         daemon=True, name="ccms-stdout").start()
        threading.Thread(target=self._read_stderr, args=(self._proc,),
                         daemon=True, name="ccms-stderr").start()
        info = self._rpc("ping", {}, timeout=min(10.0, self.timeout))
        self._version = str(info.get("version") or "")
        self._migrate_once()

    def _migrate_once(self) -> None:
        """首次启用 CCMS 时，把 SQLite 里的历史记忆搬进认知引擎，避免「记忆突然变少」。"""
        marker = os.path.join(self.data_dir, ".migrated-from-sqlite")
        if os.path.exists(marker):
            return
        moved = 0
        try:
            for scope in self.store.list_memory_scopes():
                for m in self.store.list_memories(scope):
                    content = str(m.get("content") or "").strip()
                    if not content:
                        continue
                    try:
                        self._rpc("write", {"scope": scope,
                                            "kind": str(m.get("kind") or "note"),
                                            "content": content})
                        moved += 1
                    except CcmsCallError:
                        continue  # 重复 / 合规拦截：跳过
            with open(marker, "w", encoding="utf-8") as f:
                f.write(str(moved))
            if moved:
                log.info("已把 %d 条历史记忆迁入 CCMS 认知引擎", moved)
        except Exception as e:  # noqa: BLE001
            log.warning("历史记忆迁移到 CCMS 失败（不影响使用）：%s", e)

    @staticmethod
    def _read_stdout(proc: subprocess.Popen, q: "queue.Queue[Optional[str]]") -> None:
        try:
            for line in proc.stdout:  # type: ignore[union-attr]
                q.put(line)
        except (ValueError, OSError):
            pass
        finally:
            q.put(None)

    def _read_stderr(self, proc: subprocess.Popen) -> None:
        try:
            for line in proc.stderr:  # type: ignore[union-attr]
                text = (line or "").strip()
                if text:
                    self._stderr_tail.append(text)
                    del self._stderr_tail[:-20]
                    log.debug("ccms bridge: %s", text)
        except (ValueError, OSError):
            pass

    def close(self) -> None:
        with self._lock:
            proc, self._proc = self._proc, None
            if not proc:
                return
            try:
                payload = json.dumps({"id": 0, "method": "shutdown"}, ensure_ascii=False)
                if proc.stdin:
                    proc.stdin.write(payload + "\n")
                    proc.stdin.flush()
            except (OSError, ValueError):
                pass
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    if stream:
                        stream.close()
                except (OSError, ValueError):
                    pass

    # ---------- RPC ----------
    _seq = 0

    def _rpc(self, method: str, params: Dict[str, Any], timeout: Optional[float] = None) -> Dict[str, Any]:
        proc = self._proc
        if not proc or proc.poll() is not None:
            raise CcmsUnavailable("CCMS 桥接进程未运行")
        type(self)._seq += 1
        req_id = type(self)._seq
        payload = json.dumps({"id": req_id, "method": method, "params": params},
                             ensure_ascii=False)
        try:
            proc.stdin.write(payload + "\n")  # type: ignore[union-attr]
            proc.stdin.flush()                # type: ignore[union-attr]
        except (OSError, ValueError) as e:
            raise CcmsUnavailable(f"写入桥接失败：{e}") from e
        deadline = time.time() + (timeout or self.timeout)
        while True:
            remain = deadline - time.time()
            if remain <= 0:
                raise CcmsUnavailable(f"CCMS 调用超时（{method}）")
            try:
                line = self._queue.get(timeout=remain)
            except queue.Empty:
                raise CcmsUnavailable(f"CCMS 调用超时（{method}）") from None
            if line is None:
                raise CcmsUnavailable(f"CCMS 桥接进程已退出（{method}）")
            try:
                msg = json.loads(line)
            except ValueError:
                continue  # 忽略非协议行
            if msg.get("id") != req_id:
                continue
            if msg.get("ok"):
                return msg.get("result") or {}
            err = msg.get("error") or {}
            raise CcmsCallError(str(err.get("code") or "CCMS_ERROR"),
                                str(err.get("message") or "未知错误"),
                                err.get("details"))

    def call(self, method: str, params: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self._ensure()
            return self._rpc(method, params)

    # ---------- 降级 ----------
    def _degrade(self, reason: str) -> None:
        if not self._degraded:
            log.warning("CCMS 记忆引擎降级为内置实现：%s", reason)
        self._degraded = True
        self._degrade_reason = reason
        try:
            self.close()
        except Exception:  # noqa: BLE001
            pass

    @property
    def degraded(self) -> bool:
        return self._degraded

    # ---------- 本地元数据（引擎不持有 importance） ----------
    def _remember_importance(self, mem_id: str, scope_id: str, importance: float) -> None:
        if not mem_id:
            return
        try:
            self.store.set_memory_meta(mem_id, scope_id, importance)
        except Exception:  # noqa: BLE001
            pass

    def _apply_meta(self, scope_id: str, items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        try:
            meta = self.store.memory_meta_map(scope_id)
        except Exception:  # noqa: BLE001
            return items
        if not meta:
            return items
        for item in items:
            override = meta.get(item.get("id"))
            if override is not None:
                item["importance"] = float(override)
        return items

    # ---------- MemoryService 兼容接口 ----------
    def write(self, scope_id: str, kind: str, content: str,
              importance: float = 0.5, retention: float = 1.0) -> Dict[str, Any]:
        content = " ".join(str(content).split())
        if not content:
            return {"id": "", "scope_id": scope_id, "kind": kind, "content": "",
                    "importance": importance, "engine": "ccms", "rejected": True}
        if self._degraded:
            return self._fallback.write(scope_id, kind, content, importance, retention)
        try:
            res = self.call("write", {"scope": scope_id, "kind": kind, "content": content})
        except CcmsCallError as e:
            # 合规拦截等业务拒绝：认知层不入库，但本地留档，避免用户输入凭空消失
            log.info("CCMS 拒绝写入（%s），降级到本地记忆库：%s", e.code, e.message[:120])
            rec = self._fallback.write(scope_id, kind, content, importance, retention)
            rec["engine"] = "builtin"
            rec["ccmsRejected"] = e.code
            return rec
        except CcmsUnavailable as e:
            self._degrade(str(e))
            return self._fallback.write(scope_id, kind, content, importance, retention)

        mem_id = str(res.get("revision_id") or "")
        duplicate = bool(res.get("duplicate"))
        if importance != 0.5:
            self._remember_importance(mem_id, scope_id, importance)
        record = {
            "id": mem_id,
            "scope_id": scope_id,
            "kind": kind,
            "content": content,
            "importance": float(importance),
            "retention": float(retention),
            "created_at": int(time.time() * 1000),
            "status": res.get("status", ""),
            "engine": "ccms",
            "semantic": False,
        }
        if duplicate:
            record["duplicate"] = True
        return record

    def search(self, scope_id: str, query: str, limit: int = 8) -> List[Dict[str, Any]]:
        if self._degraded:
            return self._fallback.search(scope_id, query, limit)
        try:
            res = self.call("search", {"scope": scope_id, "query": query or "",
                                       "limit": max(1, min(int(limit), 100))})
        except CcmsCallError as e:
            log.info("CCMS 检索失败（%s），使用内置记忆库", e.code)
            return self._fallback.search(scope_id, query, limit)
        except CcmsUnavailable as e:
            self._degrade(str(e))
            return self._fallback.search(scope_id, query, limit)
        items = res.get("memories") or []
        return self._apply_meta(scope_id, items)

    def recall(self, query: str, scopes=None, limit: int = 3,
               min_similarity: float = 0.05) -> List[str]:
        scopes = list(scopes or ["personal"])
        if self._degraded:
            return self._fallback.recall(query, scopes=scopes, limit=limit,
                                         min_similarity=min_similarity)
        try:
            res = self.call("recall", {"scopes": scopes, "query": query or "",
                                       "limit": max(1, min(int(limit), 20))})
        except CcmsCallError:
            return self._fallback.recall(query, scopes=scopes, limit=limit,
                                         min_similarity=min_similarity)
        except CcmsUnavailable as e:
            self._degrade(str(e))
            return self._fallback.recall(query, scopes=scopes, limit=limit,
                                         min_similarity=min_similarity)
        texts = [t for t in (res.get("texts") or []) if isinstance(t, str) and t.strip()]
        return texts[:max(1, int(limit))]

    def recent(self, scope_id: str, limit: int = 1) -> List[Dict[str, Any]]:
        """按时间倒序取最近若干条（供限频判断用）。"""
        if self._degraded:
            return self._fallback.recent(scope_id, limit)
        try:
            res = self.call("recent", {"scope": scope_id, "limit": max(1, min(int(limit), 100))})
        except (CcmsCallError, CcmsUnavailable) as e:
            if isinstance(e, CcmsUnavailable):
                self._degrade(str(e))
            return self._fallback.recent(scope_id, limit)
        return self._apply_meta(scope_id, res.get("memories") or [])

    def update(self, scope_id: str, mem_id: str, content=None, kind=None,
               importance=None) -> Optional[Dict[str, Any]]:
        if self._degraded:
            return self._fallback.update(scope_id, mem_id, content=content, kind=kind,
                                         importance=importance)
        text = None if content is None else str(content).strip()
        if content is not None and not text:
            return None
        try:
            target = mem_id
            if text:
                # 纠错会产生新的修订 id，后续读取要用新 id
                fixed = self.call("correct", {"scope": scope_id, "id": mem_id, "content": text})
                target = str(fixed.get("revision_id") or mem_id)
            if importance is not None:
                self._remember_importance(target, scope_id,
                                          max(0.0, min(1.0, float(importance))))
            res = self.call("get", {"scope": scope_id, "id": target})
        except CcmsCallError as e:
            if e.code in ("CCMS_NOT_FOUND", "CCMS_SCOPE"):
                return None
            log.info("CCMS 修订失败（%s），改用内置记忆库", e.code)
            return self._fallback.update(scope_id, mem_id, content=content, kind=kind,
                                         importance=importance)
        except CcmsUnavailable as e:
            self._degrade(str(e))
            return self._fallback.update(scope_id, mem_id, content=content, kind=kind,
                                         importance=importance)
        mem = res.get("memory")
        if not mem:
            return None
        if importance is not None:
            mem["importance"] = max(0.0, min(1.0, float(importance)))
        return mem

    def forget(self, scope_id: str, mem_id: str) -> bool:
        if self._degraded:
            return self._fallback.forget(scope_id, mem_id)
        try:
            self.call("retract", {"scope": scope_id, "id": mem_id})
            return True
        except CcmsCallError as e:
            if e.code in ("CCMS_NOT_FOUND", "CCMS_SCOPE"):
                return False
            log.info("CCMS 撤回失败（%s），改用内置记忆库", e.code)
            return self._fallback.forget(scope_id, mem_id)
        except CcmsUnavailable as e:
            self._degrade(str(e))
            return self._fallback.forget(scope_id, mem_id)

    # ---------- 引擎状态 ----------
    def status(self, scope_id: str = "personal") -> Dict[str, Any]:
        if self._degraded:
            return {"engine": "builtin", "degraded": True,
                    "reason": self._degrade_reason, "available": is_available()}
        try:
            res = self.call("status", {"scope": scope_id})
        except (CcmsCallError, CcmsUnavailable) as e:
            if isinstance(e, CcmsUnavailable):
                self._degrade(str(e))
            return {"engine": "builtin", "degraded": True, "reason": str(e),
                    "available": is_available()}
        res["degraded"] = False
        return res
