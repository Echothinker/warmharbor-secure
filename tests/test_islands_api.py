import os
import shutil
import sys
import tempfile
import unittest
from urllib.parse import urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway import islands_api  # noqa: E402
from gateway.app import App  # noqa: E402
from gateway.config import Config, ModelConfig, DEFAULT_LOCATIONS, DEFAULT_LIFE  # noqa: E402


class FakeHandler:
    def __init__(self, app, body=None):
        self.app = app
        self._body = body
        self.sent = []

    def read_json_body(self):
        return self._body

    def send_json(self, status, body, extra=None):
        self.sent.append((status, body))


def make_app(data_dir):
    cfg = Config(
        data_dir=data_dir,
        models=[ModelConfig(id="m1", name="小测", provider="mock")],
        locations=list(DEFAULT_LOCATIONS),
        life=dict(DEFAULT_LIFE),
    )
    return App(cfg)


class IslandsApiTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_islands_")
        self.app = make_app(self.dir)

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def _get(self, path):
        h = FakeHandler(self.app)
        func = {
            "/api/islanders/states": islands_api._islanders_states,
            "/api/atlas": islands_api._atlas,
            "/api/islands/config": islands_api._islands_config,
            "/api/postcards": islands_api._list_postcards,
        }.get(path)
        if func:
            func(h, urlparse(path))
        else:
            islands_api._islander_sub(h, urlparse(path)) if path.startswith("/api/islanders/") \
                else islands_api._get_postcard(h, urlparse(path))
        return h.sent[0]

    def test_states_returns_clock_and_states(self):
        status, body = self._get("/api/islanders/states")
        self.assertEqual(status, 200)
        self.assertIn("bucket", body["clock"])
        self.assertEqual(len(body["states"]), 1)
        st = body["states"][0]
        self.assertEqual(st["modelId"], "m1")
        self.assertTrue(st["locationName"])
        self.assertIn("mood", st)

    def test_whereabouts_unknown_model_404(self):
        status, body = self._get("/api/islanders/nope/whereabouts")
        self.assertEqual(status, 404)

    def test_whereabouts_lists_activity_after_tick(self):
        import time as _t
        self.app.store.add_activity("m1", int(_t.time() * 1000),
                                     "plaza", "在钟楼广场喂鸽子", {}, "schedule")
        status, body = self._get("/api/islanders/m1/whereabouts")
        self.assertEqual(status, 200)
        self.assertEqual(body["state"]["modelId"], "m1")
        self.assertGreaterEqual(len(body["activities"]), 1)
        self.assertTrue(body["activities"][0]["locationName"])

    def test_memories_endpoint(self):
        self.app.memory.write("islander:m1", "note", "今天一起看海", 0.7)
        status, body = self._get("/api/islanders/m1/memories")
        self.assertEqual(status, 200)
        self.assertTrue(any("看海" in m.get("content", "") for m in body["memories"]))

    def test_atlas_has_locations_and_positions(self):
        status, body = self._get("/api/atlas")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(body["locations"]), 6)
        self.assertEqual(len(body["positions"]), 1)
        self.assertEqual(body["positions"][0]["modelId"], "m1")

    def test_config_returns_locations_and_life(self):
        status, body = self._get("/api/islands/config")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(body["locations"]), 6)
        self.assertIn("tickIntervalSec", body["life"])

    def test_send_postcard_writes_memory_and_reply(self):
        h = FakeHandler(self.app, {"modelId": "m1", "message": "你好呀，最近还好吗"})
        islands_api._send_postcard(h, urlparse("/api/postcards"))
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["inbound"]["direction"], "inbound")
        self.assertIn("你好", body["inbound"]["message"])
        self.assertIsNotNone(body["reply"])
        self.assertEqual(body["reply"]["direction"], "outbound")
        self.assertTrue(body["reply"]["image"])  # /postcards/m1_1.png
        # 记忆已沉淀
        mems = self.app.memory.search("islander:m1", "", limit=10)
        self.assertTrue(any("你好" in m.get("content", "") for m in mems))
        # 事件已入库（全局流）
        evs = self.app.store.list_events_after(None, 0)
        self.assertTrue(any(e["type"] == "postcard.new" for e in evs))

    def test_send_postcard_validation(self):
        h = FakeHandler(self.app, {"modelId": "m1"})  # 缺 message
        islands_api._send_postcard(h, urlparse("/api/postcards"))
        self.assertEqual(h.sent[0][0], 400)

    def test_get_postcard_marks_read(self):
        h = FakeHandler(self.app, {"modelId": "m1", "message": "hi"})
        islands_api._send_postcard(h, urlparse("/api/postcards"))
        pc_id = h.sent[0][1]["inbound"]["id"]
        status, body = self._get(f"/api/postcards/{pc_id}")
        self.assertEqual(status, 200)
        self.assertTrue(body["postcard"]["read"])

    def test_list_postcards_includes_new(self):
        h = FakeHandler(self.app, {"modelId": "m1", "message": "hi"})
        islands_api._send_postcard(h, urlparse("/api/postcards"))
        status, body = self._get("/api/postcards")
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(body["postcards"]), 2)  # inbound + reply


if __name__ == "__main__":
    unittest.main()
