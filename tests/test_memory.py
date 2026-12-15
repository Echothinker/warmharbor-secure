import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.store import Store  # noqa: E402
from gateway.memory import MemoryService  # noqa: E402


class MemoryTest(unittest.TestCase):
    def setUp(self):
        self.store = Store(tempfile.mktemp(suffix=".db"))
        self.mem = MemoryService(self.store)

    def tearDown(self):
        self.store.close()

    def test_write_and_list(self):
        self.mem.write("personal", "fact", "我喜欢猫")
        rows = self.store.list_memories("personal")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["content"], "我喜欢猫")

    def test_search_marks_semantic_false(self):
        self.mem.write("personal", "fact", "x")
        r = self.mem.search("personal", "x")
        self.assertTrue(r)
        self.assertFalse(r[0]["semantic"])

    def test_score_in_unit_range(self):
        self.mem.write("personal", "fact", "abc")
        r = self.mem.search("personal", "abc")
        self.assertTrue(0 <= r[0]["score"] <= 1)
        self.assertTrue(0 <= r[0]["similarity"] <= 1)

    def test_relevant_ranks_first(self):
        self.mem.write("personal", "fact", "我喜欢猫咪")
        self.mem.write("personal", "fact", "今天天气真好")
        r = self.mem.search("personal", "猫咪")
        self.assertIn("猫", r[0]["content"])

    def test_importance_affects_ranking(self):
        self.mem.write("personal", "fact", "同样内容", importance=0.1)
        self.mem.write("personal", "fact", "同样内容", importance=0.9)
        r = self.mem.search("personal", "同样内容")
        self.assertEqual(r[0]["importance"], 0.9)

    def test_scope_isolation(self):
        self.mem.write("personal", "fact", "私密内容")
        self.mem.write("diary", "note", "这是日记")
        r = self.mem.search("personal", "")
        self.assertTrue(all("日记" not in m["content"] for m in r))


if __name__ == "__main__":
    unittest.main()
