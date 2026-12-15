"""人物提示词注入：持久化、默认恢复、接口视图。"""

import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway import personas_api  # noqa: E402
from gateway.app import App  # noqa: E402
from gateway.config import Config, ModelConfig  # noqa: E402


class FakeHandler:
    def __init__(self, app, body=None):
        self.app = app
        self._body = body or {}
        self.sent = []

    def read_json_body(self):
        return self._body

    def send_json(self, status, body, extra=None):
        self.sent.append((status, body))


def make_app(data_dir):
    cfg = Config(data_dir=data_dir, models=[
        ModelConfig(id="m1", name="星澜", persona="默认人格"),
    ])
    return App(cfg)


class PersonaApiTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_persona_")
        self.app = make_app(self.dir)

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_list_returns_default_persona(self):
        h = FakeHandler(self.app)
        personas_api._list(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        item = body["personas"][0]
        self.assertEqual(item["id"], "m1")
        self.assertEqual(item["persona"], "默认人格")
        self.assertEqual(item["defaultPersona"], "默认人格")
        self.assertEqual(item["defaultName"], "星澜")
        self.assertNotIn("api_key", item)

    def test_update_injects_and_persists(self):
        h = FakeHandler(self.app, {"modelId": "m1", "persona": "暴躁的诗人"})
        personas_api._update(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["persona"], "暴躁的诗人")
        # 内存中已生效
        self.assertEqual(self.app.config.models[0].persona, "暴躁的诗人")
        # 落盘后重启仍生效
        self.app.orchestrator.shutdown()
        self.app.store.close()
        app2 = make_app(self.dir)
        try:
            self.assertEqual(app2.config.models[0].persona, "暴躁的诗人")
            self.assertEqual(app2.persona_defaults["m1"], "默认人格")
        finally:
            app2.orchestrator.shutdown()
            app2.store.close()
        self.app = make_app(self.dir)  # 供 tearDown 关闭

    def test_empty_persona_restores_default(self):
        h = FakeHandler(self.app, {"modelId": "m1", "persona": "临时"})
        personas_api._update(h, None)
        h2 = FakeHandler(self.app, {"modelId": "m1", "persona": ""})
        personas_api._update(h2, None)
        self.assertEqual(h2.sent[0][1]["persona"], "默认人格")

    def test_rename_persists_and_keeps_persona(self):
        h = FakeHandler(self.app, {"modelId": "m1", "name": "海风"})
        personas_api._update(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["name"], "海风")
        self.assertEqual(self.app.config.models[0].name, "海风")
        # 只改名时人格保持不变
        self.assertEqual(self.app.config.models[0].persona, "默认人格")
        # 重启后仍生效
        self.app.orchestrator.shutdown()
        self.app.store.close()
        app2 = make_app(self.dir)
        try:
            self.assertEqual(app2.config.models[0].name, "海风")
            self.assertEqual(app2.name_defaults["m1"], "星澜")
        finally:
            app2.orchestrator.shutdown()
            app2.store.close()
        self.app = make_app(self.dir)

    def test_empty_name_restores_default(self):
        h = FakeHandler(self.app, {"modelId": "m1", "name": "临时名"})
        personas_api._update(h, None)
        h2 = FakeHandler(self.app, {"modelId": "m1", "name": ""})
        personas_api._update(h2, None)
        self.assertEqual(h2.sent[0][1]["name"], "星澜")

    def test_unknown_model_404(self):
        h = FakeHandler(self.app, {"modelId": "nope", "persona": "x"})
        personas_api._update(h, None)
        self.assertEqual(h.sent[0][0], 404)


if __name__ == "__main__":
    unittest.main()
