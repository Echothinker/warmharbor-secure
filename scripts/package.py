"""打包暖屿为 dist/warmharbor.zip，排除旧代码、运行数据与密钥。

用法：
    python scripts/package.py
"""

import os
import sys
import zipfile
import hashlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
ZIP = os.path.join(DIST, "warmharbor.zip")

# 排除的目录名（任意层级）
EXCLUDE_DIRS = {"_legacy", "data", "dist", ".trae", ".git", "__pycache__", "node_modules", "tools"}
# 排除的文件后缀
EXCLUDE_EXTS = (".pyc", ".pyo", ".db")
# 精确排除的相对路径（正斜杠）—— 真实密钥不打包
EXCLUDE_FILES = {"config/config.json"}


def should_skip(rel: str) -> bool:
    norm = rel.replace("\\", "/")
    parts = norm.split("/")
    if any(p in EXCLUDE_DIRS for p in parts):
        return True
    if norm in EXCLUDE_FILES:
        return True
    if norm.lower().endswith(EXCLUDE_EXTS):
        return True
    return False


def main() -> None:
    os.makedirs(DIST, exist_ok=True)
    if os.path.exists(ZIP):
        try:
            os.remove(ZIP)
        except PermissionError:
            print("错误：旧的 dist/warmharbor.zip 被占用，请关闭后重试。", file=sys.stderr)
            sys.exit(1)

    count = 0
    with zipfile.ZipFile(ZIP, "w", zipfile.ZIP_DEFLATED) as z:
        for dirpath, dirnames, filenames in os.walk(ROOT):
            dirnames[:] = [d for d in dirnames if d not in EXCLUDE_DIRS]
            for fn in filenames:
                full = os.path.join(dirpath, fn)
                rel = os.path.relpath(full, ROOT)
                if should_skip(rel):
                    continue
                z.write(full, rel)
                count += 1

    size = os.path.getsize(ZIP)
    print(f"已打包：{ZIP}")
    print(f"文件数：{count}，大小：{size/1024:.1f} KB")

    # 自检：确认未打包密钥与旧代码
    bad = []
    with zipfile.ZipFile(ZIP) as z:
        names = z.namelist()
        if any(n.replace("\\", "/") == "config/config.json" for n in names):
            bad.append("config/config.json")
        if any(n.startswith("_legacy/") for n in names):
            bad.append("_legacy/")
        if any("__pycache__" in n for n in names):
            bad.append("__pycache__")
    if bad:
        print("警告：打包包含不应存在的内容：", bad, file=sys.stderr)
        sys.exit(1)
    print("自检通过：未包含密钥 / 旧代码 / 缓存。")

    # 生成 SHA-256 校验文件
    h = hashlib.sha256()
    with open(ZIP, "rb") as f:
        for chunk in iter(lambda: f.read(8192), b""):
            h.update(chunk)
    digest = h.hexdigest()
    with open(ZIP + ".sha256", "w", encoding="utf-8") as f:
        f.write(digest + "  warmharbor.zip\n")
    print("SHA-256：", digest)


if __name__ == "__main__":
    main()
