"""主流模型供应商预设：统一 provider 名称 → 协议、默认端点与默认模型。

说明：这里只记录公开、稳定的官方端点；不确定的端点留空并在 note 中说明，
避免把用户带到错误的地址。所有预设都可用 config.json 覆盖。
"""

from __future__ import annotations

from typing import Any, Dict, List

PROVIDERS: List[Dict[str, Any]] = [
    {
        "id": "gpt",
        "label": "OpenAI GPT",
        "adapter": "openai_compatible",
        "base_url": "https://api.openai.com/v1",
        "default_model": "gpt-4o-mini",
        "key_hint": "OpenAI API Key（sk-…）",
        "note": "OpenAI 官方接口，兼容 Chat Completions。",
    },
    {
        "id": "claude",
        "label": "Anthropic Claude",
        "adapter": "anthropic",
        "base_url": "https://api.anthropic.com",
        "default_model": "claude-3-5-sonnet-latest",
        "key_hint": "Anthropic API Key（sk-ant-…）",
        "note": "使用 Messages API（x-api-key 头），非 OpenAI 协议。",
    },
    {
        "id": "gemini",
        "label": "Google Gemini",
        "adapter": "gemini",
        "base_url": "https://generativelanguage.googleapis.com",
        "default_model": "gemini-1.5-flash",
        "key_hint": "Google AI Studio API Key",
        "note": "使用 generateContent 接口，key 走 query 参数。",
    },
    {
        "id": "grok",
        "label": "xAI Grok",
        "adapter": "openai_compatible",
        "base_url": "https://api.x.ai/v1",
        "default_model": "grok-2-latest",
        "key_hint": "xAI API Key（xai-…）",
        "note": "xAI 提供 OpenAI 兼容接口。",
    },
    {
        "id": "meta",
        "label": "Meta Llama",
        "adapter": "openai_compatible",
        "base_url": "https://api.llama.com/v1",
        "default_model": "",
        "key_hint": "Meta Llama API Key",
        "note": "Meta Llama API 为 OpenAI 兼容；模型 ID 以控制台为准，需自行填写。",
    },
    {
        "id": "muse",
        "label": "Muse（本地测试端点）",
        "adapter": "openai_compatible",
        "base_url": "http://127.0.0.1:{port}/api/_test/muse/v1",
        "default_model": "muse-test",
        "key_hint": "任意非空字符串（如 test）",
        "note": "内置本地测试端点，仅用于验证接入链路；回复会自我标明是测试回显，"
                "不是真实 Muse 模型。接入真实服务时覆盖 base_url 即可。",
    },
    {
        "id": "compatible",
        "label": "其他 OpenAI 兼容",
        "adapter": "openai_compatible",
        "base_url": "",
        "default_model": "",
        "key_hint": "服务商 API Key",
        "note": "DeepSeek / 通义 / Moonshot / 智谱 / Ollama 等，填 base_url 即可。",
    },
    {
        "id": "mock",
        "label": "内置演示",
        "adapter": "mock",
        "base_url": "",
        "default_model": "",
        "key_hint": "无需 Key",
        "note": "本地 Mock，回复会标注「演示」。",
    },
]

PROVIDER_BY_ID: Dict[str, Dict[str, Any]] = {p["id"]: p for p in PROVIDERS}


def apply_presets(models: List, port: int = 8787) -> None:
    """按 provider 补齐 adapter / base_url / model（仅在为空时填充，不覆盖用户配置）。

    Muse 使用网关内置的本地测试端点，端口随 config.port 变化而刷新。
    """
    for m in models:
        provider = getattr(m, "provider", "") or ""
        preset = PROVIDER_BY_ID.get(provider)
        if not preset:
            continue
        preset_url = preset["base_url"].replace("{port}", str(port))
        if not getattr(m, "adapter", "") or m.adapter == "mock":
            m.adapter = preset["adapter"]
        if not getattr(m, "base_url", ""):
            m.base_url = preset_url
        elif provider == "muse" and m.base_url.startswith("http://127.0.0.1:"):
            # 端口变化时刷新本地测试地址
            m.base_url = preset_url
        if not getattr(m, "model", ""):
            m.model = preset["default_model"]


def public_list(port: int = 8787) -> List[Dict[str, Any]]:
    """给前端的公开视图（不含任何密钥，仅说明能力）。"""
    return [{
        "id": p["id"],
        "label": p["label"],
        "adapter": p["adapter"],
        "base_url": p["base_url"].replace("{port}", str(port)),
        "default_model": p["default_model"],
        "key_hint": p["key_hint"],
        "note": p["note"],
    } for p in PROVIDERS]
