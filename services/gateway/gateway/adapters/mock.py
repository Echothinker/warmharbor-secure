"""Mock 演示适配器：未配置真实模型时使用，回复明确标注演示。"""

from __future__ import annotations

import itertools
import threading
from typing import List, Dict, Any

from ..config import ModelConfig
from .base import ModelAdapter


_counter = itertools.count(1)
_counter_lock = threading.Lock()


def _last_user_text(messages: List[Dict[str, Any]]) -> str:
    for m in reversed(messages):
        if m.get("role") == "user":
            return str(m.get("content", ""))
    return ""


class MockAdapter(ModelAdapter):
    name = "mock"

    def generate(self, messages: List[Dict[str, Any]], model_config: ModelConfig) -> str:
        text = _last_user_text(messages)
        with _counter_lock:
            n = next(_counter)
        name = model_config.name or "演示模型"
        persona = model_config.persona or ""
        prefix = f"【演示回复·{name}】"
        if persona:
            return f"{prefix}（{persona}）收到：{text[:40]} —— 这是 Mock 演示回复，在 config/config.json 配置真实模型后将接入真实对话。#{n}"
        return f"{prefix}收到：{text[:40]} —— 这是 Mock 演示回复，在 config/config.json 配置真实模型后将接入真实对话。#{n}"
