"""模型适配器接口与异常。"""

from __future__ import annotations

from typing import List, Dict, Any

from ..config import ModelConfig


class ModelError(Exception):
    """模型调用失败（网络、上游错误、解析错误）。"""


class ModelAdapter:
    name = "base"

    def generate(self, messages: List[Dict[str, Any]], model_config: ModelConfig) -> str:
        raise NotImplementedError
