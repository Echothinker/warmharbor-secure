"""公网访问状态与隧道控制 API。"""

from __future__ import annotations

from . import public_access, server


def _status(handler) -> dict:
    cfg = handler.app.config
    st = public_access.status(cfg.port)
    return {
        "lan": st["lan"],
        "public": st["url"],
        "running": st["running"],
        "starting": st["starting"],
        "available": st["available"],
        "provider": st["provider"],
        "error": st["error"],
        "tokenRequired": bool(cfg.gateway_token),
    }


def _admin_net(handler, parsed) -> None:
    handler.send_json(200, _status(handler))


def _admin_net_action(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body() or {}
    action = str(body.get("action") or "").strip()
    if action == "start":
        pre = public_access.status(app.config.port)
        if not pre["available"]:
            handler.send_json(400, {"error": "未安装 cloudflared，请先点击「下载 cloudflared」"})
            return
        token = public_access.ensure_token(app.config)
        st = public_access.start(app.config.port)
        out = _status(handler)
        out["tunnel"] = st
        if token:
            out["token"] = token
        handler.send_json(200, out)
        return
    if action == "stop":
        public_access.stop()
        handler.send_json(200, _status(handler))
        return
    if action == "download":
        try:
            path = public_access.download_binary()
        except Exception as e:  # noqa: BLE001
            handler.send_json(502, {"error": f"下载失败：{e}"})
            return
        out = _status(handler)
        out["binary"] = path
        handler.send_json(200, out)
        return
    if action == "link":
        # 只有已通过认证的调用者才能拿到含令牌链接
        st = public_access.status(app.config.port)
        url = st["url"]
        if not url:
            handler.send_json(400, {"error": "隧道未运行，没有可分享的公网地址"})
            return
        token = app.config.gateway_token or ""
        link = f"{url}/?token={token}#/" if token else f"{url}/#/"
        handler.send_json(200, {"url": url, "link": link, "tokenRequired": bool(token)})
        return
    handler.send_json(400, {"error": "unknown_action"})


def _public_net(handler, parsed) -> None:
    """手机端设置页读取的轻量状态（不含令牌）。"""
    handler.send_json(200, _status(handler))


server.register_route("GET", "/api/net", _public_net)
server.register_route("GET", "/api/admin/net", _admin_net)
server.register_route("POST", "/api/admin/net", _admin_net_action)
