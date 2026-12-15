"""暖屿生活公开 API：岛民状态 / 行迹 / 导览地图 / 明信片墙。"""
from __future__ import annotations

import time
from urllib.parse import parse_qs

from . import server
from .config import image_public
from .gen import activity_view, location_name, postcard_view, state_view
from .store import new_id


def _app(handler):
    return handler.app


def _model_exists(app, model_id: str) -> bool:
    return any(m.id == model_id for m in app.config.models)


def _clock(app) -> dict:
    return app.life.clock_info()


# ---------- 岛民状态 ----------
def _islanders_states(handler, parsed) -> None:
    app = _app(handler)
    snap = app.life.all_states()
    handler.send_json(200, {
        "clock": snap["clock"],
        "states": [state_view(app.config, s) for s in snap["states"].values()],
    })


def _islander_sub(handler, parsed) -> None:
    app = _app(handler)
    parts = parsed.path.strip("/").split("/")  # api/islanders/<id>[/<sub>]
    if len(parts) < 3:
        handler.send_json(404, {"error": "not_found"})
        return
    mid = parts[2]
    sub = parts[3] if len(parts) > 3 else "whereabouts"
    if not _model_exists(app, mid):
        handler.send_json(404, {"error": "model_not_found", "modelId": mid})
        return
    qs = parse_qs(parsed.query)
    if sub == "whereabouts":
        try:
            limit = int((qs.get("limit") or ["40"])[0] or 40)
        except ValueError:
            limit = 40
        limit = max(1, min(limit, 200))
        acts = app.store.list_activities(mid, limit=limit)
        st = app.store.get_state(mid) or app.life.tick(mid) or {}
        handler.send_json(200, {
            "state": state_view(app.config, st),
            "activities": [activity_view(app.config, a) for a in acts],
            "clock": _clock(app),
        })
        return
    if sub == "memories":
        try:
            limit = int((qs.get("limit") or ["20"])[0] or 20)
        except ValueError:
            limit = 20
        limit = max(1, min(limit, 100))
        mems = app.memory.search(f"islander:{mid}", "", limit=limit)
        handler.send_json(200, {
            "memories": mems,
            "scopeId": f"islander:{mid}",
            "engine": getattr(app.memory, "engine", "builtin"),
        })
        return
    handler.send_json(404, {"error": "not_found", "sub": sub})


# ---------- 记忆引擎状态 ----------
def _memory_status(handler, parsed) -> None:
    app = _app(handler)
    qs = parse_qs(parsed.query)
    scope = (qs.get("scopeId") or ["personal"])[0]
    status = getattr(app.memory, "status", None)
    if not callable(status):
        handler.send_json(200, {
            "engine": getattr(app.memory, "engine", "builtin"),
            "available": False,
            "degraded": False,
        })
        return
    try:
        info = status(scope)
    except Exception as e:  # noqa: BLE001
        handler.send_json(200, {"engine": "builtin", "degraded": True, "reason": str(e)})
        return
    handler.send_json(200, info)


# ---------- 导览地图 ----------
def _atlas(handler, parsed) -> None:
    app = _app(handler)
    snap = app.life.all_states()
    positions = []
    for m in app.config.models:
        st = snap["states"].get(m.id) or {}
        positions.append({
            "modelId": m.id,
            "modelName": m.name,
            "avatar": m.avatar,
            "location": st.get("location", ""),
            "locationName": location_name(app.config, st.get("location", "")),
            "activity": st.get("activity", ""),
        })
    handler.send_json(200, {
        "locations": app.config.locations,
        "positions": positions,
        "clock": snap["clock"],
    })


def _islands_config(handler, parsed) -> None:
    app = _app(handler)
    handler.send_json(200, {
        "locations": app.config.locations,
        "life": app.config.life,
        "image": image_public(app.config.image),
    })


# ---------- 明信片 ----------
def _list_postcards(handler, parsed) -> None:
    app = _app(handler)
    qs = parse_qs(parsed.query)
    mid = (qs.get("modelId") or [None])[0]
    try:
        limit = int((qs.get("limit") or ["60"])[0] or 60)
    except ValueError:
        limit = 60
    limit = max(1, min(limit, 200))
    rows = app.store.list_postcards(mid, limit=limit)
    handler.send_json(200, {
        "postcards": [postcard_view(app.config, r) for r in rows],
    })


def _get_postcard(handler, parsed) -> None:
    app = _app(handler)
    parts = parsed.path.strip("/").split("/")  # api/postcards/<id>
    if len(parts) < 3:
        handler.send_json(404, {"error": "not_found"})
        return
    pc_id = parts[2]
    row = app.store.get_postcard(pc_id)
    if not row:
        handler.send_json(404, {"error": "postcard_not_found", "id": pc_id})
        return
    app.store.mark_postcard_read(pc_id)
    row = app.store.get_postcard(pc_id) or row
    handler.send_json(200, {"postcard": postcard_view(app.config, row)})


def _send_postcard(handler, parsed) -> None:
    app = _app(handler)
    body = handler.read_json_body() or {}
    mid = str(body.get("modelId") or "").strip()
    message = str(body.get("message") or "").strip()
    if not mid or not message:
        handler.send_json(400, {"error": "缺少 modelId 或 message"})
        return
    if not _model_exists(app, mid):
        handler.send_json(404, {"error": "model_not_found", "modelId": mid})
        return
    message = message[:500]
    now = int(time.time() * 1000)
    loc = str(body.get("location") or "")
    serial = app.store.next_postcard_serial(mid)
    pc_id = new_id("pc_")
    stamp = f"暖屿·{location_name(app.config, loc)}" if loc else "暖屿·星港"
    inbound = app.store.add_postcard(
        pc_id, mid, now, loc, message, image_path="",
        serial=serial, stamp=stamp, direction="inbound")
    # 沉淀记忆：岛民会记得你寄来过什么
    try:
        app.memory.write(f"islander:{mid}", "postcard",
                          f"朋友寄来明信片：{message}", importance=0.8)
    except Exception:  # noqa: BLE001
        pass
    app.events.publish(None, "postcard.new", postcard_view(app.config, inbound))
    # 触发岛民回应（mock 即时；真实 provider 同步生成）
    reply = None
    try:
        pc = app.gen.generate_postcard(mid)
        if pc:
            reply = postcard_view(app.config, pc)
    except Exception:  # noqa: BLE001
        reply = None
    handler.send_json(200, {
        "inbound": postcard_view(app.config, inbound),
        "reply": reply,
    })


server.register_route("GET", "/api/islanders/states", _islanders_states)
server.register_route("GET", "/api/islanders/*", _islander_sub)
server.register_route("GET", "/api/atlas", _atlas)
server.register_route("GET", "/api/islands/config", _islands_config)
server.register_route("GET", "/api/memory/status", _memory_status)
server.register_route("GET", "/api/postcards", _list_postcards)
server.register_route("POST", "/api/postcards", _send_postcard)
server.register_route("GET", "/api/postcards/*", _get_postcard)
