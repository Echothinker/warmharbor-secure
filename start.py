"""暖屿一键启动入口。

用法：
    python start.py
    python start.py --port 9000
"""

import os
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(ROOT, "services", "gateway"))

from gateway.__main__ import main  # noqa: E402

if __name__ == "__main__":
    main()
