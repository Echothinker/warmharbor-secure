"""人物设置 API：查看 / 修改成员姓名与人格提示词，立即生效。"""

from __future__ import annotations

from . import server
from .personas_store import (MAX_NAME_CHARS, MAX_PERSONA_CHARS,
                             load_overrides, save_overrides)


def _list(handler, parsed) -> None:
    app = handler.app
    p_defaults = getattr(app, "persona_defaults", {})
    n_defaults = getattr(app, "name_defaults", {})
    personas = []
    for m in app.config.models:
        personas.append({
            "id": m.id,
            "name": m.name,
            "defaultName": n_defaults.get(m.id, m.name),
            "persona": m.persona,
            "defaultPersona": p_defaults.get(m.id, m.persona),
            "provider": m.provider,
            "adapter": m.adapter,
            "model": m.model,
            "avatar": m.avatar,
            "workAvatar": m.work_avatar,
            "workName": m.display_work_name(),
            "role": m.work_role(),
            "isMock": not m.is_real(),
        })
    handler.send_json(200, {
        "personas": personas,
        "anyRealConfigured": app.config.any_real_model(),
    })


def _update(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body() or {}
    model_id = str(body.get("modelId") or "").strip()
    model = next((m for m in app.config.models if m.id == model_id), None)
    if model is None:
        handler.send_json(404, {"error": "model_not_found", "modelId": model_id})
        return

    has_persona = "persona" in body
    has_name = "name" in body
    persona = str(body.get("persona") or "").strip()[:MAX_PERSONA_CHARS]
    name = str(body.get("name") or "").strip()[:MAX_NAME_CHARS]

    overrides = load_overrides(app.config.data_dir)
    entry = overrides.get(model_id, {})
    p_defaults = getattr(app, "persona_defaults", {})
    n_defaults = getattr(app, "name_defaults", {})

    if has_persona:
        if persona:
            entry["persona"] = persona
            model.persona = persona
        else:  # 空内容视为恢复默认人格
            entry.pop("persona", None)
            model.persona = p_defaults.get(model_id, model.persona)
    if has_name:
        if name:
            entry["name"] = name
            model.name = name
        else:  # 空姓名视为恢复默认
            entry.pop("name", None)
            model.name = n_defaults.get(model_id, model.name)

    if entry:
        overrides[model_id] = entry
    else:
        overrides.pop(model_id, None)
    save_overrides(app.config.data_dir, overrides)
    # 编排器共享同一 Config 对象，但显式刷新以兼容未来替换实现
    app.orchestrator.update_config(app.config)
    handler.send_json(200, {
        "modelId": model.id,
        "name": model.name,
        "persona": model.persona,
        "avatar": model.avatar,
        "workAvatar": model.work_avatar,
        "workName": model.display_work_name(),
        "role": model.work_role(),
        "isMock": not model.is_real(),
    })


server.register_route("GET", "/api/personas", _list)
server.register_route("POST", "/api/personas", _update)
