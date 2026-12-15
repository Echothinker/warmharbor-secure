"""多模型编排器：任务状态机、圆桌讨论、汇总、取消（条件 UPDATE 防竞态）、重启恢复。"""

from __future__ import annotations

import logging
import threading
import time
from typing import List, Optional

from .adapters.registry import get_adapter
from .config import Config, ModelConfig
from .events import EventBus
from .store import Store, new_id

log = logging.getLogger("warmharbor.orchestrator")


def message_view(m: dict) -> dict:
    return {
        "id": m["id"],
        "chatId": m["chat_id"],
        "role": m["role"],
        "kind": m.get("kind", "text"),
        "content": m["content"],
        "authorId": m.get("author_id", ""),
        "authorName": m.get("author_name", ""),
        "taskId": m.get("task_id", ""),
        "createdAt": m["created_at"],
        "meta": m.get("meta", {}) or {},
        "checksum": m.get("checksum", ""),
    }


def task_view(t: dict) -> dict:
    return {
        "id": t["id"],
        "chatId": t["chat_id"],
        "status": t["status"],
        "type": t["type"],
        "mentions": t.get("mentions", []),
        "currentIndex": t.get("current_index", 0),
        "resultCount": t.get("result_count", 0),
        "error": t.get("error"),
        "createdAt": t["created_at"],
        "updatedAt": t["updated_at"],
    }


HISTORY_LIMIT = 20
SUMMARY_MAX_CHARS = 2000


class Orchestrator:
    def __init__(self, store: Store, events: EventBus, config: Config, memory=None):
        self.store = store
        self.events = events
        self.config = config
        self.memory = memory
        self._wake = threading.Event()
        self._running = True
        self._recover_interrupted()
        self._worker = threading.Thread(target=self._worker_loop, daemon=True,
                                        name="warmharbor-worker")
        self._worker.start()

    def shutdown(self, timeout: float = 8.0) -> bool:
        """停止 worker 并等待其在途任务收尾；返回后台线程是否已退出。"""
        self._running = False
        self._wake.set()
        if self._worker.is_alive():
            self._worker.join(timeout=timeout)
        return not self._worker.is_alive()

    # ---------- 配置热更新 ----------
    def update_config(self, config: Config) -> None:
        self.config = config

    def _model_by_id(self, mid: str) -> Optional[ModelConfig]:
        for m in self.config.models:
            if m.id == mid:
                return m
        return None

    # ---------- 重启恢复 ----------
    def _recover_interrupted(self) -> None:
        """进程重启时，running 任务已中断，重置为 queued 重新入队。"""
        for t in self.store.list_active_tasks():
            if t["status"] == "running":
                self.store.set_task_status(t["id"], "queued")

    # ---------- 对外 API ----------
    def submit_user_message(self, chat_id: str, content: str,
                            mentions: Optional[List[str]] = None,
                            attachments: Optional[List[dict]] = None) -> dict:
        atts = attachments or []
        msg = self.store.add_message(
            new_id("msg_"), chat_id, "user", "text", content,
            author_id="user", author_name="我",
            meta={"attachments": atts} if atts else None,
        )
        self.events.publish(chat_id, "message.created", message_view(msg))
        mentions = mentions or []
        self._remember_user_message(chat_id, content, mentions)
        if mentions:
            task_type = "roundtable" if len(mentions) > 1 else "direct"
            task = self.store.create_task(new_id("task_"), chat_id, task_type, mentions)
            self.events.publish(chat_id, "task.created", task_view(task))
            self._wake.set()
        return msg

    def _remember_user_message(self, chat_id: str, content: str,
                               mentions: Optional[List[str]]) -> None:
        """私聊/圆桌消息按岛民作用域沉淀关键记忆（限频去重）。"""
        if not self.memory or not content:
            return
        scope = self.store.chat_scope(chat_id) or ""
        targets: List[str] = []
        if scope.startswith("direct_"):
            mid = scope[len("direct_"):]
            if mid:
                targets.append(mid)
        else:
            for mid in mentions or []:
                if mid and mid not in targets:
                    targets.append(mid)
        if not targets:
            return
        now = int(time.time() * 1000)
        text = content.strip()[:140]
        for mid in targets:
            mem_scope = f"islander:{mid}"
            try:
                # 走记忆服务抽象，CCMS / 内置引擎都能给出「最近一条」的时间
                latest = self.memory.recent(mem_scope, limit=1)
                last_ts = max((int(m.get("created_at") or 0) for m in latest), default=0)
                if last_ts and now - last_ts < 45000:
                    continue  # 限频：每岛民 45 秒最多沉淀一条，避免刷屏
                self.memory.write(mem_scope, "chat", text, importance=0.55)
            except Exception:  # noqa: BLE001
                pass

    def cancel(self, task_id: str) -> bool:
        ok = self.store.set_task_status(task_id, "cancelled",
                                         expected_from=("queued", "running"))
        if ok:
            task = self.store.get_task(task_id)
            if task:
                self.events.publish(task["chat_id"], "task.updated", task_view(task))
        return ok

    def cancel_chat(self, chat_id: str) -> bool:
        task = self.store.active_task_for_chat(chat_id)
        if not task:
            return False
        return self.cancel(task["id"])

    # ---------- worker ----------
    def _worker_loop(self) -> None:
        while self._running:
            processed = False
            try:
                for t in self.store.list_active_tasks():
                    if not self._running:
                        return
                    if t["status"] == "queued":
                        self._run_task(t["id"])
                        processed = True
                        break
            except Exception as e:  # noqa: BLE001
                # 关停时数据库可能已关闭：安静退出，不刷异常堆栈
                if not self._running or self.store.closed:
                    return
                log.exception("worker 轮询异常：%s", e)
            if not processed:
                self._wake.wait(timeout=2.0)
                self._wake.clear()

    def _run_task(self, task_id: str) -> None:
        # 条件 claim：queued -> running；若被 cancel 抢占则 rowcount=0，直接放弃
        if not self.store.claim_task(task_id):
            return
        task = self.store.get_task(task_id)
        if not task:
            return
        log.info("任务开始：%s（%s，%d 位成员）", task_id, task["type"], len(task.get("mentions") or []))
        self.events.publish(task["chat_id"], "task.updated", task_view(task))

        history = self._build_history(task["chat_id"])
        any_ok = False
        for mid in task["mentions"]:
            cur = self.store.get_task(task_id)
            if not cur or cur["status"] != "running":
                return  # 已取消：丢弃后续与迟到结果
            model = self._model_by_id(mid)
            if not model:
                self._write_contribution(task, None, f"[未知模型: {mid}]")
                self.store.bump_task_progress(task_id)
                continue
            adapter = get_adapter(model.adapter)
            msgs = self._compose_messages(history, model, task["chat_id"],
                                          mode=task["type"])
            try:
                text = adapter.generate(msgs, model)
                any_ok = True
            except Exception as e:  # noqa: BLE001
                text = f"[模型调用失败] {e}"
                self.store.set_task_error(task_id, str(e)[:300])
                log.warning("模型调用失败：%s / %s: %s", task_id, model.id, e)
            self._write_contribution(task, model, text)
            self.store.bump_task_progress(task_id)

        # 汇总前再次校验未被取消
        cur = self.store.get_task(task_id)
        if not cur or cur["status"] != "running":
            return  # 取消：丢弃汇总（迟到结果丢弃）
        if task["type"] == "roundtable" and cur["result_count"] > 0:
            self._write_summary(task)
        if not any_ok and task["type"] == "direct":
            self.store.set_task_status(task_id, "failed", expected_from=("running",))
        else:
            self.store.set_task_status(task_id, "completed", expected_from=("running",))
        final = self.store.get_task(task_id)
        if final:
            log.info("任务结束：%s -> %s（%d 条结果）", task_id, final["status"], final["result_count"])
            self.events.publish(final["chat_id"], "task.updated", task_view(final))

    # ---------- 消息构造 ----------
    def _build_history(self, chat_id: str) -> List[dict]:
        msgs = self.store.list_messages(chat_id, limit=HISTORY_LIMIT)
        out = []
        for m in msgs:
            role = m["role"]
            if role not in ("system", "user", "assistant"):
                continue
            if m.get("kind") in ("summary",):
                role = "assistant"
            content = m["content"]
            atts = (m.get("meta") or {}).get("attachments") or []
            if atts:
                labels = "、".join(
                    f"{a.get('kind', '文件')}「{a.get('name', '')}」"
                    for a in atts if isinstance(a, dict))
                if labels:
                    content = (content + "\n" if content else "") + f"[附件：{labels}]"
            out.append({"role": role, "content": content})
        return out

    def _memory_context(self, chat_id: Optional[str], history: List[dict]) -> str:
        """按最近一条用户消息检索相关记忆，拼成可注入的系统提示。

        未配置 MemoryService 或没有相关记忆时返回空串。
        """
        if self.memory is None:
            return ""
        latest = ""
        for m in reversed(history):
            if m.get("role") == "user" and m.get("content"):
                latest = str(m["content"])
                break
        if not latest:
            return ""
        scopes = ["personal"]
        scope_id = self.store.chat_scope(chat_id) if chat_id else None
        if scope_id and scope_id not in scopes:
            scopes.append(scope_id)
        try:
            recalled = self.memory.recall(latest, scopes=scopes, limit=3, min_similarity=0.05)
        except Exception as e:  # noqa: BLE001
            log.warning("记忆召回失败：%s", e)
            return ""
        if not recalled:
            return ""
        lines = "\n".join(f"- {item}" for item in recalled)
        return ("\n以下是岛民相关的记忆片段，合适时可以自然提起，不要生硬罗列：\n" + lines)

    def _compose_messages(self, history: List[dict], model: ModelConfig,
                          chat_id: Optional[str] = None,
                          mode: str = "direct") -> List[dict]:
        """两套身份：
        - direct：一对一私聊，使用用户注入的姓名与人格；
        - roundtable：项目圆桌，使用真实模型身份与职责，不叠加私聊人格。
        """
        if mode == "roundtable":
            sys = (f"你是「{model.display_work_name()}」，在暖屿项目圆桌中负责"
                   f"「{model.work_role()}」。\n"
                   "请从你的职责出发，给出具体、可执行的建议；必要时指出风险与下一步。"
                   "这是项目协作，不要使用私聊人格设定。")
        else:
            sys = f"你是「{model.name}」，正在和岛民一对一聊天。"
            if model.persona:
                sys += f"\n你的人格：{model.persona}。"
            sys += self._memory_context(chat_id, history)
        result = [{"role": "system", "content": sys}]
        result.extend(history[-12:])
        return result

    # ---------- 写入贡献与汇总 ----------
    def _write_contribution(self, task: dict, model: Optional[ModelConfig], text: str) -> None:
        is_work = task["type"] == "roundtable"
        author_name = (model.display_work_name() if is_work else model.name) if model else "系统"
        msg = self.store.add_message(
            new_id("msg_"), task["chat_id"], "assistant", "contribution", text,
            author_id=(model.id if model else ""),
            author_name=author_name,
            task_id=task["id"],
            meta={"isMock": bool(model and model.adapter == "mock"),
                  "modelId": (model.id if model else ""),
                  "workName": (model.display_work_name() if model else ""),
                  "role": (model.work_role() if model else ""),
                  "mode": task["type"]},
        )
        self.events.publish(task["chat_id"], "message.created", message_view(msg))

    def _write_summary(self, task: dict) -> None:
        rows = self.store.list_messages(task["chat_id"], limit=50)
        contribs = [m for m in rows if m.get("task_id") == task["id"] and m.get("kind") == "contribution"]
        blob = "\n".join(f"{m.get('author_name','')}: {m['content']}" for m in contribs)[:SUMMARY_MAX_CHARS]
        summarizer = self._model_by_id(task["mentions"][0]) if task["mentions"] else None
        if summarizer and summarizer.is_real():
            adapter = get_adapter(summarizer.adapter)
            msgs = [
                {"role": "system", "content": "请用中文简洁汇总以下多位成员的讨论要点，输出不超过 200 字。"},
                {"role": "user", "content": blob},
            ]
            try:
                text = adapter.generate(msgs, summarizer)
            except Exception as e:  # noqa: BLE001
                text = f"[汇总失败] {e}"
            is_mock = False
        else:
            text = (f"【演示汇总】基于 {len(contribs)} 条讨论的要点（演示模式）：\n"
                    + "\n".join(f"• {m.get('author_name','')}：{m['content'][:40]}" for m in contribs[:5]))
            is_mock = True
        msg = self.store.add_message(
            new_id("msg_"), task["chat_id"], "assistant", "summary", text,
            author_id="summary", author_name="汇总", task_id=task["id"],
            meta={"isMock": is_mock},
        )
        self.events.publish(task["chat_id"], "message.created", message_view(msg))
