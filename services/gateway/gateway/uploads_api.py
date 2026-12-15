"""聊天附件上传：图片 / 视频 / 文件，保存在 data/uploads。"""

from __future__ import annotations

import base64
import os
import uuid

from . import server

MAX_BYTES = 8 * 1024 * 1024
MIME_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "text/plain": ".txt",
    "text/markdown": ".md",
    "text/csv": ".csv",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
}


def _kind_of(mime: str) -> str:
    if mime.startswith("image/"):
        return "image"
    if mime.startswith("video/"):
        return "video"
    return "file"


def _upload(handler, parsed) -> None:
    app = handler.app
    body = handler.read_json_body()
    if not isinstance(body, dict):
        handler.send_json(400, {"error": "请求格式不正确"})
        return
    data = str(body.get("data") or "")
    name = str(body.get("name") or "附件").strip()[:80] or "附件"
    if not data.startswith("data:"):
        handler.send_json(400, {"error": "请选择要发送的文件"})
        return
    try:
        head, b64 = data.split(",", 1)
        mime = head[5:].split(";")[0].strip().lower()
    except ValueError:
        handler.send_json(400, {"error": "文件数据格式不正确"})
        return
    ext = MIME_EXT.get(mime)
    if not ext:
        handler.send_json(400, {"error": "暂不支持该文件类型"})
        return
    try:
        raw = base64.b64decode(b64, validate=True)
    except (ValueError, TypeError):
        handler.send_json(400, {"error": "文件数据无法解析"})
        return
    if not raw:
        handler.send_json(400, {"error": "文件内容为空"})
        return
    if len(raw) > MAX_BYTES:
        handler.send_json(400, {"error": "文件不能超过 8MB"})
        return
    folder = os.path.join(app.config.data_dir, "uploads")
    os.makedirs(folder, exist_ok=True)
    fname = "up-" + uuid.uuid4().hex[:12] + ext
    tmp = os.path.join(folder, fname + ".tmp")
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, os.path.join(folder, fname))
    handler.send_json(200, {
        "url": "/uploads/" + fname,
        "name": name,
        "size": len(raw),
        "mime": mime,
        "kind": _kind_of(mime),
    })


server.register_route("POST", "/api/uploads", _upload)
