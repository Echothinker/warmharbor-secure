"""OpenAI 兼容适配器：DeepSeek / 通义千问 / OpenAI / Moonshot / 智谱 等。"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import List, Dict, Any

from ..config import ModelConfig
from .base import ModelAdapter, ModelError


class OpenAICompatibleAdapter(ModelAdapter):
    name = "openai_compatible"

    def generate(self, messages: List[Dict[str, Any]], model_config: ModelConfig) -> str:
        if not model_config.base_url or not model_config.api_key or not model_config.model:
            raise ModelError("模型配置不完整：需要 base_url / api_key / model")

        url = model_config.base_url.rstrip("/") + "/chat/completions"
        payload = json.dumps({
            "model": model_config.model,
            "messages": messages,
            "temperature": model_config.temperature,
        }, ensure_ascii=False).encode("utf-8")

        req = urllib.request.Request(url, data=payload, method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("Authorization", f"Bearer {model_config.api_key}")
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
            raise ModelError(f"上游 HTTP {e.code}: {body}") from e
        except urllib.error.URLError as e:
            raise ModelError(f"网络错误: {e.reason}") from e
        except TimeoutError as e:
            raise ModelError("请求超时") from e
        except OSError as e:
            raise ModelError(f"连接错误: {e}") from e

        try:
            data = json.loads(raw)
            return data["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError) as e:
            raise ModelError(f"上游响应解析失败: {e}; 原始响应前200字: {raw[:200]}") from e
