"""模型列表 API：返回不含密钥的公开视图。"""

from __future__ import annotations

from . import server
from .config import load_config


def _list_models(handler, parsed) -> None:
    cfg = handler.config or load_config()
    handler.send_json(200, {
        "models": [m.public_dict() for m in cfg.models],
        "anyRealConfigured": cfg.any_real_model(),
    })


server.register_route("GET", "/api/models", _list_models)
