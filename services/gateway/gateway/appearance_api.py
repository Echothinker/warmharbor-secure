"""外观偏好 API：主题 / 配色 / 圆角 / 字号 / 密度 / 动画。"""

from __future__ import annotations

from . import appearance, server


def _get(handler, parsed) -> None:
    app = handler.app
    handler.send_json(200, {
        "appearance": appearance.load(app.config.data_dir),
        **appearance.meta(),
    })


def _update(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body()
    if not isinstance(body, dict):
        handler.send_json(400, {"error": "bad_request"})
        return
    patch = body.get("appearance") if isinstance(body.get("appearance"), dict) else body
    saved = appearance.save(app.config.data_dir, patch)
    handler.send_json(200, {"appearance": saved})


server.register_route("GET", "/api/appearance", _get)
server.register_route("POST", "/api/appearance", _update)
