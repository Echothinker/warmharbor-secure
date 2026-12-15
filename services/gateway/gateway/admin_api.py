"""管理台 API：总览 / 任务 / 日志 / 配置 / 运行参数。

安全边界：
- 与其他 /api/* 一样受 GATEWAY_TOKEN 保护；未设置令牌时仅本机/局域网可访问。
- 配置视图绝不返回 api_key，只返回是否已配置。
"""

from __future__ import annotations

import base64
import logging
import os
import platform
import time
import uuid
from urllib.parse import parse_qs

from . import __version__, appearance, logs, providers, runtime, server, util
from .config import ModelConfig, _fill_identity, save_models
from .orchestrator import task_view

log = logging.getLogger("warmharbor.admin")

STARTED_AT = int(time.time() * 1000)


def _file_size(path: str) -> int:
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def _task_rows(app, rows):
    out = []
    for t in rows:
        item = task_view(t)
        chat = app.store.get_chat(t["chat_id"]) or {}
        item["chatTitle"] = chat.get("title", "")
        names = []
        for mid in (t.get("mentions") or []):
            m = next((x for x in app.config.models if x.id == mid), None)
            if m is not None:
                names.append(f"{m.display_work_name()}（{m.work_role()}）")
        item["memberNames"] = names
        out.append(item)
    return out


def _overview(handler, parsed) -> None:
    app = handler.app
    cfg = app.config
    stats = app.store.stats()
    models = [m.public_dict() for m in cfg.models]
    real = sum(1 for m in cfg.models if m.is_real())
    db_path = os.path.join(cfg.data_dir, "warmharbor.db")
    now = int(time.time() * 1000)
    handler.send_json(200, {
        "service": "warmharbor",
        "version": __version__,
        "now": now,
        "startedAt": STARTED_AT,
        "uptimeSeconds": max(0, int((now - STARTED_AT) / 1000)),
        "pid": os.getpid(),
        "platform": platform.platform(),
        "python": platform.python_version(),
        "host": cfg.host,
        "port": cfg.port,
        "lanAddress": util.discover_lan_ip(),
        "dataDir": cfg.data_dir,
        "dbPath": db_path,
        "dbSize": _file_size(db_path),
        "authRequired": bool(cfg.gateway_token),
        "models": {"total": len(cfg.models), "real": real, "mock": len(cfg.models) - real},
        "modelList": models,
        "stats": stats,
        "runtime": app.runtime,
        "log": logs.status(),
        "appearance": appearance.load(cfg.data_dir),
        "lanAccess": f"http://{util.discover_lan_ip()}:{cfg.port}/",
    })


def _tasks(handler, parsed) -> None:
    app = handler.app
    qs = parse_qs(parsed.query)
    scope = (qs.get("scope") or ["recent"])[0]
    limit = int((qs.get("limit") or ["40"])[0] or 40)
    limit = max(1, min(limit, 200))
    if scope == "active":
        rows = app.store.list_active_tasks()
    elif scope == "all":
        rows = app.store.list_tasks(limit=limit)
    else:
        rows = app.store.list_tasks(limit=limit)
    handler.send_json(200, {"tasks": _task_rows(app, rows), "scope": scope})


def _cancel_task(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body() or {}
    task_id = str(body.get("taskId") or "").strip()
    if not task_id:
        handler.send_json(400, {"error": "taskId_required"})
        return
    ok = app.orchestrator.cancel(task_id)
    handler.send_json(200, {"cancelled": ok, "taskId": task_id})


def _get_logs(handler, parsed) -> None:
    qs = parse_qs(parsed.query)
    level = (qs.get("level") or [""])[0] or None
    query = (qs.get("q") or [""])[0]
    try:
        limit = int((qs.get("limit") or ["200"])[0] or 200)
    except ValueError:
        limit = 200
    handler.send_json(200, {
        "logs": logs.snapshot(level=level, limit=limit, query=query),
        "status": logs.status(),
    })


def _clear_logs(handler, parsed) -> None:
    handler.send_json(200, {"cleared": logs.clear()})


def _config(handler, parsed) -> None:
    app = handler.app
    cfg = app.config
    handler.send_json(200, {
        "version": __version__,
        "models": [m.public_dict() for m in cfg.models],
        "providers": providers.public_list(cfg.port),
        "runtime": app.runtime,
        "appearance": appearance.load(cfg.data_dir),
        "paths": {
            "dataDir": cfg.data_dir,
            "mobileDir": cfg.mobile_dir,
            "adminDir": cfg.admin_dir,
            "personasFile": os.path.join(cfg.data_dir, "personas.json"),
            "appearanceFile": os.path.join(cfg.data_dir, "appearance.json"),
            "runtimeFile": os.path.join(cfg.data_dir, "runtime.json"),
        },
        "authRequired": bool(cfg.gateway_token),
        "rateLimit": {
            "perMinute": app.limiter.per_minute,
            "burst": app.limiter.burst,
        },
    })


def _update_config(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body()
    if not isinstance(body, dict):
        handler.send_json(400, {"error": "bad_request"})
        return
    patch = body.get("runtime") if isinstance(body.get("runtime"), dict) else body
    fallback = {
        "logLevel": app.runtime.get("logLevel", "INFO"),
        "rateLimitPerMinute": int(app.limiter.per_minute),
        "rateLimitBurst": int(app.limiter.burst),
    }
    saved = runtime.save(app.config.data_dir, patch, fallback=fallback)
    app.runtime = saved
    app.limiter.per_minute = float(saved["rateLimitPerMinute"])
    app.limiter.burst = float(saved["rateLimitBurst"])
    logs.set_level(saved["logLevel"])
    handler.send_json(200, {"runtime": saved})


_AVATAR_MIME = {"image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp"}
_AVATAR_MAX = 2 * 1024 * 1024


def _clean_avatar(value) -> str:
    """只接受站内头像路径或 http(s) 图片地址，其余丢弃走默认头像。"""
    s = str(value or "").strip()[:300]
    if s.startswith(("/avatars/", "/assets/", "http://", "https://")):
        return s
    return ""


def _upload_avatar(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body()
    if not isinstance(body, dict):
        handler.send_json(400, {"error": "请求格式不正确"})
        return
    data = str(body.get("data") or "")
    if not data.startswith("data:"):
        handler.send_json(400, {"error": "请选择要上传的图片"})
        return
    try:
        head, b64 = data.split(",", 1)
        mime = head[5:].split(";")[0].strip().lower()
    except ValueError:
        handler.send_json(400, {"error": "图片数据格式不正确"})
        return
    ext = _AVATAR_MIME.get(mime)
    if not ext:
        handler.send_json(400, {"error": "仅支持 PNG / JPG / WEBP 图片"})
        return
    try:
        raw = base64.b64decode(b64, validate=True)
    except (ValueError, TypeError):
        handler.send_json(400, {"error": "图片数据无法解析"})
        return
    if len(raw) < 64:
        handler.send_json(400, {"error": "图片内容为空"})
        return
    if len(raw) > _AVATAR_MAX:
        handler.send_json(400, {"error": "图片不能超过 2MB"})
        return
    ok = (raw.startswith(b"\x89PNG") or raw.startswith(b"\xff\xd8\xff")
          or (raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"))
    if not ok:
        handler.send_json(400, {"error": "文件不是有效的图片"})
        return
    folder = os.path.join(app.config.data_dir, "avatars")
    os.makedirs(folder, exist_ok=True)
    name = "av-" + uuid.uuid4().hex[:12] + ext
    full = os.path.join(folder, name)
    tmp = full + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, full)
    log.info("上传头像 %s（%d KB）", name, len(raw) // 1024)
    handler.send_json(200, {"url": "/avatars/" + name, "size": len(raw)})


def _add_model(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body()
    if not isinstance(body, dict):
        handler.send_json(400, {"error": "请求格式不正确"})
        return
    name = str(body.get("name") or "").strip()[:20]
    if not name:
        handler.send_json(400, {"error": "请填写成员名称"})
        return
    provider = str(body.get("provider") or "mock").strip()
    if provider not in providers.PROVIDER_BY_ID:
        handler.send_json(400, {"error": "未知的供应商"})
        return
    api_key = str(body.get("api_key") or "").strip()
    if provider != "mock" and not api_key:
        handler.send_json(400, {"error": "该供应商需要 API Key"})
        return
    try:
        temperature = float(body.get("temperature") or 0.7)
    except (TypeError, ValueError):
        temperature = 0.7
    model = ModelConfig(
        id="u-" + uuid.uuid4().hex[:8],
        name=name,
        persona=str(body.get("persona") or "").strip()[:300],
        provider=provider,
        api_key=api_key,
        model=str(body.get("model") or "").strip()[:80],
        base_url=str(body.get("base_url") or "").strip()[:200],
        work_name=str(body.get("work_name") or "").strip()[:48],
        role=str(body.get("role") or "").strip()[:24],
        avatar=_clean_avatar(body.get("avatar")),
        work_avatar=_clean_avatar(body.get("work_avatar")),
        temperature=min(1.0, max(0.0, temperature)),
    )
    cfg = app.config
    cfg.models.append(model)
    providers.apply_presets(cfg.models, cfg.port)
    _fill_identity(cfg.models)
    save_models(cfg.models)
    app.orchestrator.update_config(cfg)
    log.info("新增成员 %s（%s）", model.name, model.provider)
    handler.send_json(200, {
        "model": model.public_dict(),
        "models": [m.public_dict() for m in cfg.models],
    })


def _delete_model(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body()
    if not isinstance(body, dict):
        handler.send_json(400, {"error": "请求格式不正确"})
        return
    mid = str(body.get("id") or "").strip()
    if not mid:
        handler.send_json(400, {"error": "缺少成员 id"})
        return
    cfg = app.config
    idx = next((i for i, m in enumerate(cfg.models) if m.id == mid), -1)
    if idx < 0:
        handler.send_json(404, {"error": "成员不存在"})
        return
    if len(cfg.models) <= 1:
        handler.send_json(400, {"error": "至少要保留一位岛民"})
        return
    removed = cfg.models.pop(idx)
    providers.apply_presets(cfg.models, cfg.port)
    _fill_identity(cfg.models)
    save_models(cfg.models)
    app.orchestrator.update_config(cfg)
    log.info("删除成员 %s（%s）", removed.name, removed.id)
    handler.send_json(200, {
        "deleted": mid,
        "models": [m.public_dict() for m in cfg.models],
    })


server.register_route("GET", "/api/admin/overview", _overview)
server.register_route("GET", "/api/admin/tasks", _tasks)
server.register_route("POST", "/api/admin/tasks/cancel", _cancel_task)
server.register_route("GET", "/api/admin/logs", _get_logs)
server.register_route("POST", "/api/admin/logs/clear", _clear_logs)
server.register_route("GET", "/api/admin/config", _config)
server.register_route("POST", "/api/admin/config", _update_config)
server.register_route("POST", "/api/admin/models", _add_model)
server.register_route("POST", "/api/admin/models/delete", _delete_model)
server.register_route("POST", "/api/admin/avatar", _upload_avatar)
