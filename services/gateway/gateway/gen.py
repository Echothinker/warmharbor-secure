"""暖屿生成服务：AI 文生图、个性化行迹/明信片文案、限频与优雅降级。"""
from __future__ import annotations

import base64
import json
import os
import struct
import threading
import time
import urllib.request
import zlib
from typing import Any, Callable, Dict, List, Optional, Tuple

from .adapters.registry import get_adapter
from .config import Config, ModelConfig, image_ready
from .store import Store, new_id


class GenError(Exception):
    pass


# ---------- 纯 stdlib 占位 PNG（无 provider 或失败时兜底） ----------
def make_placeholder_png(path: str, w: int = 128, h: int = 128) -> None:
    def _chunk(typ: bytes, data: bytes) -> bytes:
        c = typ + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)  # 8-bit RGB
    raw = b""
    for y in range(h):
        raw += b"\x00"  # filter: none
        for x in range(w):
            r = int(255 * x / max(1, w - 1))
            g = int(190 + 50 * y / max(1, h - 1))
            b = int(200 + 40 * (1 - y / max(1, h - 1)))
            raw += bytes([min(255, r), min(255, g), min(255, b)])
    idat = zlib.compress(raw, 9)
    with open(path, "wb") as f:
        f.write(sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b""))


SCENE_PROMPT: Dict[str, str] = {
    "plaza": "黄昏的海边广场，钟楼，暖光",
    "pier": "老旧的木码头，渔船，咸湿海风",
    "apartment": "临海公寓的房间，窗边绿植，柔纱窗帘",
    "post": "小岛邮局，木质邮筒，邮票",
    "farm": "山谷农场，菜地，夕阳",
    "beach": "月牙形沙滩，潮水，贝壳",
    "lighthouse": "海边老灯塔，夜晚灯光",
    "foodstreet": "海边食街，暖黄灯笼，烟火气",
}


def _today_start(now: int) -> int:
    lt = time.localtime(now / 1000.0)
    return int(time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1)) * 1000)


# ---------- 公开视图（给 API / SSE 复用） ----------
def model_view(config: Config, model_id: str) -> Optional[Dict[str, Any]]:
    for m in config.models:
        if m.id == model_id:
            d = m.public_dict()
            d["displayName"] = d.get("name")
            return d
    return None


def location_name(config: Config, loc_id: str) -> str:
    return (config.location_map().get(loc_id) or {}).get("name", loc_id or "")


def postcard_view(config: Config, pc: Dict[str, Any]) -> Dict[str, Any]:
    mv = model_view(config, pc.get("model_id", "")) or {}
    return {
        "id": pc["id"],
        "modelId": pc["model_id"],
        "modelName": mv.get("name", ""),
        "avatar": mv.get("avatar", ""),
        "ts": pc["ts"],
        "location": pc.get("location", ""),
        "locationName": location_name(config, pc.get("location", "")),
        "message": pc.get("message", ""),
        "image": "/postcards/" + pc["image_path"] if pc.get("image_path") else "",
        "serial": pc.get("serial", 0),
        "stamp": pc.get("stamp", "暖屿·星港"),
        "direction": pc.get("direction", "outbound"),
        "read": bool(pc.get("read")),
    }


def activity_view(config: Config, a: Dict[str, Any]) -> Dict[str, Any]:
    mv = model_view(config, a.get("model_id", "")) or {}
    return {
        "id": a["id"],
        "modelId": a["model_id"],
        "modelName": mv.get("name", ""),
        "avatar": mv.get("avatar", ""),
        "ts": a["ts"],
        "location": a.get("location", ""),
        "locationName": location_name(config, a.get("location", "")),
        "text": a.get("text", ""),
        "delta": a.get("delta") or {},
        "source": a.get("source", "schedule"),
    }


def state_view(config: Config, st: Dict[str, Any]) -> Dict[str, Any]:
    mv = model_view(config, st.get("model_id", "")) or {}
    return {
        "modelId": st["model_id"],
        "modelName": mv.get("name", ""),
        "avatar": mv.get("avatar", ""),
        "persona": mv.get("persona", ""),
        "location": st.get("location", ""),
        "locationName": location_name(config, st.get("location", "")),
        "activity": st.get("activity", ""),
        "mood": st.get("mood", 70),
        "stamina": st.get("stamina", 80),
        "satiety": st.get("satiety", 70),
        "cleanliness": st.get("cleanliness", 80),
        "coins": st.get("coins", 0),
        "lastTick": st.get("last_tick", 0),
    }


class GenService:
    def __init__(self, store: Store, config: Config, memory=None,
                 events=None, now: Optional[Callable[[], int]] = None) -> None:
        self.store = store
        self.config = config
        self.memory = memory
        self.events = events
        self._now = now or (lambda: int(time.time() * 1000))
        self._lock = threading.Lock()

    # ---------- 模型选择 ----------
    def _model_by_id(self, model_id: str) -> Optional[ModelConfig]:
        for m in self.config.models:
            if m.id == model_id:
                return m
        return None

    def _text_model(self, model_id: Optional[str] = None) -> Optional[ModelConfig]:
        if model_id:
            m = self._model_by_id(model_id)
            if m:
                return m
        for m in self.config.models:
            if m.is_real():
                return m
        return self.config.models[0] if self.config.models else None

    # ---------- 文生图（扮演线独立配置） ----------
    def _image_conf(self) -> Optional[Dict[str, Any]]:
        # 工作项目与扮演分开：只读 config.image，绝不借用聊天模型的凭据。
        img = getattr(self.config, "image", None)
        return img if image_ready(img) else None

    def gen_image(self, prompt: str, out_path: str) -> Tuple[str, bool]:
        """返回 (保存路径, 是否降级占位)。不抛未捕获异常。"""
        if os.path.exists(out_path) and os.path.getsize(out_path) > 0:
            return out_path, False  # 已生成，不重复调用
        conf = self._image_conf()
        if not conf:
            make_placeholder_png(out_path)
            return out_path, True
        try:
            base = str(conf["baseUrl"]).rstrip("/")
            url = base + ("/images/generations" if base.endswith("/v1") or base.endswith("/v3")
                          else "/v1/images/generations")
            body = json.dumps({
                "model": conf["model"],
                "prompt": prompt, "n": 1,
                "size": str(conf.get("size") or "1024x1024"),
                "response_format": "b64_json",
            }).encode("utf-8")
            req = urllib.request.Request(url, data=body, headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {conf['apiKey']}",
            })
            timeout = int(conf.get("timeoutSec") or 90)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read())
            item = (data.get("data") or [{}])[0]
            if item.get("b64_json"):
                with open(out_path, "wb") as f:
                    f.write(base64.b64decode(item["b64_json"]))
            elif item.get("url"):
                with urllib.request.urlopen(item["url"], timeout=timeout) as r:
                    with open(out_path, "wb") as f:
                        f.write(r.read())
            else:
                raise GenError("images 响应无 url/b64_json")
            if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
                raise GenError("图片写入失败")
            return out_path, False
        except Exception:
            make_placeholder_png(out_path)
            return out_path, True

    # ---------- 文案生成 ----------
    def gen_text(self, prompt: str, model_id: Optional[str] = None) -> str:
        model = self._text_model(model_id)
        if not model:
            raise GenError("无可用模型")
        adapter = get_adapter(model.adapter)
        try:
            return (adapter.generate([{"role": "user", "content": prompt}], model) or "").strip()
        except Exception as e:  # noqa: BLE001
            raise GenError(str(e))

    # ---------- 记忆召回 ----------
    def _memory_text(self, model_id: str, query: str, limit: int = 3) -> str:
        if not self.memory:
            return ""
        try:
            mems = self.memory.recall(query, scopes=[f"islander:{model_id}", "personal"], limit=limit)
        except Exception:  # noqa: BLE001
            mems = []
        return "\n".join(f"- {m}" for m in mems) if mems else ""

    # ---------- 限频计数（按当天 DB 实际记录数） ----------
    def _under_limit(self, model_id: str, kind: str) -> bool:
        today = _today_start(self._now())
        if kind == "postcard":
            max_n = int((self.config.life or {}).get("postcardPerIslanderPerDay", 1))
            rows = self.store.list_postcards(model_id, since=today, limit=200)
            # 只统计岛民主动寄出的，用户寄来的不占配额
            return sum(1 for p in rows if p.get("direction") == "outbound") < max_n
        max_n = int((self.config.life or {}).get("activityGenPerIslanderPerDay", 2))
        acts = self.store.list_activities(model_id, since=today, limit=50)
        return sum(1 for a in acts if a.get("source") == "llm") < max_n

    # ---------- 明信片生成 ----------
    def generate_postcard(self, model_id: str, now: Optional[int] = None) -> Optional[Dict[str, Any]]:
        now = now if now is not None else self._now()
        model = self._model_by_id(model_id)
        if not model:
            return None
        with self._lock:
            if not self._under_limit(model_id, "postcard"):
                return None
            st = self.store.get_state(model_id) or {}
            loc_id = st.get("location") or (self.config.locations[0]["id"] if self.config.locations else "")
            loc_name = location_name(self.config, loc_id)
            mem = self._memory_text(model_id, f"{model.name} 今天做了什么 想对朋友说什么", 3)
            prompt = (
                f"你是小岛居民「{model.name}」（{model.persona or '温暖治愈'}），"
                f"刚在「{loc_name}」拍了一张照片，准备寄给一位朋友。"
                f"请写明信片留言：一到两句话，温暖、有生活气息、带具体细节。"
            )
            if mem:
                prompt += f"\n（可参考近期记忆，自然呼应即可）\n{mem}"
            try:
                message = self.gen_text(prompt, model_id) or "今天的海很好看。"
            except GenError:
                message = f"今天在{loc_name}，想起了你。"
            serial = self.store.next_postcard_serial(model_id)
            img_name = f"{model_id}_{serial}.png"
            img_dir = os.path.join(self.config.data_dir, "postcards")
            os.makedirs(img_dir, exist_ok=True)
            img_path = os.path.join(img_dir, img_name)
            scene = SCENE_PROMPT.get(loc_id, "温暖治愈的海边小岛风景")
            # 扮演线：只用 name/persona 塑造画面，绝不混入 work_name/role/work_avatar 等工作身份
            vibe = (model.persona or "温暖治愈").split("，")[0][:24]
            img_prompt = (
                f"二次元美少女小岛居民「{model.name}」（{vibe}）在{loc_name}，{scene}，"
                f"暖色调，治愈系插画风格，细腻光影"
            )
            self.gen_image(img_prompt, img_path)
            pc_id = new_id("pc_")
            stamp = f"暖屿·{loc_name}"
            pc = self.store.add_postcard(pc_id, model_id, now, loc_id, message,
                                          img_name, serial, stamp=stamp)
            if self.events:
                self.events.publish(None, "postcard.new", postcard_view(self.config, pc))
            return pc

    # ---------- 个性化行迹生成 ----------
    def generate_activity(self, model_id: str, now: Optional[int] = None) -> Optional[Dict[str, Any]]:
        now = now if now is not None else self._now()
        model = self._model_by_id(model_id)
        if not model:
            return None
        with self._lock:
            if not self._under_limit(model_id, "activity"):
                return None
            st = self.store.get_state(model_id) or {}
            loc_id = st.get("location") or (self.config.locations[0]["id"] if self.config.locations else "")
            loc_name = location_name(self.config, loc_id)
            mem = self._memory_text(model_id, f"{model.name} 最近在做什么", 3)
            prompt = (
                f"你是小岛居民「{model.name}」，此刻在「{loc_name}」。"
                f"用一句话描述你正在做的事，温暖有画面感，不超过 30 字。"
            )
            if mem:
                prompt += f"\n（可参考近期记忆）\n{mem}"
            try:
                text = self.gen_text(prompt, model_id) or f"在{loc_name}待着。"
            except GenError:
                text = f"在{loc_name}发呆。"
            a = self.store.add_activity(model_id, now, loc_id, text,
                                        delta={"mood": 2}, source="llm")
            if self.events:
                self.events.publish(None, "whereabouts.new", activity_view(self.config, a))
            return a
