"""适配器注册表：按配置名返回适配器实例。"""

from __future__ import annotations

from .base import ModelAdapter
from .anthropic import AnthropicAdapter
from .gemini import GeminiAdapter
from .mock import MockAdapter
from .openai_compatible import OpenAICompatibleAdapter

_ADAPTERS = {
    "mock": MockAdapter(),
    "openai_compatible": OpenAICompatibleAdapter(),
    "anthropic": AnthropicAdapter(),
    "gemini": GeminiAdapter(),
}


def get_adapter(name: str) -> ModelAdapter:
    return _ADAPTERS.get(name, _ADAPTERS["mock"])


def available_names():
    return list(_ADAPTERS.keys())
