"""外部通道 API：QQ（OneBot）入站/出站、B 站账号同步。"""

from __future__ import annotations

import logging
from urllib.parse import parse_qs

from . import server
from .bilibili import BiliError

log = logging.getLogger("warmharbor.channels")


def _app(handler):
    return handler.app


# ---------- QQ ----------
def _secret_from_headers(handler) -> str:
    """NapCat 的 httpClients.token 是以 `Authorization: Bearer xxx` 发出的，
    同时兼容自定义的 `X-QQ-Secret`。"""
    try:
        direct = handler.headers.get("X-QQ-Secret", "") or handler.headers.get("X-Signature", "")
        if direct:
            return direct.strip()
        auth = handler.headers.get("Authorization", "") or ""
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
    except AttributeError:
        pass
    return ""


def _qq_webhook(handler, parsed) -> None:
    """NapCat / go-cqhttp 的 HTTP 上报入口（免网关 token，但校验自己的 secret）。"""
    app = _app(handler)
    qq = getattr(app, "qq", None)
    if qq is None:
        handler.send_json(503, {"error": "qq_unavailable"})
        return
    if not qq.check_secret(_secret_from_headers(handler)):
        handler.send_json(401, {"error": "bad_qq_secret"})
        return
    body = handler.read_json_body() or {}
    try:
        result = qq.handle_event(body)
    except Exception as e:  # noqa: BLE001
        log.warning("QQ 事件处理异常：%s", e)
        handler.send_json(200, {"ok": False, "error": str(e)[:200]})
        return
    handler.send_json(200, {"ok": True, **result})


def _qq_status(handler, parsed) -> None:
    app = _app(handler)
    qq = getattr(app, "qq", None)
    if qq is None:
        handler.send_json(200, {"enabled": False, "configured": False})
        return
    handler.send_json(200, qq.status())


def _qq_messages(handler, parsed) -> None:
    app = _app(handler)
    qs = parse_qs(parsed.query)
    try:
        limit = int((qs.get("limit") or ["40"])[0] or 40)
    except ValueError:
        limit = 40
    limit = max(1, min(limit, 200))
    scene = (qs.get("scene") or [None])[0]
    conv = (qs.get("conversationId") or [None])[0]
    rows = app.store.list_qq_messages(limit, scene=scene,
                                      conversation_id=conv)
    handler.send_json(200, {"messages": rows})


def _qq_send(handler, parsed) -> None:
    app = _app(handler)
    qq = getattr(app, "qq", None)
    if qq is None:
        handler.send_json(503, {"error": "qq_unavailable"})
        return
    body = handler.read_json_body() or {}
    try:
        item = qq.send_manual(
            str(body.get("scene") or "private"),
            str(body.get("conversationId") or ""),
            str(body.get("text") or ""),
            str(body.get("islanderId") or ""),
        )
    except ValueError as e:
        handler.send_json(400, {"error": str(e)})
        return
    handler.send_json(200, {"message": item})


def _qq_simulate(handler, parsed) -> None:
    """模拟一条入站消息（没接 NapCat 时也能验证整条链路）。"""
    app = _app(handler)
    qq = getattr(app, "qq", None)
    if qq is None:
        handler.send_json(503, {"error": "qq_unavailable"})
        return
    body = handler.read_json_body() or {}
    scene = "group" if str(body.get("scene") or "") == "group" else "private"
    conv = str(body.get("conversationId") or "").strip()
    text = str(body.get("text") or "").strip()
    if not conv or not text:
        handler.send_json(400, {"error": "缺少 conversationId 或 text"})
        return
    self_id = str((qq.cfg or {}).get("selfId") or "0")
    segs = [{"type": "text", "data": {"text": text}}]
    raw = text
    if scene == "group":
        # 管理台模拟的群消息一律视为「@了机器人」，否则默认配置下不会回复
        segs.insert(0, {"type": "at", "data": {"qq": self_id}})
        raw = f"[CQ:at,qq={self_id}] {text}"
    event = {
        "post_type": "message",
        "message_type": scene,
        "group_id": conv if scene == "group" else None,
        "user_id": str(body.get("userId") or conv),
        "message_id": "sim",
        "raw_message": raw,
        "message": segs,
        "self_id": self_id,
        "sender": {"nickname": str(body.get("userName") or "模拟用户")},
    }
    handler.send_json(200, {"ok": True, **qq.handle_event(event)})


# ---------- B 站 ----------
def _bili_status(handler, parsed) -> None:
    app = _app(handler)
    bili = getattr(app, "bili", None)
    handler.send_json(200, bili.status() if bili else {"enabled": False, "configured": False})


def _bili_cookie(handler, parsed) -> None:
    app = _app(handler)
    bili = getattr(app, "bili", None)
    if bili is None:
        handler.send_json(503, {"error": "bilibili_unavailable"})
        return
    body = handler.read_json_body() or {}
    result = bili.set_cookie(str(body.get("cookie") or ""))
    # 顺手校验 cookie 是否有效（失败不影响保存）
    account = None
    if result.get("saved"):
        try:
            account = bili.whoami()
        except BiliError as e:
            result["warning"] = str(e)
    handler.send_json(200, {**result, "account": account, "status": bili.status()})


def _bili_sync(handler, parsed) -> None:
    app = _app(handler)
    bili = getattr(app, "bili", None)
    if bili is None:
        handler.send_json(503, {"error": "bilibili_unavailable"})
        return
    try:
        result = bili.sync()
    except Exception as e:  # noqa: BLE001
        handler.send_json(200, {"ok": False, "reason": str(e)[:200], "added": 0})
        return
    handler.send_json(200, {**result, "status": bili.status()})


server.register_route("POST", "/api/qq/onebot", _qq_webhook)
server.register_route("GET", "/api/qq/status", _qq_status)
server.register_route("GET", "/api/qq/messages", _qq_messages)
server.register_route("POST", "/api/qq/send", _qq_send)
server.register_route("POST", "/api/qq/simulate", _qq_simulate)
server.register_route("GET", "/api/bilibili/status", _bili_status)
server.register_route("POST", "/api/bilibili/cookie", _bili_cookie)
server.register_route("POST", "/api/bilibili/sync", _bili_sync)
