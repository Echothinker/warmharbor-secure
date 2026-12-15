"""Muse 本地测试端点：OpenAI 兼容的最小回显服务。

用途：在没有任何 Muse 凭证时，也能验证「配置 → 适配器 → 上游响应解析」的完整链路。
诚实边界：它不是真实 Muse 模型，回复会自我标明是本地测试回显。
"""

from __future__ import annotations

import time

from . import server


def _health(handler, parsed) -> None:
    handler.send_json(200, {
        "ok": True,
        "service": "muse-test-endpoint",
        "note": "本地回显测试端点，非真实 Muse 模型",
    })


def _chat_completions(handler, parsed) -> None:
    body = handler.read_json_body() or {}
    model = str(body.get("model") or "muse-test")
    messages = body.get("messages") or []
    user_text = ""
    if isinstance(messages, list):
        for m in reversed(messages):
            if isinstance(m, dict) and m.get("role") == "user":
                user_text = str(m.get("content") or "")
                break
    content = (
        "【Muse 本地测试端点】收到你的消息：「"
        f"{user_text[:80]}」。这是暖屿内置的测试回显，不是真实 Muse 模型。"
    )
    handler.send_json(200, {
        "id": "chatcmpl-muse-test",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": content},
            "finish_reason": "stop",
        }],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    })


server.register_route("GET", "/api/_test/muse/health", _health)
server.register_route("POST", "/api/_test/muse/v1/chat/completions", _chat_completions)
