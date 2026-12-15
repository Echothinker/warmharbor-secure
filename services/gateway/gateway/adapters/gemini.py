"""Google Gemini 适配器：generateContent 接口（key 走 query 参数）。"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List

from ..config import ModelConfig
from .base import ModelAdapter, ModelError


class GeminiAdapter(ModelAdapter):
    name = "gemini"

    def generate(self, messages: List[Dict[str, Any]], model_config: ModelConfig) -> str:
        if not model_config.base_url or not model_config.api_key or not model_config.model:
            raise ModelError("Gemini 配置不完整：需要 base_url / api_key / model")

        base = model_config.base_url.rstrip("/")
        model = model_config.model
        if model.startswith("models/"):
            model = model[len("models/"):]
        url = (f"{base}/v1beta/models/{urllib.parse.quote(model)}:generateContent"
               f"?key={urllib.parse.quote(model_config.api_key)}")

        system_parts = [str(m.get("content", "")) for m in messages if m.get("role") == "system"]
        contents = [{
            "role": "user" if m.get("role") == "user" else "model",
            "parts": [{"text": str(m.get("content", ""))}],
        } for m in messages if m.get("role") in ("user", "assistant")]

        payload: Dict[str, Any] = {
            "contents": contents,
            "generationConfig": {"temperature": model_config.temperature},
        }
        if system_parts:
            payload["systemInstruction"] = {"parts": [{"text": "\n\n".join(system_parts)}]}

        req = urllib.request.Request(
            url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"), method="POST")
        req.add_header("Content-Type", "application/json")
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
            raise ModelError(f"Gemini 上游 HTTP {e.code}: {body}") from e
        except urllib.error.URLError as e:
            raise ModelError(f"网络错误: {e.reason}") from e
        except TimeoutError as e:
            raise ModelError("请求超时") from e
        except OSError as e:
            raise ModelError(f"连接错误: {e}") from e

        try:
            data = json.loads(raw)
            parts = data["candidates"][0]["content"]["parts"]
            text = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
            if not text:
                raise KeyError("empty content")
            return text
        except (ValueError, KeyError, IndexError, TypeError) as e:
            raise ModelError(f"Gemini 响应解析失败: {e}; 原始响应前200字: {raw[:200]}") from e
