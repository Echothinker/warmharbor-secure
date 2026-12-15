"""CCMS 认知记忆引擎接入测试。

真实路径会拉起 Node 桥接子进程（未安装 Node 时自动跳过）；
降级路径用打桩验证「引擎故障不影响可用性」。
"""

import os
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway import ccms as ccms_mod  # noqa: E402
from gateway.app import build_memory  # noqa: E402
from gateway.ccms import CcmsMemory, is_available  # noqa: E402
from gateway.config import Config, ModelConfig  # noqa: E402
from gateway.memory import MemoryService  # noqa: E402
from gateway.store import Store  # noqa: E402

HAS_NODE = is_available()


@unittest.skipUnless(HAS_NODE, "本机未安装 Node 或缺少 CCMS 桥接脚本")
class CcmsMemoryTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_ccms_")
        self.store = Store(os.path.join(self.dir, "warmharbor.db"))
        self.mem = CcmsMemory(self.store, os.path.join(self.dir, "ccms"))

    def tearDown(self):
        self.mem.close()
        self.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_write_then_search_and_kind_roundtrip(self):
        rec = self.mem.write("islander:m1", "chat", "周末一起去老灯塔等日出", importance=0.8)
        self.assertEqual(rec["engine"], "ccms")
        self.assertTrue(rec["id"].startswith("mem_"))
        items = self.mem.search("islander:m1", "", limit=10)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["content"], "周末一起去老灯塔等日出")
        self.assertEqual(items[0]["kind"], "chat")
        # importance 由本地元数据投影补回
        self.assertAlmostEqual(items[0]["importance"], 0.8)

    def test_recall_matches_chinese_query(self):
        self.mem.write("islander:m1", "chat", "周末一起去老灯塔等日出")
        self.mem.write("islander:m1", "chat", "今天学会了冲手冲咖啡")
        got = self.mem.recall("灯塔 日出", scopes=["islander:m1"], limit=2)
        self.assertTrue(got)
        self.assertIn("灯塔", got[0])
        self.assertNotIn("咖啡", got[0])

    def test_scope_isolation(self):
        self.mem.write("islander:m1", "chat", "我喜欢猫")
        self.mem.write("islander:m2", "chat", "我喜欢狗")
        only_m1 = self.mem.recall("猫", scopes=["islander:m1"], limit=5)
        self.assertTrue(only_m1)
        self.assertTrue(all("猫" in t for t in only_m1))
        self.assertEqual(self.mem.search("islander:m2", "", limit=10)[0]["content"], "我喜欢狗")

    def test_duplicate_content_is_deduped(self):
        first = self.mem.write("islander:m1", "note", "喜欢  海边")
        second = self.mem.write("islander:m1", "note", "喜欢 海边")
        self.assertTrue(second.get("duplicate"))
        self.assertEqual(len(self.mem.search("islander:m1", "", limit=10)), 1)
        self.assertTrue(first["id"])

    def test_update_importance_and_forget(self):
        rec = self.mem.write("islander:m1", "note", "记住这句话")
        updated = self.mem.update("islander:m1", rec["id"], importance=0.95)
        self.assertIsNotNone(updated)
        self.assertAlmostEqual(updated["importance"], 0.95)
        self.assertEqual(len(self.mem.search("islander:m1", "", limit=10)), 1)
        self.assertTrue(self.mem.forget("islander:m1", rec["id"]))
        self.assertEqual(self.mem.search("islander:m1", "", limit=10), [])

    def test_update_content_creates_revision(self):
        rec = self.mem.write("islander:m1", "note", "旧的事实")
        updated = self.mem.update("islander:m1", rec["id"], content="新的事实")
        self.assertIsNotNone(updated)
        self.assertEqual(updated["content"], "新的事实")

    def test_status_reports_engine_metadata(self):
        self.mem.write("islander:m1", "chat", "写一条再查状态")
        st = self.mem.status("islander:m1")
        self.assertEqual(st["engine"], "ccms")
        self.assertEqual(st["coreModules"], 34)
        self.assertTrue(st["writesEnabled"])
        self.assertIn("counts", st)
        self.assertIn("erasureBarrier", st)


class CcmsFallbackTest(unittest.TestCase):
    """引擎不可用时必须无感降级到内置记忆库。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_ccms_fb_")
        self.store = Store(os.path.join(self.dir, "warmharbor.db"))

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_write_degrades_when_node_missing(self):
        mem = CcmsMemory(self.store, os.path.join(self.dir, "ccms"))
        with patch.object(ccms_mod, "node_binary", return_value=None):
            rec = mem.write("islander:m1", "chat", "降级也要记得我")
        self.assertTrue(rec["id"])
        self.assertTrue(mem.degraded)
        self.assertEqual(len(self.store.list_memories("islander:m1")), 1)

    def test_status_reports_degraded(self):
        mem = CcmsMemory(self.store, os.path.join(self.dir, "ccms"))
        with patch.object(ccms_mod, "node_binary", return_value=None):
            st = mem.status("personal")
        self.assertEqual(st["engine"], "builtin")
        self.assertTrue(st["degraded"])

    def test_build_memory_respects_config(self):
        cfg = Config(data_dir=self.dir, models=[ModelConfig(id="m1", name="M")],
                     memory={"engine": "builtin"})
        self.assertIsInstance(build_memory(self.store, cfg), MemoryService)

    def test_build_memory_falls_back_when_unavailable(self):
        cfg = Config(data_dir=self.dir, models=[ModelConfig(id="m1", name="M")],
                     memory={"engine": "ccms"})
        with patch.object(ccms_mod, "node_binary", return_value=None):
            with patch("gateway.app.ccms_available", return_value=False):
                mem = build_memory(self.store, cfg)
        self.assertIsInstance(mem, MemoryService)


if __name__ == "__main__":
    unittest.main()
