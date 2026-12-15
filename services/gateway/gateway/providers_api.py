"""模型供应商能力查询：前端设置页展示可接入的官方接口。"""

from __future__ import annotations

from . import server
from .providers import public_list


def _list_providers(handler, parsed) -> None:
    app = handler.app
    port = app.config.port if app is not None else 8787
    handler.send_json(200, {"providers": public_list(port)})


server.register_route("GET", "/api/providers", _list_providers)
