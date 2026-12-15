"""应用容器：持有配置与各核心单例，供 server 与 api 共享。"""

from __future__ import annotations

import logging
import os
import threading

from . import logs, runtime
from .bilibili import BiliService
from .ccms import CcmsMemory, is_available as ccms_available
from .config import Config, load_config
from .events import EventBus
from .gen import GenService
from .life import LifeEngine
from .memory import MemoryService
from .orchestrator import Orchestrator
from .personas_store import apply_overrides, load_overrides
from .qq import QqService
from .ratelimit import RateLimiter
from .store import Store


def build_memory(store: Store, config: Config):
    """按配置装配记忆服务：CCMS 认知引擎或内置实现。

    CCMS 不可用（未装 Node / 缺桥接脚本）时直接退回内置实现并告警，
    不会让应用启动失败。
    """
    settings = config.memory or {}
    if str(settings.get("engine") or "builtin").lower() != "ccms":
        return MemoryService(store)
    if not ccms_available():
        logging.getLogger("warmharbor.ccms").warning(
            "CCMS 认知记忆引擎不可用（缺少 node 或桥接脚本），本次使用内置记忆库")
        return MemoryService(store)
    sub = str(settings.get("dataDir") or "ccms")
    data_dir = sub if os.path.isabs(sub) else os.path.join(config.data_dir, sub)
    return CcmsMemory(store, data_dir, timeout=float(settings.get("timeoutSec") or 25))


class App:
    def __init__(self, config: Config | None = None):
        self.config: Config = config or load_config()
        os.makedirs(self.config.data_dir, exist_ok=True)
        # 人格 / 姓名：先记录默认值，再合并用户覆盖（重启后依然生效）
        self.persona_defaults = {m.id: m.persona for m in self.config.models}
        self.name_defaults = {m.id: m.name for m in self.config.models}
        apply_overrides(self.config.models, load_overrides(self.config.data_dir))
        self.store = Store(os.path.join(self.config.data_dir, "warmharbor.db"))
        self.events = EventBus(self.store)
        self.memory = build_memory(self.store, self.config)
        if getattr(self.memory, "engine", "") == "ccms":
            # 预热：把 Node 桥接的冷启动开销挪到启动阶段，别让第一条门外的消息替我们等
            threading.Thread(target=self._warm_memory, daemon=True,
                             name="ccms-warm").start()
        self.orchestrator = Orchestrator(self.store, self.events, self.config,
                                          memory=self.memory)
        self.life = LifeEngine(self.store, self.config)
        self.gen = GenService(self.store, self.config, memory=self.memory,
                              events=self.events)
        # 外部通道：QQ（OneBot 适配）/ B 站（账号级同步）
        self.qq = QqService(self.store, self.config, memory=self.memory,
                            gen=self.gen, events=self.events)
        self.bili = BiliService(self.store, self.config)
        # 运行参数（限流 / 日志级别）优先取数据目录中的保存值
        self.runtime = runtime.load(self.config.data_dir, {
            "logLevel": os.environ.get("LOG_LEVEL", "INFO").upper(),
            "rateLimitPerMinute": self.config.rate_limit_per_minute,
            "rateLimitBurst": self.config.rate_limit_burst,
        })
        logs.setup(self.runtime["logLevel"])
        self.limiter = RateLimiter(self.runtime["rateLimitPerMinute"],
                                   self.runtime["rateLimitBurst"])
        logging.getLogger("warmharbor").info(
            "应用初始化完成：模型 %d 个（真实 %d），记忆引擎 %s，数据目录 %s",
            len(self.config.models),
            sum(1 for m in self.config.models if m.is_real()),
            getattr(self.memory, "engine", "builtin"),
            self.config.data_dir,
        )

    def _warm_memory(self) -> None:
        """后台预热记忆引擎（目前只有 CCMS 需要起 Node 子进程）。"""
        try:
            self.memory.status("personal")
        except Exception:  # noqa: BLE001
            pass

    def close(self) -> None:
        """释放后台线程与子进程（CCMS 桥接 / B 站轮询）。"""
        try:
            self.bili.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.orchestrator.shutdown()
        except Exception:  # noqa: BLE001
            pass
        closer = getattr(self.memory, "close", None)
        if callable(closer):
            try:
                closer()
            except Exception:  # noqa: BLE001
                pass

    def reload_config(self) -> None:
        self.config = load_config()
        apply_overrides(self.config.models, load_overrides(self.config.data_dir))
        self.orchestrator.update_config(self.config)
        self.life.config = self.config
        self.gen.config = self.config
