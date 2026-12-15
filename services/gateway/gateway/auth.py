"""认证与作用域授权。

- GATEWAY_TOKEN 未设置时不认证（仅本机/局域网开发）。
- scope 白名单：只允许 personal 或已存在的群聊 scope；建群不得认领他人 scope。
- 忽略客户端传入的 ownerId，统一为 'user'。
"""

from __future__ import annotations

import hmac
import logging
from typing import Optional

from .config import Config

log = logging.getLogger("warmharbor.auth")

PERSONAL_SCOPE = "personal"
# 单用户的合法个人 scope：personal（记忆）、diary（日记）、mood（心情），以及私聊 direct_ 前缀
ALLOWED_SCOPES = {"personal", "diary", "mood"}


def client_ip(handler) -> str:
    # ThreadingHTTPServer 的 client_address
    try:
        return handler.client_address[0]
    except Exception:
        return "unknown"


def check_auth(handler, config: Config, allow_query_token: bool = False) -> bool:
    """校验 Bearer token。allow_query_token 仅用于 SSE (EventSource 无法设头)。"""
    if not config.gateway_token:
        return True
    provided = ""
    auth = handler.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        provided = auth[7:]
    if not provided and allow_query_token:
        from urllib.parse import parse_qs, urlparse
        qs = parse_qs(urlparse(handler.path).query)
        provided = (qs.get("token") or [""])[0]
    # 常量时间比较，避免时序侧信道
    if provided and hmac.compare_digest(provided, config.gateway_token):
        return True
    log.warning("认证失败：ip=%s path=%s", client_ip(handler), getattr(handler, "path", ""))
    handler.send_json(401, {"error": "unauthorized"}, {"WWW-Authenticate": "Bearer"})
    return False


def authorize_scope(handler, store, scope_id: str, chat_id: Optional[str] = None) -> bool:
    """校验 scope_id 是否可被当前单用户访问。
    允许：预定义个人 scope（personal/diary/mood）、私聊 direct_ 前缀、或该 chat 自身的 scope。
    """
    if scope_id in ALLOWED_SCOPES or (scope_id or "").startswith("direct_"):
        return True
    if chat_id:
        actual = store.chat_scope(chat_id)
        if actual == scope_id:
            return True
    # 任意其他 scope 一律拒绝（单用户无多租户 principal）
    handler.send_json(403, {"error": "scope_denied", "scopeId": scope_id})
    return False
