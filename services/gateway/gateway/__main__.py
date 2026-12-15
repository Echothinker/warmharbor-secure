"""网关入口：python -m gateway 或 start.py。"""

from __future__ import annotations

import argparse

from . import server
from . import models_api   # noqa: F401  注册 /api/models
from . import chats_api    # noqa: F401  注册 chats/messages/memories/events
from . import video_search # noqa: F401  注册 /api/video/search
from . import video_history_api  # noqa: F401  注册 /api/video/history*
from . import personas_api  # noqa: F401  注册 /api/personas
from . import providers_api  # noqa: F401  注册 /api/providers
from . import muse_test     # noqa: F401  注册 /api/_test/muse*（本地测试端点）
from . import appearance_api  # noqa: F401  注册 /api/appearance
from . import uploads_api    # noqa: F401  注册 /api/uploads
from . import public_api     # noqa: F401  注册 /api/net、/api/admin/net
from . import admin_api     # noqa: F401  注册 /api/admin/*
from . import islands_api   # noqa: F401  注册 /api/islanders/*、/api/atlas、/api/postcards*
from . import channels_api  # noqa: F401  注册 /api/qq/*、/api/bilibili/*


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(prog="warmharbor", description="暖屿网关")
    parser.add_argument("--host", default=None, help="监听地址，默认 0.0.0.0")
    parser.add_argument("--port", type=int, default=None, help="端口，默认 8787")
    parser.add_argument("--mobile-dir", default=None, help="PWA 静态文件目录")
    parser.add_argument("--public", action="store_true", help="启动后开启 Cloudflare 公网隧道")
    args = parser.parse_args(argv)
    if args.public:
        from . import public_access
        from .config import load_config
        cfg = load_config()
        token = public_access.ensure_token(cfg)
        port = args.port or cfg.port or 8787
        cfg.port = port
        st = public_access.start(port)
        print(f"  公网访问:  {st.get('url') or '启动失败，请检查 cloudflared 是否安装'}")
        if token:
            print(f"  访问令牌:  {token}")
    server.serve(host=args.host, port=args.port, mobile_dir=args.mobile_dir)


if __name__ == "__main__":
    main()
