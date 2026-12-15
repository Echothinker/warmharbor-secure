"""视频浏览记录：去重置顶、列出、清空与接口校验。"""

import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway import video_history_api  # noqa: E402
from gateway.app import App  # noqa: E402
from gateway.config import Config, ModelConfig  # noqa: E402
from gateway.store import Store  # noqa: E402


class StoreHistoryTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_vh_")
        self.store = Store(os.path.join(self.dir, "t.db"))

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_add_and_list(self):
        self.store.add_video_history("a", "bilibili", "标题A", "c", "https://x/1", "作者")
        rows = self.store.list_video_history()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["title"], "标题A")

    def test_same_url_dedupes_and_moves_top(self):
        self.store.add_video_history("a", "bilibili", "旧", "", "https://x/1", "")
        self.store.add_video_history("b", "bilibili", "另一个", "", "https://x/2", "")
        self.store.add_video_history("c", "bilibili", "新", "", "https://x/1", "")
        rows = self.store.list_video_history()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["title"], "新")

    def test_clear(self):
        self.store.add_video_history("a", "b", "t", "", "https://x/1", "")
        self.assertEqual(self.store.clear_video_history(), 1)
        self.assertEqual(self.store.list_video_history(), [])


class HistoryApiTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_vh_api_")
        self.app = App(Config(data_dir=self.dir, models=[
            ModelConfig(id="m1", name="星澜", adapter="mock"),
        ]))

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    class _H:
        def __init__(self, app, body=None):
            self.app = app
            self._body = body or {}
            self.sent = []

        def read_json_body(self):
            return self._body

        def send_json(self, status, body, extra=None):
            self.sent.append((status, body))

    def test_add_requires_url(self):
        h = self._H(self.app, {"title": "无链接"})
        video_history_api._add(h, None)
        self.assertEqual(h.sent[0][0], 400)

    def test_add_then_list_then_clear(self):
        h = self._H(self.app, {"platform": "bilibili", "title": "T",
                               "cover": "", "url": "https://x/1", "author": "A"})
        video_history_api._add(h, None)
        self.assertEqual(h.sent[0][0], 200)

        h2 = self._H(self.app)
        video_history_api._list(h2, None)
        self.assertEqual(len(h2.sent[0][1]["items"]), 1)

        h3 = self._H(self.app)
        video_history_api._clear(h3, None)
        self.assertEqual(h3.sent[0][1]["cleared"], 1)


if __name__ == "__main__":
    unittest.main()
