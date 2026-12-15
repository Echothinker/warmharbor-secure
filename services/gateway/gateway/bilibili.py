"""B 站账号级同步：观看历史 + 收藏夹 → 本地视频时间线。

- 只读，只拉「你自己的」数据：cookie 从 `data/bilibili.json`（运行期写入，权限收紧）
  或 `config.channels.bilibili.cookie` 读取，不会下发给前端。
- 未配置 cookie 时 `configured()` 为假，同步返回 `{ok:false, reason:'not_configured'}`，不抛错。
- 结果写入既有 `video_history` 表（按 url 去重，保留首次出现时间），潮汐/小屋直接可读。
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

from .config import Config
from .store import Store, new_id

log = logging.getLogger("warmharbor.bilibili")

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/122.0 Safari/537.36")
API = "https://api.bilibili.com"
RUNTIME_FILE = "bilibili.json"


class BiliError(RuntimeError):
    pass


def _get(path: str, cookie: str, params: Optional[Dict[str, Any]] = None,
         timeout: float = 12.0) -> Dict[str, Any]:
    url = API + path
    if params:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Referer": "https://www.bilibili.com/",
        "Cookie": cookie,
        "Accept": "application/json, text/plain, */*",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError) as e:
        raise BiliError(f"请求失败：{e}") from e
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise BiliError("返回不是合法 JSON") from e
    code = data.get("code")
    if code not in (0, None):
        if code == -101:
            raise BiliError("cookie 已失效或未登录（-101）")
        raise BiliError(f"接口返回 code={code} {data.get('message') or ''}".strip())
    return data.get("data") or {}


def _cover(url: str) -> str:
    u = str(url or "").strip()
    if u.startswith("//"):
        return "https:" + u
    return u


class BiliService:
    def __init__(self, store: Store, config: Config):
        self.store = store
        self.config = config
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._last: Dict[str, Any] = {}

    # ---------- 配置 ----------
    @property
    def cfg(self) -> Dict[str, Any]:
        return (self.config.channels or {}).get("bilibili") or {}

    def _runtime_path(self) -> str:
        return os.path.join(self.config.data_dir, RUNTIME_FILE)

    def _read_runtime(self) -> Dict[str, Any]:
        try:
            with open(self._runtime_path(), encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_runtime(self, data: Dict[str, Any]) -> None:
        path = self._runtime_path()
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass

    def cookie(self) -> str:
        return str(self._read_runtime().get("cookie") or self.cfg.get("cookie") or "").strip()

    def set_cookie(self, cookie: str) -> Dict[str, Any]:
        """运行期写入 cookie（只落本机 data 目录，不进 config.json）。"""
        cookie = str(cookie or "").strip()
        data = self._read_runtime()
        if cookie:
            data["cookie"] = cookie
        else:
            data.pop("cookie", None)
        data["savedAt"] = int(time.time() * 1000)
        self._write_runtime(data)
        return {"saved": bool(cookie)}

    def configured(self) -> bool:
        return bool(self.cfg.get("enabled")) and bool(self.cookie())

    # ---------- 状态 ----------
    def status(self) -> Dict[str, Any]:
        runtime = self._read_runtime()
        items = [v for v in self.store.list_video_history(200)
                 if str(v.get("platform") or "") == "bilibili-sync"]
        return {
            "enabled": bool(self.cfg.get("enabled")),
            "configured": self.configured(),
            "hasCookie": bool(self.cookie()),
            "cookieSavedAt": runtime.get("savedAt") or 0,
            "mid": runtime.get("mid") or "",
            "uname": runtime.get("uname") or "",
            "syncIntervalSec": int(self.cfg.get("syncIntervalSec") or 1800),
            "syncedCount": len(items),
            "last": self._last,
        }

    # ---------- 同步 ----------
    def whoami(self) -> Dict[str, Any]:
        cookie = self.cookie()
        if not cookie:
            raise BiliError("未配置 cookie")
        data = _get("/x/web-interface/nav", cookie)
        if not data.get("isLogin"):
            raise BiliError("cookie 未登录")
        runtime = self._read_runtime()
        runtime.update({"mid": str(data.get("mid") or ""),
                        "uname": str(data.get("uname") or "")})
        self._write_runtime(runtime)
        return {"mid": runtime["mid"], "uname": runtime["uname"]}

    def _history(self) -> List[Dict[str, Any]]:
        limit = int(self.cfg.get("historyLimit") or 20)
        data = _get("/x/web-interface/history/cursor", self.cookie(),
                    {"ps": max(1, min(limit, 30)), "type": "archive"})
        out = []
        for row in data.get("list") or []:
            history = row.get("history") or {}
            bvid = str(history.get("bvid") or "")
            oid = history.get("oid")
            url = (f"https://www.bilibili.com/video/{bvid}" if bvid
                   else (f"https://www.bilibili.com/video/av{oid}" if oid else ""))
            if not url:
                continue
            out.append({
                "title": str(row.get("title") or "未命名视频"),
                "cover": _cover(row.get("cover")),
                "url": url,
                "author": str(row.get("author_name") or ""),
                "playedAt": int(history.get("view_at") or 0) * 1000 or None,
            })
        return out

    def _favorites(self) -> List[Dict[str, Any]]:
        if not bool(self.cfg.get("syncFavorites", True)):
            return []
        cookie = self.cookie()
        mid = str(self._read_runtime().get("mid") or "")
        if not mid:
            mid = str(self.whoami().get("mid") or "")
        if not mid:
            return []
        folders = _get("/x/v3/fav/folder/created/list-all", cookie, {"up_mid": mid})
        out: List[Dict[str, Any]] = []
        for folder in (folders.get("list") or [])[:5]:
            media_id = folder.get("id")
            if not media_id:
                continue
            res = _get("/x/v3/fav/resource/list", cookie,
                       {"media_id": media_id, "ps": 10, "pn": 1,
                        "platform": "web", "order": "mtime"})
            for item in (res.get("medias") or [])[:10]:
                bvid = str(item.get("bvid") or "")
                if not bvid:
                    continue
                out.append({
                    "title": str(item.get("title") or "未命名视频"),
                    "cover": _cover(item.get("cover")),
                    "url": f"https://www.bilibili.com/video/{bvid}",
                    "author": str((item.get("upper") or {}).get("name") or ""),
                    "playedAt": None,
                })
        return out

    def sync(self) -> Dict[str, Any]:
        """拉一次历史 + 收藏；返回本次新增情况。"""
        if not self.cfg.get("enabled"):
            return {"ok": False, "reason": "disabled", "added": 0}
        if not self.cookie():
            return {"ok": False, "reason": "not_configured", "added": 0}
        added, seen, errors = 0, 0, []
        try:
            who = self.whoami()
        except BiliError as e:
            self._last = {"at": int(time.time() * 1000), "ok": False, "reason": str(e)}
            return {"ok": False, "reason": str(e), "added": 0}
        for loader, label in ((self._history, "history"), (self._favorites, "favorites")):
            try:
                items = loader()
            except BiliError as e:
                errors.append(f"{label}: {e}")
                continue
            for item in items:
                seen += 1
                created = self.store.add_video_history_if_new(
                    new_id("vh_"), "bilibili-sync", item["title"][:200],
                    item["cover"][:500], item["url"][:1000], item["author"][:100],
                    played_at=item.get("playedAt"),
                )
                if created:
                    added += 1
        self._last = {
            "at": int(time.time() * 1000), "ok": True, "added": added,
            "seen": seen, "errors": errors, "uname": who.get("uname", ""),
        }
        log.info("B 站同步完成：新增 %d / 共看到 %d 条，账号 %s", added, seen, who.get("uname"))
        return {"ok": True, "added": added, "seen": seen, "errors": errors,
                "account": who}

    # ---------- 后台轮询 ----------
    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        if not self.configured():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, daemon=True, name="bili-sync")
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        interval = max(300, int(self.cfg.get("syncIntervalSec") or 1800))
        # 启动后先等一会儿，避免和应用启动抢 IO
        while not self._stop.wait(20):
            try:
                if self.cookie():
                    self.sync()
            except Exception as e:  # noqa: BLE001
                log.warning("B 站同步异常：%s", e)
            if self._stop.wait(interval):
                break
