"""聊天、任务、记忆、事件流的 REST/SSE 路由。"""

from __future__ import annotations

import json
import queue
from urllib.parse import parse_qs

from . import auth
from . import server
from .orchestrator import message_view, task_view
from .store import new_id


# ---------- 辅助 ----------
def _app(handler):
    return handler.app


def _parse_chat_subroute(path: str):
    """/api/chats/{id}[/{sub}] 返回 (id, sub)。"""
    parts = path.strip("/").split("/")
    # parts: ["api","chats", id, sub...]
    if len(parts) < 3:
        return None, None
    cid = parts[2]
    sub = parts[3] if len(parts) > 3 else None
    return cid, sub


def _clean_attachments(raw) -> list:
    """只接受站内上传的附件，最多 6 个。"""
    out = []
    if not isinstance(raw, list):
        return out
    for a in raw[:6]:
        if not isinstance(a, dict):
            continue
        url = str(a.get("url") or "").strip()
        if not url.startswith("/uploads/"):
            continue
        try:
            size = int(a.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        out.append({
            "url": url[:300],
            "name": str(a.get("name") or "附件").strip()[:80] or "附件",
            "size": max(0, size),
            "mime": str(a.get("mime") or "")[:80],
            "kind": str(a.get("kind") or "file")[:10],
        })
    return out


def _chat_public(chat: dict) -> dict:
    meta = chat.get("meta") or {}
    if not isinstance(meta, dict):
        meta = {}
    return {
        "id": chat["id"],
        "title": chat["title"],
        "scopeId": chat["scope_id"],
        "type": chat.get("type", "group"),
        "memberIds": meta.get("memberIds") or [],
        "createdAt": chat["created_at"],
        "updatedAt": chat["updated_at"],
    }


# ---------- chats ----------
def _list_chats(handler, parsed) -> None:
    app = _app(handler)
    chats = []
    for c in app.store.list_chats():
        pub = _chat_public(c)
        last = app.store.last_message(c["id"])
        if last:
            pub["lastMessage"] = {
                "content": last.get("content", ""),
                "kind": last.get("kind", "text"),
                "senderName": last.get("author_name", ""),
                "createdAt": last.get("created_at", 0),
            }
        chats.append(pub)
    handler.send_json(200, {"chats": chats})


def _create_chat(handler, parsed) -> None:
    app = _app(handler)
    body = handler.read_json_body()
    if not isinstance(body, dict):
        handler.send_json(400, {"error": "bad_request"})
        return
    title = str(body.get("title") or "群聊").strip()[:60]
    member_ids = body.get("memberIds") or []
    if not isinstance(member_ids, list):
        member_ids = []
    chat_id = new_id("chat_")
    # 群聊 scope 默认为自身 chat_id；若客户端传 scopeId 必须已授权
    scope_id = body.get("scopeId") or chat_id
    if scope_id != chat_id and not auth.authorize_scope(handler, app.store, scope_id):
        return
    meta = {"memberIds": [str(m) for m in member_ids]}
    chat_type = "direct" if str(body.get("type") or "").strip() == "direct" else "group"
    chat = app.store.create_chat(chat_id, title, scope_id, chat_type, meta)
    app.events.publish(chat_id, "chat.created", _chat_public(chat))
    handler.send_json(200, {"chat": _chat_public(chat)})


def _chat_detail(handler, parsed) -> None:
    app = _app(handler)
    cid, sub = _parse_chat_subroute(parsed.path)
    if not cid:
        handler.send_json(404, {"error": "not_found"})
        return
    chat = app.store.get_chat(cid)
    if not chat:
        handler.send_json(404, {"error": "chat_not_found"})
        return
    if sub == "messages" or sub is None:
        msgs = [message_view(m) for m in app.store.list_messages(cid)]
        active = app.store.active_task_for_chat(cid)
        resp = {"chat": _chat_public(chat), "messages": msgs}
        if active:
            resp["activeTask"] = task_view(active)
        handler.send_json(200, resp)
        return
    if sub == "verify":
        handler.send_json(200, app.store.verify_messages(cid))
        return
    handler.send_json(404, {"error": "not_found"})


def _post_chat_sub(handler, parsed) -> None:
    app = _app(handler)
    cid, sub = _parse_chat_subroute(parsed.path)
    chat = app.store.get_chat(cid) if cid else None
    if not chat:
        handler.send_json(404, {"error": "chat_not_found"})
        return
    body = handler.read_json_body() or {}
    if sub == "messages":
        content = str(body.get("content") or "").strip()
        attachments = _clean_attachments(body.get("attachments"))
        mentions = body.get("mentions") or []
        if not isinstance(mentions, list):
            mentions = []
        mentions = [str(m) for m in mentions if str(m).strip()]
        if not content and not attachments:
            handler.send_json(400, {"error": "empty_content"})
            return
        msg = app.orchestrator.submit_user_message(cid, content, mentions, attachments)
        handler.send_json(200, {"message": message_view(msg)})
        return
    if sub == "cancel":
        ok = app.orchestrator.cancel_chat(cid)
        handler.send_json(200, {"cancelled": ok})
        return
    if sub == "interrupt":
        # 取消当前活跃任务，再发送新消息（置顶）
        app.orchestrator.cancel_chat(cid)
        content = str(body.get("content") or "").strip()
        attachments = _clean_attachments(body.get("attachments"))
        mentions = body.get("mentions") or []
        if not isinstance(mentions, list):
            mentions = []
        mentions = [str(m) for m in mentions if str(m).strip()]
        msg = (app.orchestrator.submit_user_message(cid, content, mentions, attachments)
               if content or attachments else None)
        handler.send_json(200, {"message": message_view(msg) if msg else None, "interrupted": True})
        return
    if sub == "rename":
        title = str(body.get("title") or "").strip()[:60]
        if not title:
            handler.send_json(400, {"error": "empty_title"})
            return
        ok = app.store.rename_chat(cid, title)
        if ok:
            app.events.publish(cid, "chat.updated", {"id": cid, "title": title})
        handler.send_json(200, {"renamed": ok, "title": title})
        return
    if sub == "delete":
        app.orchestrator.cancel_chat(cid)
        deleted = app.store.delete_chat(cid)
        if deleted:
            app.events.publish(None, "chat.deleted", {"id": cid})
        handler.send_json(200, {"deleted": bool(deleted), "id": cid})
        return
    handler.send_json(404, {"error": "not_found"})


# ---------- 单条消息管理 ----------
def _delete_message(handler, parsed) -> None:
    app = _app(handler)
    body = handler.read_json_body() or {}
    mid = str(body.get("id") or "").strip()
    msg = app.store.get_message(mid) if mid else None
    if not msg:
        handler.send_json(404, {"error": "message_not_found", "id": mid})
        return
    ok = app.store.delete_message(mid)
    if ok:
        app.events.publish(msg["chat_id"], "message.deleted", {"id": mid, "chatId": msg["chat_id"]})
    handler.send_json(200, {"deleted": ok, "id": mid})


def _forward_message(handler, parsed) -> None:
    app = _app(handler)
    body = handler.read_json_body() or {}
    mid = str(body.get("id") or "").strip()
    target = str(body.get("chatId") or "").strip()
    src = app.store.get_message(mid) if mid else None
    chat = app.store.get_chat(target) if target else None
    if not src:
        handler.send_json(404, {"error": "message_not_found", "id": mid})
        return
    if not chat:
        handler.send_json(404, {"error": "chat_not_found", "chatId": target})
        return
    src_chat = app.store.get_chat(src["chat_id"]) or {}
    meta = {"forwardedFrom": {
        "chatTitle": src_chat.get("title", ""),
        "authorName": src.get("author_name", ""),
        "messageId": src["id"],
    }}
    atts = (src.get("meta") or {}).get("attachments") or []
    if atts:
        meta["attachments"] = atts
    msg = app.store.add_message(
        new_id("msg_"), target, "user", "text", src["content"],
        author_id="user", author_name="我", meta=meta,
    )
    app.events.publish(target, "message.created", message_view(msg))
    handler.send_json(200, {"message": message_view(msg)})


# ---------- memories ----------
def _search_memories(handler, parsed) -> None:
    app = _app(handler)
    qs = parse_qs(parsed.query)
    scope_id = (qs.get("scopeId") or ["personal"])[0]
    q = (qs.get("q") or [""])[0]
    if not auth.authorize_scope(handler, app.store, scope_id):
        return
    try:
        limit = int((qs.get("limit") or ["20"])[0] or 20)
    except ValueError:
        limit = 20
    results = app.memory.search(scope_id, q)[:max(1, min(limit, 100))]
    handler.send_json(200, {"memories": results, "semantic": False, "scopeId": scope_id})


def _write_memory(handler, parsed) -> None:
    app = _app(handler)
    body = handler.read_json_body() or {}
    scope_id = str(body.get("scopeId") or "personal")
    if not auth.authorize_scope(handler, app.store, scope_id):
        return
    kind = str(body.get("kind") or "note")
    content = str(body.get("content") or "").strip()
    if not content:
        handler.send_json(400, {"error": "empty_content"})
        return
    importance = float(body.get("importance", 0.5))
    mem = app.memory.write(scope_id, kind, content, importance=importance)
    app.events.publish(scope_id if scope_id != "personal" else None, "memory.created",
                       {"id": mem["id"], "kind": kind, "scopeId": scope_id})
    handler.send_json(200, {"memory": {"id": mem["id"], "kind": kind, "scopeId": scope_id},
                            "duplicate": bool(mem.get("duplicate"))})


def _update_memory(handler, parsed) -> None:
    app = _app(handler)
    body = handler.read_json_body() or {}
    mem_id = str(body.get("id") or "").strip()
    scope_id = str(body.get("scopeId") or "personal")
    if not mem_id:
        handler.send_json(400, {"error": "id_required"})
        return
    if not auth.authorize_scope(handler, app.store, scope_id):
        return
    updated = app.memory.update(
        scope_id, mem_id,
        content=body.get("content") if "content" in body else None,
        kind=body.get("kind") if "kind" in body else None,
        importance=body.get("importance") if "importance" in body else None,
    )
    if not updated:
        handler.send_json(404, {"error": "memory_not_found", "id": mem_id})
        return
    app.events.publish(scope_id if scope_id != "personal" else None, "memory.updated",
                       {"id": mem_id, "scopeId": scope_id})
    handler.send_json(200, {"memory": {k: v for k, v in updated.items() if k != "vector"}})


def _delete_memory(handler, parsed) -> None:
    app = _app(handler)
    body = handler.read_json_body() or {}
    mem_id = str(body.get("id") or "").strip()
    scope_id = str(body.get("scopeId") or "personal")
    if not mem_id:
        handler.send_json(400, {"error": "id_required"})
        return
    if not auth.authorize_scope(handler, app.store, scope_id):
        return
    ok = app.memory.forget(scope_id, mem_id)
    if ok:
        app.events.publish(scope_id if scope_id != "personal" else None, "memory.deleted",
                           {"id": mem_id, "scopeId": scope_id})
    handler.send_json(200, {"deleted": ok, "id": mem_id})


# ---------- SSE ----------
def _sse(handler, parsed) -> None:
    app = _app(handler)
    qs = parse_qs(parsed.query)
    chat_id = (qs.get("chatId") or [None])[0]
    after = int((qs.get("after") or ["0"])[0] or 0)
    once = (qs.get("once") or ["0"])[0] == "1"

    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
    handler.send_header("Cache-Control", "no-cache")
    handler.send_header("Connection", "keep-alive")
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.end_headers()
    try:
        # 建议浏览器 3 秒后重连（客户端另有退避重连逻辑）
        handler.wfile.write(b"retry: 3000\n\n")
        handler.wfile.flush()
    except OSError:
        return

    def _send(eid, etype, data) -> bool:
        try:
            # 统一包成 {id,type,data}，前端用 onmessage 解析；不带 event: 行
            payload = (f"id: {eid}\n"
                       f"data: {json.dumps({'id': eid, 'type': etype, 'data': data}, ensure_ascii=False)}\n\n")
            handler.wfile.write(payload.encode("utf-8"))
            handler.wfile.flush()
            return True
        except OSError:
            return False

    # 补发游标之后的历史事件
    for ev in app.store.list_events_after(chat_id, after):
        if not _send(ev["id"], ev["type"], ev["data"]):
            return
    if once:
        handler.close_connection = True
        return

    sub = app.events.subscribe(chat_id)
    try:
        while True:
            try:
                eid, etype, data = sub.get(timeout=25)
            except queue.Empty:
                if not _send(0, "heartbeat", {}):
                    break
                continue
            if not _send(eid, etype, data):
                break
    finally:
        app.events.unsubscribe(chat_id, sub)


# ---------- 注册 ----------
server.register_route("GET", "/api/chats", _list_chats)
server.register_route("POST", "/api/chats", _create_chat)
server.register_route("POST", "/api/messages/delete", _delete_message)
server.register_route("POST", "/api/messages/forward", _forward_message)
server.register_route("GET", "/api/chats/*", _chat_detail)
server.register_route("POST", "/api/chats/*", _post_chat_sub)
server.register_route("GET", "/api/memories", _search_memories)
server.register_route("POST", "/api/memories", _write_memory)
server.register_route("POST", "/api/memories/update", _update_memory)
server.register_route("POST", "/api/memories/delete", _delete_memory)
server.register_route("GET", "/api/events", _sse)
