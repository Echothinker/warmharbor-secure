"""Anthropic Claude 适配器：Messages API（x-api-key 头）。"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any, Dict, List

from ..config import ModelConfig
from .base import ModelAdapter, ModelError


class AnthropicAdapter(ModelAdapter):
    name = "anthropic"

    def generate(self, messages: List[Dict[str, Any]], model_config: ModelConfig) -> str:
        if not model_config.base_url or not model_config.api_key or not model_config.model:
            raise ModelError("Claude 配置不完整：需要 base_url / api_key / model")

        base = model_config.base_url.rstrip("/")
        url = base + ("/messages" if base.endswith("/v1") else "/v1/messages")

        system_parts = [str(m.get("content", "")) for m in messages if m.get("role") == "system"]
        convo = [{
            "role": "user" if m.get("role") == "user" else "assistant",
            "content": str(m.get("content", "")),
        } for m in messages if m.get("role") in ("user", "assistant")]

        payload: Dict[str, Any] = {
            "model": model_config.model,
            "max_tokens": 1024,
            "temperature": model_config.temperature,
            "messages": convo,
        }
        if system_parts:
            payload["system"] = "\n\n".join(system_parts)

        req = urllib.request.Request(
            url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"), method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("x-api-key", model_config.api_key)
        req.add_header("anthropic-version", "2023-06-01")
        req.add_header("User-Agent", "warmharbor/1.0")

        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                raw = resp.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            body = ""
            try:
                body = e.read().decode("utf-8", "ignore")[:300]
            except OSError:
                pass
            raise ModelError(f"Claude 上游 HTTP {e.code}: {body}") from e
        except urllib.error.URLError as e:
            raise ModelError(f"网络错误: {e.reason}") from e
        except TimeoutError as e:
            raise ModelError("请求超时") from e
        except OSError as e:
            raise ModelError(f"连接错误: {e}") from e

        try:
            data = json.loads(raw)
            blocks = data["content"]
            text = "".join(b.get("text", "") for b in blocks if isinstance(b, dict))
            if not text:
                raise KeyError("empty content")
            return text
        except (ValueError, KeyError, IndexError, TypeError) as e:
            raise ModelError(f"Claude 响应解析失败: {e}; 原始响应前200字: {raw[:200]}") from e
