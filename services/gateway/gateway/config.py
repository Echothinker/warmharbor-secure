"""运行配置：基础项 + 模型列表加载。"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import List, Dict, Any, Optional


@dataclass
class ModelConfig:
    id: str
    name: str
    persona: str = ""
    provider: str = ""             # gpt | claude | gemini | grok | meta | muse | compatible | mock
    adapter: str = "mock"          # mock | openai_compatible | anthropic | gemini
    model: str = ""                # 上游模型名
    base_url: str = ""
    api_key: str = ""
    temperature: float = 0.7
    avatar: str = ""               # 私聊人格头像
    work_avatar: str = ""          # 圆桌工作身份头像
    work_name: str = ""            # 圆桌工作身份：真实模型名（不随人格注入改变）
    role: str = ""                 # 圆桌职责：如创意发散 / 逻辑分析

    def display_work_name(self) -> str:
        """项目协作中展示的模型身份。"""
        explicit = (self.work_name or "").strip()
        if explicit:
            return explicit[:48]
        if self.adapter != "mock" and (self.model or "").strip():
            return self.model.strip()[:48]
        return "演示模型"

    def work_role(self) -> str:
        return (self.role or "").strip()[:24] or "综合协作"

    def public_dict(self) -> Dict[str, Any]:
        """返回不含密钥的公开视图（绝不暴露 api_key）。"""
        return {
            "id": self.id,
            "name": self.name,
            "persona": self.persona,
            "provider": self.provider,
            "adapter": self.adapter,
            "model": self.model,
            "base_url": self.base_url,
            "temperature": self.temperature,
            "avatar": self.avatar,
            "workAvatar": self.work_avatar,
            "workName": self.display_work_name(),
            "role": self.work_role(),
            "isMock": self.adapter == "mock",
            "isConfigured": self.is_real(),
        }

    def is_real(self) -> bool:
        return self.adapter != "mock" and bool(self.api_key) and bool(self.base_url) and bool(self.model)


@dataclass
class Config:
    data_dir: str = ""
    gateway_token: str = ""
    host: str = "0.0.0.0"
    port: int = 8787
    mobile_dir: str = ""
    admin_dir: str = ""
    models: List[ModelConfig] = field(default_factory=list)
    cors_origins: List[str] = field(default_factory=list)
    rate_limit_per_minute: int = 240
    rate_limit_burst: int = 40
    locations: List[Dict[str, Any]] = field(default_factory=list)
    life: Dict[str, Any] = field(default_factory=dict)
    memory: Dict[str, Any] = field(default_factory=dict)
    channels: Dict[str, Any] = field(default_factory=dict)
    image: Dict[str, Any] = field(default_factory=dict)  # 扮演线独立文生图配置，与工作线聊天模型无关

    def any_real_model(self) -> bool:
        return any(m.is_real() for m in self.models)

    def location_map(self) -> Dict[str, Dict[str, Any]]:
        return {l["id"]: l for l in self.locations}


def project_root() -> str:
    # services/gateway/gateway/config.py -> 上三级为项目根
    return os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))


def default_data_dir() -> str:
    return os.environ.get("DATA_DIR") or os.path.join(project_root(), "data")


def _default_models() -> List[ModelConfig]:
    """未配置 config.json 时的内置 Mock 演示模型。

    每位成员有两套身份：
    - name / persona：仅用于一对一私聊的人格；
    - work_name / role：圆桌项目协作中的模型身份与职责。
    """
    return [
        ModelConfig(id="demo-xinglan", name="星澜",
                    persona="天马行空的创意策展人，擅长发散与比喻",
                    adapter="mock", work_name="演示模型 A", role="创意发散",
                    avatar="/assets/avatars/persona-1.jpg",
                    work_avatar="/assets/avatars/work-1.jpg"),
        ModelConfig(id="demo-xiaoshen", name="小深",
                    persona="冷静理性的分析师，擅长拆解与逻辑",
                    adapter="mock", work_name="演示模型 B", role="逻辑分析",
                    avatar="/assets/avatars/persona-2.jpg",
                    work_avatar="/assets/avatars/work-2.jpg"),
        ModelConfig(id="demo-mianmian", name="棉棉",
                    persona="温柔细腻的陪伴者，擅长倾听与共情",
                    adapter="mock", work_name="演示模型 C", role="需求洞察",
                    avatar="/assets/avatars/persona-3.jpg",
                    work_avatar="/assets/avatars/work-3.jpg"),
        ModelConfig(id="demo-ache", name="阿澈",
                    persona="果断的行动派，擅长落地与排期",
                    adapter="mock", work_name="演示模型 D", role="落地执行",
                    avatar="/assets/avatars/persona-4.jpg",
                    work_avatar="/assets/avatars/work-4.jpg"),
    ]


_ROLE_RULES = [
    ("创意", "创意发散"), ("灵感", "创意发散"), ("策划", "创意发散"),
    ("分析", "逻辑分析"), ("逻辑", "逻辑分析"), ("拆解", "逻辑分析"),
    ("陪伴", "需求洞察"), ("倾听", "需求洞察"), ("共情", "需求洞察"),
    ("行动", "落地执行"), ("落地", "落地执行"), ("排期", "落地执行"),
]
_FALLBACK_ROLES = ["创意发散", "逻辑分析", "需求洞察", "落地执行"]


def _infer_role(persona: str, index: int) -> str:
    for keyword, role in _ROLE_RULES:
        if keyword in (persona or ""):
            return role
    return _FALLBACK_ROLES[index % len(_FALLBACK_ROLES)]


def _fill_identity(models: List[ModelConfig]) -> None:
    """为缺少工作身份/职责/头像的模型补默认值（不改动人格字段）。"""
    pool = 4
    for i, m in enumerate(models):
        if not (m.role or "").strip():
            m.role = _infer_role(m.persona, i)
        if not (m.work_name or "").strip() and m.adapter == "mock":
            suffix = chr(65 + i) if i < 26 else str(i + 1)
            m.work_name = f"演示模型 {suffix}"
        if not (m.avatar or "").strip():
            m.avatar = f"/assets/avatars/persona-{i % pool + 1}.jpg"
        if not (m.work_avatar or "").strip():
            m.work_avatar = f"/assets/avatars/work-{i % pool + 1}.jpg"


def load_models() -> List[ModelConfig]:
    """从 config/config.json 加载模型；不存在或解析失败则回退默认 Mock。"""
    path = os.path.join(project_root(), "config", "config.json")
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as f:
                raw = json.load(f)
            items = raw.get("models", []) if isinstance(raw, dict) else []
            models = []
            for m in items:
                if not isinstance(m, dict) or "id" not in m or "name" not in m:
                    continue
                models.append(ModelConfig(
                    id=str(m["id"]),
                    name=str(m["name"]),
                    persona=str(m.get("persona", "")),
                    provider=str(m.get("provider", "")),
                    adapter=str(m.get("adapter", "mock")),
                    model=str(m.get("model", "")),
                    base_url=str(m.get("base_url", "")),
                    api_key=str(m.get("api_key", "")),
                    temperature=float(m.get("temperature", 0.7)),
                    avatar=str(m.get("avatar", "")),
                    work_avatar=str(m.get("work_avatar", m.get("workAvatar", ""))),
                    work_name=str(m.get("work_name", m.get("workName", ""))),
                    role=str(m.get("role", "")),
                ))
            if models:
                from .providers import apply_presets
                apply_presets(models, port=int(os.environ.get("PORT", "8787")))
                _fill_identity(models)
                return models
        except (OSError, ValueError, TypeError):
            pass
    models = _default_models()
    _fill_identity(models)
    return models


def config_path() -> str:
    return os.path.join(project_root(), "config", "config.json")


def _model_to_dict(m: ModelConfig) -> Dict[str, Any]:
    return {
        "id": m.id,
        "name": m.name,
        "persona": m.persona,
        "avatar": m.avatar,
        "work_avatar": m.work_avatar,
        "work_name": m.work_name,
        "role": m.role,
        "provider": m.provider,
        "adapter": m.adapter,
        "model": m.model,
        "base_url": m.base_url,
        "api_key": m.api_key,
        "temperature": m.temperature,
    }


def save_models(models: List[ModelConfig]) -> str:
    """把成员列表写回 config.json，保留文件中的其他键（如 _comment）。"""
    path = config_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    raw: Dict[str, Any] = {}
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                raw = loaded
        except (OSError, ValueError):
            raw = {}
    raw["models"] = [_model_to_dict(m) for m in models]
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(raw, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    return path


DEFAULT_LOCATIONS: List[Dict[str, Any]] = [
    {"id": "plaza", "name": "钟楼广场", "desc": "小岛的中心，大家最爱在这坐到天黑",
     "icon": "🏛️", "x": 50.0, "y": 46.0, "tags": ["day", "evening"]},
    {"id": "pier", "name": "老码头", "desc": "海风咸咸的，渔船来来往往",
     "icon": "⚓", "x": 20.0, "y": 60.0, "tags": ["day", "morning"]},
    {"id": "apartment", "name": "绿湖公寓", "desc": "岛民自己的房间，窗边摆着蕨",
     "icon": "🏠", "x": 72.0, "y": 28.0, "tags": ["night", "morning"]},
    {"id": "post", "name": "邮局", "desc": "明信片从这盖戳寄出",
     "icon": "📮", "x": 40.0, "y": 58.0, "tags": ["day"]},
    {"id": "farm", "name": "星蓝谷农场", "desc": "种菜、照料、等丰收",
     "icon": "🌾", "x": 60.0, "y": 76.0, "tags": ["day", "morning"]},
    {"id": "beach", "name": "月牙沙滩", "desc": "潮水一来一回，沙滩软得像云",
     "icon": "🏖️", "x": 24.0, "y": 30.0, "tags": ["day", "evening"]},
    {"id": "lighthouse", "name": "老灯塔", "desc": "夜里亮着，守着海湾",
     "icon": "🗼", "x": 80.0, "y": 80.0, "tags": ["night", "evening"]},
    {"id": "foodstreet", "name": "潮汐食街", "desc": "饭点最热闹的地方",
     "icon": "🍜", "x": 52.0, "y": 70.0, "tags": ["noon", "evening"]},
]

DEFAULT_LIFE: Dict[str, Any] = {
    "enabled": True,
    "tickIntervalSec": 300,
    "postcardPerIslanderPerDay": 1,
    "activityGenPerIslanderPerDay": 2,
}

# 扮演线（小岛生活）专用的文生图配置。与工作项目的聊天模型列表完全分开：
# 不配这里就永远是占位图，绝不借用任何聊天模型的 base_url/api_key。
DEFAULT_IMAGE: Dict[str, Any] = {
    "enabled": True,
    "baseUrl": "",       # 如 https://ark.cn-beijing.volces.com/api/v3（OpenAI 兼容 /images/generations）
    "apiKey": "",        # 建议用环境变量 WARMHARBOR_IMAGE_API_KEY 注入，避免写进配置文件
    "model": "",         # 如 doubao-seedream-4-0-250828 / dall-e-3 / gpt-image-1
    "size": "1024x1024",
    "timeoutSec": 90,
}


def image_ready(image: Optional[Dict[str, Any]]) -> bool:
    """文生图是否已真实配置（三者齐备才走大模型，否则占位降级）。"""
    if not isinstance(image, dict) or not image.get("enabled", True):
        return False
    return bool(str(image.get("baseUrl") or "").strip()
                and str(image.get("apiKey") or "").strip()
                and str(image.get("model") or "").strip())


def image_public(image: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """给前端的公开视图，绝不暴露 apiKey。"""
    img = image if isinstance(image, dict) else {}
    return {
        "configured": image_ready(img),
        "model": str(img.get("model") or ""),
        "size": str(img.get("size") or "1024x1024"),
    }


def _load_raw() -> Dict[str, Any]:
    path = config_path()
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                return raw
        except (OSError, ValueError, TypeError):
            pass
    return {}


def load_locations(raw: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    raw = raw if isinstance(raw, dict) else _load_raw()
    locs = raw.get("locations")
    if isinstance(locs, list) and locs:
        out: List[Dict[str, Any]] = []
        for l in locs:
            if not isinstance(l, dict) or not l.get("id") or not l.get("name"):
                continue
            out.append({
                "id": str(l["id"]),
                "name": str(l["name"]),
                "desc": str(l.get("desc", "")),
                "icon": str(l.get("icon", "📍")),
                "x": float(l.get("x", 50.0)),
                "y": float(l.get("y", 50.0)),
                "tags": list(l.get("tags", []) or []),
            })
        if out:
            return out
    return [dict(l) for l in DEFAULT_LOCATIONS]


def load_life(raw: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    raw = raw if isinstance(raw, dict) else _load_raw()
    life = dict(DEFAULT_LIFE)
    user = raw.get("life")
    if isinstance(user, dict):
        for k, v in user.items():
            if k in life:
                life[k] = v
    return life


def load_image(raw: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """加载扮演线文生图配置；密钥优先取环境变量，配置文件可覆盖其余项。"""
    raw = raw if isinstance(raw, dict) else _load_raw()
    img = dict(DEFAULT_IMAGE)
    user = raw.get("image")
    if isinstance(user, dict):
        for k, v in user.items():
            if k in img:
                img[k] = v
    env_key = os.environ.get("WARMHARBOR_IMAGE_API_KEY", "").strip()
    if env_key:
        img["apiKey"] = env_key
    env_url = os.environ.get("WARMHARBOR_IMAGE_BASE_URL", "").strip()
    if env_url:
        img["baseUrl"] = env_url
    env_model = os.environ.get("WARMHARBOR_IMAGE_MODEL", "").strip()
    if env_model:
        img["model"] = env_model
    return img


DEFAULT_MEMORY: Dict[str, Any] = {
    "engine": "ccms",            # ccms | builtin
    "dataDir": "ccms",           # 相对 data_dir 的子目录
    "timeoutSec": 25,
}


def load_memory(raw: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """记忆引擎配置。默认启用 CCMS，可用 config.json 改回 builtin。"""
    raw = raw if isinstance(raw, dict) else _load_raw()
    mem = dict(DEFAULT_MEMORY)
    user = raw.get("memory")
    if isinstance(user, dict):
        for k, v in user.items():
            if k in mem:
                mem[k] = v
    if str(mem.get("engine") or "").lower() not in ("ccms", "builtin"):
        mem["engine"] = "builtin"
    return mem


DEFAULT_CHANNELS: Dict[str, Any] = {
    "qq": {
        "enabled": False,
        "transport": "onebot",        # onebot | mock
        "onebotUrl": "",              # 例如 http://127.0.0.1:3000（NapCat 的 HTTP 服务）
        "accessToken": "",            # NapCat 的 access_token
        "webhookSecret": "",          # 入站校验：X-QQ-Secret
        "selfId": "",                 # 机器人 QQ 号
        "ownerQQ": "",                # 主人 QQ：可私聊，且记忆可被私聊场景读到
        "replyInGroup": True,
        "groupNeedAt": True,          # 群里必须 @ 机器人才回复
        "defaultIslander": "",        # 未指定时用第一个成员
        "maxReplyChars": 240,
    },
    "bilibili": {
        "enabled": False,
        "cookie": "",                 # SESSDATA=...; bili_jct=...
        "syncIntervalSec": 1800,
        "historyLimit": 20,
        "syncFavorites": True,
    },
}


def load_channels(raw: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """外部通道配置（QQ / B 站）。未配置即降级为「未启用」。"""
    raw = raw if isinstance(raw, dict) else _load_raw()
    out: Dict[str, Any] = {}
    user = raw.get("channels")
    user = user if isinstance(user, dict) else {}
    for name, defaults in DEFAULT_CHANNELS.items():
        merged = dict(defaults)
        got = user.get(name)
        if isinstance(got, dict):
            for k, v in got.items():
                if k in merged:
                    merged[k] = v
        out[name] = merged
    return out


def load_config() -> Config:
    raw = _load_raw()
    cfg = Config(
        data_dir=default_data_dir(),
        gateway_token=os.environ.get("GATEWAY_TOKEN", ""),
        host=os.environ.get("HOST", "0.0.0.0"),
        port=int(os.environ.get("PORT", "8787")),
        mobile_dir=os.environ.get(
            "MOBILE_DIR",
            os.path.join(project_root(), "apps", "mobile"),
        ),
        admin_dir=os.environ.get(
            "ADMIN_DIR",
            os.path.join(project_root(), "apps", "admin"),
        ),
        models=load_models(),
        locations=load_locations(raw),
        life=load_life(raw),
        image=load_image(raw),
        memory=load_memory(raw),
        channels=load_channels(raw),
    )
    from .providers import apply_presets
    apply_presets(cfg.models, port=cfg.port)
    _fill_identity(cfg.models)
    if not cfg.gateway_token:
        # 公网模式生成的令牌保存在数据目录，重启后继续生效
        try:
            with open(os.path.join(cfg.data_dir, "gateway_token.txt"), encoding="utf-8") as f:
                cfg.gateway_token = f.read().strip()
        except OSError:
            pass
    return cfg
