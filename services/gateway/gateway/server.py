"""HTTP 服务：同源托管 PWA 静态文件 + /api/* 路由分发 + 限流/认证 guard。"""

from __future__ import annotations

import json
import logging
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, List, Tuple
from urllib.parse import urlparse

from . import __version__, auth, logs, util
from .app import App
from .config import Config, load_config, project_root

log = logging.getLogger("warmharbor.http")

# 路由表：(method, pattern, func)
_ROUTES: List[Tuple[str, str, Callable]] = []
_ROUTES_LOCK = threading.Lock()


def register_route(method: str, pattern: str, func: Callable) -> None:
    with _ROUTES_LOCK:
        _ROUTES.append((method.upper(), pattern, func))


def _match(method: str, path: str):
    with _ROUTES_LOCK:
        routes = list(_ROUTES)
    for m, pat, func in routes:
        if m != method:
            continue
        if pat == path:
            return func
        if pat.endswith("*") and path.startswith(pat[:-1]):
            return func
    return None


class GatewayHandler(BaseHTTPRequestHandler):
    server_version = "WarmHarbor/1.1"
    mobile_dir: str = "."
    admin_dir: str = "."
    avatar_dir: str = "."
    upload_dir: str = "."
    postcard_dir: str = "."
    config: Config = None  # type: ignore
    app: App = None  # type: ignore

    def log_message(self, fmt, *args):  # noqa: N802
        pass

    def handle_one_request(self):  # noqa: N802
        """吞掉客户端主动断开（刷新 / 关闭 SSE）产生的连接异常，避免刷屏。"""
        try:
            super().handle_one_request()
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            self.close_connection = True

    # ---- 响应辅助 ----
    def send_json(self, status: int, obj, extra_headers=None) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except OSError:
            pass

    def read_json_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None

    # ---- guard：限流 + 认证 ----
    def _guard(self, allow_query_token: bool = False) -> bool:
        app = self.app
        if app is None:
            return True
        ip = auth.client_ip(self)
        allowed, retry = app.limiter.allow(ip)
        if not allowed:
            self.send_json(429, {"error": "rate_limited"}, {"Retry-After": str(retry)})
            return False
        return auth.check_auth(self, app.config, allow_query_token=allow_query_token)

    # ---- 静态文件 ----
    def serve_static(self, path: str, base_dir: str | None = None) -> None:
        rel = path.lstrip("/")
        if rel == "":
            rel = "index.html"
        base_dir = base_dir or self.mobile_dir
        full = os.path.normpath(os.path.join(base_dir, rel))
        base = os.path.abspath(base_dir)
        if not full.startswith(base + os.sep) and full != base:
            self.send_json(403, {"error": "forbidden"})
            return
        if os.path.isdir(full):
            full = os.path.join(full, "index.html")
        if not os.path.isfile(full):
            self.send_json(404, {"error": "not_found", "path": path})
            return
        try:
            with open(full, "rb") as f:
                data = f.read()
        except OSError:
            self.send_json(404, {"error": "not_found"})
            return
        self.send_response(200)
        self.send_header("Content-Type", util.guess_mime(full))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.end_headers()
        try:
            self.wfile.write(data)
        except OSError:
            pass

    def _static_route(self, parsed) -> None:
        """暖屿 PWA 与 /admin/ 管理台分别从各自目录托管。"""
        path = parsed.path
        if path in ("/admin", "/admin/"):
            self.serve_static("index.html", self.admin_dir)
            return
        if path.startswith("/admin/"):
            self.serve_static(path[len("/admin/"):], self.admin_dir)
            return
        if path.startswith("/avatars/"):
            self.serve_static(path[len("/avatars/"):], self.avatar_dir)
            return
        if path.startswith("/uploads/"):
            self.serve_static(path[len("/uploads/"):], self.upload_dir)
            return
        if path.startswith("/postcards/"):
            self.serve_static(path[len("/postcards/"):], self.postcard_dir)
            return
        self.serve_static(path)

    # ---- 方法 ----
    def _dispatch_api(self, method: str, parsed) -> None:
        path = parsed.path
        # health 完全公开：不认证、不限流
        if path == "/api/health":
            func = _match(method, path)
            if func:
                func(self, parsed)
            else:
                self.send_json(404, {"error": "api_not_found", "path": path})
            return
        # 视频公开搜索：限流但免认证（公开内容，手机端无需 token 也能看）
        if path == "/api/video/search":
            app = self.app
            if app is not None:
                allowed, retry = app.limiter.allow(auth.client_ip(self))
                if not allowed:
                    self.send_json(429, {"error": "rate_limited"}, {"Retry-After": str(retry)})
                    return
            func = _match(method, path)
            if func:
                func(self, parsed)
            else:
                self.send_json(404, {"error": "api_not_found", "path": path})
            return
        # QQ OneBot 上报：第三方机器人调用，免网关 token（由 channels.qq.webhookSecret 自校验）
        if path == "/api/qq/onebot":
            app = self.app
            if app is not None:
                allowed, retry = app.limiter.allow(auth.client_ip(self))
                if not allowed:
                    self.send_json(429, {"error": "rate_limited"}, {"Retry-After": str(retry)})
                    return
            func = _match(method, path)
            if func:
                func(self, parsed)
            else:
                self.send_json(404, {"error": "api_not_found", "path": path})
            return
        allow_query = (path == "/api/events")
        # 内置测试端点：服务端适配器自调用，不认证、不限流（只回显，不含敏感信息）
        if path.startswith("/api/_test/"):
            func = _match(method, path)
            if func:
                func(self, parsed)
            else:
                self.send_json(404, {"error": "api_not_found", "path": path})
            return
        if not self._guard(allow_query_token=allow_query):
            return
        func = _match(method, path)
        if func:
            func(self, parsed)
        else:
            self.send_json(404, {"error": "api_not_found", "path": path})

    def do_GET(self):  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/"):
            log.debug("GET %s", parsed.path)
            self._dispatch_api("GET", parsed)
            return
        self._static_route(parsed)

    def do_POST(self):  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/"):
            log.debug("POST %s", parsed.path)
            self._dispatch_api("POST", parsed)
            return
        self.send_json(404, {"error": "not_found"})

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()


# ---- health 路由 ----
def _health(handler: GatewayHandler, parsed) -> None:
    cfg = handler.app.config if handler.app else load_config()
    handler.send_json(200, {
        "ok": True,
        "service": "warmharbor",
        "version": __version__,
        "authRequired": bool(cfg.gateway_token),
        "admin": "/admin/",
    })


register_route("GET", "/api/health", _health)


def serve(host: str = "0.0.0.0", port: int = 8787, mobile_dir: str | None = None,
          config: Config | None = None) -> None:
    app = App(config)
    if mobile_dir:
        app.config.mobile_dir = mobile_dir
    if host:
        app.config.host = host
    if port:
        app.config.port = port

    # 端口变化后刷新本地测试端点（Muse）的地址
    from .providers import apply_presets
    apply_presets(app.config.models, port=app.config.port)

    os.makedirs(app.config.data_dir, exist_ok=True)
    if not app.config.admin_dir:
        app.config.admin_dir = os.path.join(project_root(), "apps", "admin")
    GatewayHandler.app = app
    GatewayHandler.config = app.config
    GatewayHandler.mobile_dir = os.path.abspath(app.config.mobile_dir)
    GatewayHandler.admin_dir = os.path.abspath(app.config.admin_dir)
    GatewayHandler.avatar_dir = os.path.abspath(os.path.join(app.config.data_dir, "avatars"))
    GatewayHandler.upload_dir = os.path.abspath(os.path.join(app.config.data_dir, "uploads"))
    GatewayHandler.postcard_dir = os.path.abspath(os.path.join(app.config.data_dir, "postcards"))
    os.makedirs(GatewayHandler.avatar_dir, exist_ok=True)
    os.makedirs(GatewayHandler.upload_dir, exist_ok=True)
    os.makedirs(GatewayHandler.postcard_dir, exist_ok=True)
    logs.attach_file(app.config.data_dir)
    logs.log_startup(__version__, app.config.port, app.config.host)

    httpd = ThreadingHTTPServer((app.config.host, app.config.port), GatewayHandler)
    lan = util.discover_lan_ip()
    print("=" * 52)
    print("  暖屿 WarmHarbor 已启动")
    print("=" * 52)
    print(f"  本机访问:  http://127.0.0.1:{app.config.port}/#/chats")
    if lan != "127.0.0.1":
        print(f"  手机访问:  http://{lan}:{app.config.port}/#/chats   (与电脑同一 WiFi)")
    else:
        print("  手机访问:  未发现局域网 IP，请确认电脑已连 WiFi 后重启")
    print(f"  管理台:    http://127.0.0.1:{app.config.port}/admin/")
    print(f"  静态目录:  {GatewayHandler.mobile_dir}")
    print(f"  管理台目录: {GatewayHandler.admin_dir}")
    print(f"  数据目录:  {app.config.data_dir}")
    real_count = sum(1 for m in app.config.models if m.is_real())
    print(f"  模型:      {len(app.config.models)} 个（真实 {real_count} / 演示 {len(app.config.models)-real_count}）")
    print(f"  认证:      {'开启 (GATEWAY_TOKEN)' if app.config.gateway_token else '关闭（仅本机/局域网）'}")
    print("  按 Ctrl+C 停止服务")
    print("=" * 52)
    app.life.start()
    bili = getattr(app, "bili", None)
    if bili is not None:
        try:
            bili.start()
        except Exception as exc:  # noqa: BLE001
            logging.getLogger("warmharbor").warning("B 站同步线程未启动：%s", exc)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n正在停止服务...")
    finally:
        app.life.stop()
        if bili is not None:
            bili.stop()
        joined = app.orchestrator.shutdown()
        closer = getattr(app.memory, "close", None)
        if callable(closer):
            closer()
        app.store.close()
        httpd.server_close()
        logging.getLogger("warmharbor").info("暖屿网关已停止（worker joined=%s）", joined)
        print("已停止。")
