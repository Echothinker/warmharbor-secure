"""运行参数：限流与日志级别，保存在数据目录，重启后继续生效。"""

from __future__ import annotations

import json
import os
from typing import Any, Dict

FILE_NAME = "runtime.json"
LOG_LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]


def _defaults_from(fallback: Dict[str, Any] | None = None) -> Dict[str, Any]:
    out = {"logLevel": "INFO", "rateLimitPerMinute": 240, "rateLimitBurst": 40}
    if fallback:
        out.update({k: v for k, v in fallback.items() if k in out})
    return out


def normalize(raw: Any, fallback: Dict[str, Any] | None = None) -> Dict[str, Any]:
    out = _defaults_from(fallback)
    if not isinstance(raw, dict):
        return out
    lv = str(raw.get("logLevel") or "").upper()
    if lv in LOG_LEVELS:
        out["logLevel"] = lv
    for key, low, high in (("rateLimitPerMinute", 30, 6000),
                           ("rateLimitBurst", 5, 600)):
        try:
            out[key] = int(max(low, min(high, int(raw.get(key, out[key])))))
        except (TypeError, ValueError):
            pass
    return out


def path(data_dir: str) -> str:
    return os.path.join(data_dir, FILE_NAME)


def load(data_dir: str, fallback: Dict[str, Any] | None = None) -> Dict[str, Any]:
    try:
        with open(path(data_dir), encoding="utf-8") as f:
            return normalize(json.load(f), fallback)
    except (OSError, ValueError, TypeError):
        return _defaults_from(fallback)


def save(data_dir: str, patch: Dict[str, Any],
         fallback: Dict[str, Any] | None = None) -> Dict[str, Any]:
    current = load(data_dir, fallback)
    merged = dict(current)
    if isinstance(patch, dict):
        merged.update({k: v for k, v in patch.items() if k in current})
    final = normalize(merged, fallback)
    os.makedirs(data_dir, exist_ok=True)
    tmp = path(data_dir) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(final, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path(data_dir))
    return final
