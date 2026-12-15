"""pytest 全局配置：将 services/gateway 加入导入路径。

让 `python -m pytest` 在项目根目录即可运行全部测试，无需手动设置 PYTHONPATH。
"""

import os
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
GATEWAY = os.path.join(ROOT, "services", "gateway")
for path in (ROOT, GATEWAY):
    if path not in sys.path:
        sys.path.insert(0, path)
