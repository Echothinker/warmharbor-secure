"""视频浏览记录 API：记录、列出、清空（仅本机，供站内继续观看）。"""

from __future__ import annotations

from . import server
from .store import new_id


def _list(handler, parsed) -> None:
    app = handler.app
    handler.send_json(200, {"items": app.store.list_video_history(60)})


def _add(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body() or {}
    url = str(body.get("url") or "").strip()
    if not url:
        handler.send_json(400, {"error": "invalid_url"})
        return
    item = app.store.add_video_history(
        new_id("vh_"),
        str(body.get("platform") or "")[:40],
        str(body.get("title") or "未命名视频")[:200],
        str(body.get("cover") or "")[:500],
        url[:1000],
        str(body.get("author") or "")[:100],
    )
    handler.send_json(200, {"item": item})


def _clear(handler, parsed) -> None:
    app = handler.app
    handler.send_json(200, {"cleared": app.store.clear_video_history()})


server.register_route("GET", "/api/video/history", _list)
server.register_route("POST", "/api/video/history", _add)
server.register_route("POST", "/api/video/history/clear", _clear)
