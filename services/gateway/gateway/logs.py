"""运行日志：环形缓冲（管理台实时查看）+ 可选滚动文件。

设计目标：
- 不引入第三方依赖，默认只记录 INFO 及以上；
- 管理台通过 /api/admin/logs 拉取最近日志，支持级别过滤与关键字搜索；
- 文件日志按大小滚动，默认 1MB × 3 份，避免无限增长。
"""

from __future__ import annotations

import collections
import logging
import os
import threading
import time
from logging.handlers import RotatingFileHandler
from typing import Dict, List, Optional

LOGGER_NAME = "warmharbor"
MAX_ENTRIES = 800
LEVEL_ORDER = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]

_handler: Optional["RingBufferHandler"] = None
_file_handler: Optional[RotatingFileHandler] = None
_file_path: str = ""
_lock = threading.Lock()
_seq = 0


class RingBufferHandler(logging.Handler):
    """把日志条目放进定长环形缓冲，供管理台读取。"""

    def __init__(self, capacity: int = MAX_ENTRIES):
        super().__init__()
        self.buffer = collections.deque(maxlen=capacity)
        self.buffer_lock = threading.Lock()

    def emit(self, record: logging.LogRecord) -> None:
        global _seq
        try:
            message = record.getMessage()
            if record.exc_info and not record.exc_text:
                record.exc_text = self.formatException(record.exc_info)
            if record.exc_text:
                message = message + "\n" + record.exc_text
        except Exception:  # noqa: BLE001
            message = str(record.msg)
        with self.buffer_lock:
            _seq += 1
            self.buffer.append({
                "id": _seq,
                "time": int(record.created * 1000),
                "level": record.levelname,
                "logger": record.name,
                "message": message,
            })

    def snapshot(self, level: Optional[str] = None, limit: int = 200,
                 query: str = "") -> List[Dict]:
        """按级别阈值 + 关键字过滤，返回最近的 limit 条（时间正序）。"""
        min_rank = 0
        if level:
            lv = str(level).upper()
            min_rank = LEVEL_ORDER.index(lv) if lv in LEVEL_ORDER else 0
        q = (query or "").strip().lower()
        with self.buffer_lock:
            items = list(self.buffer)
        out = []
        for item in items:
            lv = item["level"] if item["level"] in LEVEL_ORDER else "INFO"
            if LEVEL_ORDER.index(lv) < min_rank:
                continue
            if q and q not in item["message"].lower() and q not in item["logger"].lower():
                continue
            out.append(item)
        return out[-max(1, min(limit, MAX_ENTRIES)):]

    def clear(self) -> int:
        with self.buffer_lock:
            count = len(self.buffer)
            self.buffer.clear()
        return count


def setup(level: Optional[str] = None) -> RingBufferHandler:
    """初始化暖屿日志器（幂等）。"""
    global _handler
    logger = logging.getLogger(LOGGER_NAME)
    with _lock:
        if _handler is None:
            _handler = RingBufferHandler()
            _handler.setFormatter(logging.Formatter("%(message)s"))
            logger.addHandler(_handler)
        logger.propagate = False
        lv = (level or os.environ.get("LOG_LEVEL") or "INFO").upper()
        logger.setLevel(getattr(logging, lv, logging.INFO))
    return _handler


def attach_file(data_dir: str, max_bytes: int = 1_000_000, backups: int = 3) -> str:
    """挂载滚动文件日志，返回日志文件路径（重复调用只挂一次）。"""
    global _file_handler, _file_path
    path = os.path.join(data_dir, "logs", "warmharbor.log")
    logger = logging.getLogger(LOGGER_NAME)
    with _lock:
        if _file_handler is not None and _file_path == path:
            return path
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            handler = RotatingFileHandler(path, maxBytes=max_bytes, backupCount=backups,
                                          encoding="utf-8", delay=True)
            handler.setFormatter(logging.Formatter(
                "%(asctime)s %(levelname)-8s %(name)s %(message)s",
                datefmt="%Y-%m-%d %H:%M:%S",
            ))
            logger.addHandler(handler)
            if _file_handler is not None:
                logger.removeHandler(_file_handler)
                _file_handler.close()
            _file_handler = handler
            _file_path = path
        except OSError:
            pass
    return path


def file_path() -> str:
    return _file_path


def status() -> Dict:
    logger = logging.getLogger(LOGGER_NAME)
    handler = _handler
    count = 0
    if handler is not None:
        with handler.buffer_lock:
            count = len(handler.buffer)
    return {
        "level": logging.getLevelName(logger.level),
        "count": count,
        "capacity": MAX_ENTRIES,
        "file": _file_path,
        "levels": LEVEL_ORDER,
    }


def snapshot(level: Optional[str] = None, limit: int = 200, query: str = "") -> List[Dict]:
    handler = _handler or setup()
    return handler.snapshot(level=level, limit=limit, query=query)


def clear() -> int:
    handler = _handler or setup()
    return handler.clear()


def set_level(level: str) -> str:
    lv = str(level or "").upper()
    if lv not in LEVEL_ORDER:
        lv = "INFO"
    logging.getLogger(LOGGER_NAME).setLevel(getattr(logging, lv))
    logging.getLogger(LOGGER_NAME).info("日志级别调整为 %s", lv)
    return lv


def log_startup(version: str, port: int, host: str) -> None:
    logging.getLogger(LOGGER_NAME).info("暖屿网关启动：version=%s host=%s port=%s pid=%s",
                                        version, host, port, os.getpid())


def now_ms() -> int:
    return int(time.time() * 1000)
