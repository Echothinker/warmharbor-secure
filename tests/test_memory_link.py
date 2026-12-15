import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.app import App  # noqa: E402
from gateway.config import Config, ModelConfig, DEFAULT_LOCATIONS, DEFAULT_LIFE  # noqa: E402
from gateway.store import new_id  # noqa: E402


class MemoryLinkTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_memlink_")
        cfg = Config(
            data_dir=self.dir,
            models=[
                ModelConfig(id="m1", name="星澜", provider="mock"),
                ModelConfig(id="m2", name="小深", provider="mock"),
            ],
            locations=list(DEFAULT_LOCATIONS),
            life=dict(DEFAULT_LIFE),
        )
        self.app = App(cfg)

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_direct_chat_writes_islander_memory(self):
        cid = new_id("chat_")
        self.app.store.create_chat(cid, "和星澜聊聊", "direct_m1", chat_type="direct")
        self.app.orchestrator.submit_user_message(cid, "我想周末一起去老灯塔看日出")
        mems = self.app.store.list_memories("islander:m1")
        self.assertTrue(any("灯塔" in m.get("content", "") for m in mems))
        self.assertTrue(any(m.get("kind") == "chat" for m in mems))

    def test_rate_limit_within_window(self):
        cid = new_id("chat_")
        self.app.store.create_chat(cid, "c", "direct_m1", chat_type="direct")
        self.app.orchestrator.submit_user_message(cid, "第一条消息")
        self.app.orchestrator.submit_user_message(cid, "第二条消息，很快发来")  # <45s → 跳过
        mems = self.app.store.list_memories("islander:m1")
        self.assertEqual(len(mems), 1)

    def test_roundtable_writes_per_mentioned_islander(self):
        cid = new_id("chat_")
        self.app.store.create_chat(cid, "圆桌", "roundtable_x", chat_type="roundtable")
        self.app.orchestrator.submit_user_message(cid, "大家晚上好", mentions=["m1", "m2"])
        self.assertTrue(self.app.store.list_memories("islander:m1"))
        self.assertTrue(self.app.store.list_memories("islander:m2"))

    def test_non_direct_without_mentions_no_memory(self):
        cid = new_id("chat_")
        self.app.store.create_chat(cid, "群聊", "group_public", chat_type="group")
        self.app.orchestrator.submit_user_message(cid, "随便说一句")  # 非 direct 且无 @ → 不沉淀
        self.assertEqual(self.app.store.list_memories("islander:m1"), [])


if __name__ == "__main__":
    unittest.main()
