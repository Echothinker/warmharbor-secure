"""视频公开搜索代理：调用官方公开搜索接口，失败降级为搜索直达。

诚实边界：数据来自官方公开接口，点击跳官方播放页；不内嵌播放、不抓取登录态内容。
"""

from __future__ import annotations

import html
import json
import re
import urllib.parse
import urllib.request
from typing import List, Dict, Any

from . import server

PLATFORMS = {
    "bilibili": {"name": "B站", "search_url": "https://search.bilibili.com/all?keyword={q}"},
    "douyin": {"name": "抖音", "search_url": "https://www.douyin.com/search/{q}"},
    "qq": {"name": "QQ视频", "search_url": "https://v.qq.com/x/search/?q={q}"},
}

_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
       "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36")


def _clean(text) -> str:
    if not text:
        return ""
    text = re.sub(r"<[^>]+>", "", str(text))  # 去除高亮标签如 <em class="keyword">
    return html.unescape(text).strip()


def _normalize_url(url: str) -> str:
    if not url:
        return ""
    if url.startswith("//"):
        return "https:" + url
    if url.startswith("http://"):
        return "https://" + url[len("http://"):]
    return url


def _embed_url(bvid: str) -> str:
    """B站官方内嵌播放器地址（站内观看用）；无 bvid 返回空串。"""
    if not bvid:
        return ""
    return (f"https://player.bilibili.com/player.html?bvid={bvid}"
            "&autoplay=0&high_quality=1")


def _search_bilibili(q: str) -> List[Dict[str, Any]]:
    url = ("https://api.bilibili.com/x/web-interface/search/type"
           "?search_type=video&keyword=" + urllib.parse.quote(q))
    req = urllib.request.Request(url, headers={
        "User-Agent": _UA,
        "Referer": "https://search.bilibili.com/",
        "Accept": "application/json",
    })
    with urllib.request.urlopen(req, timeout=12) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if data.get("code") != 0:
        return []
    result = (data.get("data") or {}).get("result") or []
    items = []
    for it in result[:20]:
        bvid = it.get("bvid") or ""
        arcurl = it.get("arcurl") or ""
        play_url = _normalize_url(arcurl) or (f"https://www.bilibili.com/video/{bvid}" if bvid else "")
        items.append({
            "title": _clean(it.get("title")),
            "cover": _normalize_url(it.get("pic")),
            "author": _clean(it.get("author")),
            "plays": it.get("play"),
            "duration": it.get("duration"),
            "url": play_url,
            "source": "B站公开搜索",
            "degraded": False,
            "bvid": bvid,
            "embedUrl": _embed_url(bvid),
        })
    return items


def _fmt_duration(value) -> str:
    """B站时长可能是秒数或 mm:ss 字符串，统一成 mm:ss。"""
    if value is None or value == "":
        return ""
    try:
        total = int(float(value))
    except (TypeError, ValueError):
        return str(value)
    minutes, seconds = divmod(max(0, total), 60)
    if minutes >= 60:
        hours, minutes = divmod(minutes, 60)
        return f"{hours}:{minutes:02d}:{seconds:02d}"
    return f"{minutes}:{seconds:02d}"


def _popular_bilibili() -> List[Dict[str, Any]]:
    """B站综合热门（公开接口），用于视频广场「推荐」默认流。"""
    req = urllib.request.Request(
        "https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1",
        headers={"User-Agent": _UA, "Referer": "https://www.bilibili.com/",
                 "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=12) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if data.get("code") != 0:
        return []
    rows = (data.get("data") or {}).get("list") or []
    items = []
    for it in rows[:20]:
        bvid = it.get("bvid") or ""
        owner = it.get("owner") or {}
        stat = it.get("stat") or {}
        items.append({
            "title": _clean(it.get("title")),
            "cover": _normalize_url(it.get("pic")),
            "author": _clean(owner.get("name")),
            "plays": stat.get("view"),
            "duration": _fmt_duration(it.get("duration")),
            "url": _normalize_url(it.get("short_link_v2")) or
                   (f"https://www.bilibili.com/video/{bvid}" if bvid else ""),
            "source": "B站热门",
            "degraded": False,
            "bvid": bvid,
            "embedUrl": _embed_url(bvid),
        })
    return items


_SEARCHERS: Dict[str, Any] = {
    "bilibili": _search_bilibili,
}


def _degrade_card(platform: str, q: str) -> Dict[str, Any]:
    info = PLATFORMS[platform]
    return {
        "title": f"在{info['name']}搜索「{q}」",
        "cover": "",
        "author": info["name"],
        "plays": None,
        "duration": None,
        "url": info["search_url"].format(q=urllib.parse.quote(q)),
        "source": f"{info['name']}搜索直达",
        "degraded": True,
        "bvid": "",
        "embedUrl": "",
    }


def search(platform: str, q: str) -> Dict[str, Any]:
    platform = (platform or "bilibili").lower()
    if platform not in PLATFORMS:
        raise ValueError("unknown_platform")
    info = PLATFORMS[platform]
    q = (q or "").strip()
    want_popular = platform == "bilibili" and q in ("", "推荐", "热门", "热门推荐")
    if want_popular:
        q = "热门"
    items: List[Dict[str, Any]] = []
    degraded = False
    try:
        if want_popular:
            items = _popular_bilibili()
        else:
            fn = _SEARCHERS.get(platform)
            if fn:
                items = fn(q)
        # 无搜索器（如抖音/QQ）或返回空 → 降级为搜索直达
        if not items:
            degraded = True
    except Exception:
        degraded = True
    if degraded:
        items = [_degrade_card(platform, q)]
    # 统一归一化（幂等）：保证 cover/url 始终为 https 绝对地址
    for it in items:
        it["cover"] = _normalize_url(it.get("cover", ""))
        it["url"] = _normalize_url(it.get("url", ""))
        it.setdefault("bvid", "")
        it.setdefault("embedUrl", "")
    return {
        "platform": platform,
        "platformName": info["name"],
        "items": items,
        "degraded": degraded,
    }


def _video_search(handler, parsed) -> None:
    from urllib.parse import parse_qs
    qs = parse_qs(parsed.query)
    platform = (qs.get("platform") or ["bilibili"])[0]
    q = (qs.get("q") or ["推荐"])[0][:60]
    try:
        handler.send_json(200, search(platform, q))
    except ValueError:
        handler.send_json(400, {"error": "unknown_platform", "platform": platform})


server.register_route("GET", "/api/video/search", _video_search)
