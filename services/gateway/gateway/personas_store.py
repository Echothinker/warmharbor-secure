"""人格 / 姓名覆盖的读写（无 HTTP 依赖，供 App 启动时合并）。

覆盖文件保存在数据目录 personas.json，重启后依然生效。
兼容旧格式（值为字符串时视为 persona）。
"""

from __future__ import annotations

import json
import os
from typing import Any, Dict, List

FILE_NAME = "personas.json"
MAX_PERSONA_CHARS = 2000
MAX_NAME_CHARS = 20


def overrides_path(data_dir: str) -> str:
    return os.path.join(data_dir, FILE_NAME)


def _normalize_entry(value: Any) -> Dict[str, str]:
    if isinstance(value, str):
        text = value.strip()[:MAX_PERSONA_CHARS]
        return {"persona": text} if text else {}
    if isinstance(value, dict):
        out: Dict[str, str] = {}
        persona = value.get("persona")
        name = value.get("name")
        if isinstance(persona, str) and persona.strip():
            out["persona"] = persona.strip()[:MAX_PERSONA_CHARS]
        if isinstance(name, str) and name.strip():
            out["name"] = name.strip()[:MAX_NAME_CHARS]
        return out
    return {}


def load_overrides(data_dir: str) -> Dict[str, Dict[str, str]]:
    try:
        with open(overrides_path(data_dir), encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            result = {}
            for key, value in raw.items():
                entry = _normalize_entry(value)
                if entry:
                    result[str(key)] = entry
            return result
    except (OSError, ValueError, TypeError):
        pass
    return {}


def save_overrides(data_dir: str, overrides: Dict[str, Dict[str, str]]) -> None:
    os.makedirs(data_dir, exist_ok=True)
    path = overrides_path(data_dir)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(overrides, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def apply_overrides(models: List, overrides: Dict[str, Dict[str, str]]) -> None:
    """把覆盖写入模型对象（原地修改，编排器共享同一配置对象）。"""
    for m in models:
        entry = overrides.get(m.id) or {}
        if entry.get("persona"):
            m.persona = entry["persona"]
        if entry.get("name"):
            m.name = entry["name"]
