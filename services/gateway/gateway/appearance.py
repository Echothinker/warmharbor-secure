"""外观偏好：主题 / 配色 / 圆角 / 字号 / 密度 / 动画，持久化到数据目录。

参照 SnowLuma 的外观配置思路（appearance 独立于业务配置），
但暖屿只保留移动端真正会用到的几项，并做严格白名单与数值钳制。
"""

from __future__ import annotations

import json
import os
from typing import Any, Dict

FILE_NAME = "appearance.json"

THEMES = ["system", "light", "dark"]
ACCENTS = [
    {"id": "sunset", "label": "日光", "color": "#ff9a3c"},
    {"id": "ocean", "label": "晴空", "color": "#6cb6e0"},
    {"id": "forest", "label": "嫩叶", "color": "#7fc08a"},
    {"id": "lavender", "label": "薰风", "color": "#b9a2e8"},
    {"id": "rose", "label": "暖樱", "color": "#f2a0b4"},
]
ACCENT_IDS = [a["id"] for a in ACCENTS]
DENSITIES = ["cozy", "compact"]
BACKGROUNDS = ["sea", "plain"]

DEFAULTS: Dict[str, Any] = {
    # 默认浅色：整体调性是阳光白昼，跟随系统会让深色手机看不到这套配色。
    # 想要跟系统或纯深色，在「设置 → 主题」里切即可。
    "theme": "light",
    "accent": "sunset",
    "radius": 1.0,
    "fontScale": 1.0,
    "density": "cozy",
    "reduceMotion": False,
    "background": "sea",
    # 视频页内嵌播放器是否自动起播；关掉后一律只显示画面，点一下才播
    "autoplay": True,
}


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def normalize(raw: Any) -> Dict[str, Any]:
    """合并默认值并校验每一项；非法值静默回退默认。"""
    out = dict(DEFAULTS)
    if not isinstance(raw, dict):
        return out

    theme = str(raw.get("theme") or "").lower()
    if theme in THEMES:
        out["theme"] = theme
    accent = str(raw.get("accent") or "").lower()
    if accent in ACCENT_IDS:
        out["accent"] = accent
    density = str(raw.get("density") or "").lower()
    if density in DENSITIES:
        out["density"] = density
    background = str(raw.get("background") or "").lower()
    if background in BACKGROUNDS:
        out["background"] = background
    try:
        out["radius"] = round(_clamp(float(raw.get("radius", out["radius"])), 0.6, 1.4), 2)
    except (TypeError, ValueError):
        pass
    try:
        out["fontScale"] = round(_clamp(float(raw.get("fontScale", out["fontScale"])), 0.85, 1.2), 2)
    except (TypeError, ValueError):
        pass
    out["reduceMotion"] = bool(raw.get("reduceMotion", out["reduceMotion"]))
    out["autoplay"] = bool(raw.get("autoplay", out["autoplay"]))
    return out


def path(data_dir: str) -> str:
    return os.path.join(data_dir, FILE_NAME)


def load(data_dir: str) -> Dict[str, Any]:
    try:
        with open(path(data_dir), encoding="utf-8") as f:
            return normalize(json.load(f))
    except (OSError, ValueError, TypeError):
        return dict(DEFAULTS)


def save(data_dir: str, patch: Dict[str, Any]) -> Dict[str, Any]:
    """把 patch 合并到当前配置并落盘，返回最新配置。"""
    current = load(data_dir)
    merged = dict(current)
    if isinstance(patch, dict):
        merged.update({k: v for k, v in patch.items() if k in DEFAULTS})
    final = normalize(merged)
    os.makedirs(data_dir, exist_ok=True)
    tmp = path(data_dir) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(final, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path(data_dir))
    return final


def meta() -> Dict[str, Any]:
    """给前端/管理台的选项元数据。"""
    return {
        "defaults": dict(DEFAULTS),
        "themes": THEMES,
        "accents": ACCENTS,
        "densities": DENSITIES,
        "backgrounds": BACKGROUNDS,
    }
