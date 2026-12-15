"""公网访问：管理 Cloudflare 快速隧道（cloudflared）。

设计取舍：
- 不内置中继服务，使用官方 cloudflared quick tunnel，无需账号；
- 二进制缺失时支持从 Cloudflare 官方 GitHub Release 下载到 tools/；
- 隧道只映射 127.0.0.1 上的本机网关，公网访问必须配合访问令牌。
"""

from __future__ import annotations

import os
import platform
import re
import secrets
import shutil
import subprocess
import threading
import time
import urllib.request

from . import util
from .config import project_root

URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
DOWNLOAD = {
    "Windows": "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe",
    "Linux": "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
}
MAX_BINARY = 160 * 1024 * 1024

_state = {"proc": None, "url": "", "error": "", "starting": False}
_lock = threading.Lock()


def binary_name() -> str:
    return "cloudflared.exe" if os.name == "nt" else "cloudflared"


def binary_path() -> str:
    local = os.path.join(project_root(), "tools", binary_name())
    if os.path.isfile(local):
        return local
    return shutil.which("cloudflared") or ""


def running() -> bool:
    proc = _state.get("proc")
    return bool(proc and proc.poll() is None)


def status(port: int) -> dict:
    alive = running()
    return {
        "available": bool(binary_path()),
        "provider": "cloudflared",
        "running": alive,
        "starting": bool(alive and _state.get("starting")),
        "url": _state.get("url", "") if alive else "",
        "error": _state.get("error", ""),
        "lan": f"http://{util.discover_lan_ip()}:{port}",
    }


def start(port: int) -> dict:
    with _lock:
        if running():
            return status(port)
        binary = binary_path()
        if not binary:
            return {**status(port), "error": "missing"}
        _state.update(url="", error="", starting=True)
        try:
            proc = subprocess.Popen(
                [binary, "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
                creationflags=(subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0),
            )
        except OSError as e:
            _state.update(starting=False, error=str(e)[:160])
            return status(port)
        _state["proc"] = proc

        def _reader() -> None:
            try:
                for line in proc.stdout:  # type: ignore[union-attr]
                    hit = URL_RE.search(line or "")
                    if hit:
                        _state["url"] = hit.group(0)
                        _state["starting"] = False
            except (OSError, ValueError):
                pass
            _state["starting"] = False
            if proc.poll() is not None and not _state.get("url"):
                _state["error"] = _state.get("error") or "tunnel_exited"

        threading.Thread(target=_reader, daemon=True).start()
        for _ in range(80):
            if _state.get("url") or proc.poll() is not None:
                break
            time.sleep(0.25)
        if not _state.get("url") and proc.poll() is not None:
            _state["error"] = "tunnel_exited"
        return status(port)


def stop() -> dict:
    with _lock:
        proc = _state.get("proc")
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=4)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    proc.kill()
                except OSError:
                    pass
        _state.update(proc=None, url="", error="", starting=False)
    return {"running": False, "url": ""}


def download_binary() -> str:
    system = platform.system()
    url = DOWNLOAD.get(system)
    if not url:
        raise RuntimeError("当前系统暂不支持自动下载，请手动安装 cloudflared")
    folder = os.path.join(project_root(), "tools")
    os.makedirs(folder, exist_ok=True)
    dest = os.path.join(folder, binary_name())
    tmp = dest + ".part"
    try:
        with urllib.request.urlopen(url, timeout=90) as resp, open(tmp, "wb") as f:
            total = 0
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_BINARY:
                    raise RuntimeError("安装包过大，已中止")
                f.write(chunk)
        os.replace(tmp, dest)
        if os.name != "nt":
            os.chmod(dest, 0o755)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return dest


def ensure_token(config) -> str:
    """公网访问必须有令牌；没有就生成并保存到数据目录，返回新令牌（已有则返回空串）。"""
    if config.gateway_token:
        return ""
    token = secrets.token_urlsafe(18)
    path = os.path.join(config.data_dir, "gateway_token.txt")
    with open(path, "w", encoding="utf-8") as f:
        f.write(token + "\n")
    config.gateway_token = token
    return token
