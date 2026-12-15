import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.store import Store  # noqa: E402
from gateway.config import (  # noqa: E402
    Config, ModelConfig, DEFAULT_LOCATIONS, DEFAULT_LIFE, DEFAULT_IMAGE,
    image_public, image_ready, load_image,
)
from gateway.memory import MemoryService  # noqa: E402
from gateway.gen import GenService, make_placeholder_png  # noqa: E402


class GenTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.s = Store(os.path.join(self.tmp, "t.db"))
        self.cfg = Config(
            data_dir=self.tmp,
            models=[ModelConfig(id="m1", name="小测", provider="mock")],
            locations=list(DEFAULT_LOCATIONS),
            life=dict(DEFAULT_LIFE),
        )
        self.mem = MemoryService(self.s)
        self.gen = GenService(self.s, self.cfg, memory=self.mem)

    def tearDown(self):
        self.s.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_placeholder_png_is_valid(self):
        p = os.path.join(self.tmp, "x.png")
        make_placeholder_png(p)
        self.assertTrue(os.path.exists(p))
        self.assertGreater(os.path.getsize(p), 100)
        with open(p, "rb") as f:
            self.assertEqual(f.read(8), b"\x89PNG\r\n\x1a\n")

    def test_gen_image_mock_degrades_and_dedupes(self):
        p = os.path.join(self.tmp, "a.png")
        path, degraded = self.gen.gen_image("海边日落", p)
        self.assertTrue(os.path.exists(p))
        self.assertTrue(degraded)  # 无真实 provider → 降级占位
        old = os.path.getmtime(p)
        time.sleep(0.05)
        path2, degraded2 = self.gen.gen_image("海边日落", p)
        self.assertEqual(os.path.getmtime(p), old)  # 不重复生成
        self.assertFalse(degraded2)  # 已存在视为非降级

    def test_generate_postcard_persists_and_rate_limited(self):
        pc = self.gen.generate_postcard("m1")
        self.assertIsNotNone(pc)
        self.assertTrue(os.path.exists(
            os.path.join(self.tmp, "postcards", f"m1_{pc['serial']}.png")))
        self.assertEqual(pc["direction"], "outbound")
        # 当天限频默认 1 张
        self.assertIsNone(self.gen.generate_postcard("m1"))

    def test_memory_injected_into_generated_text(self):
        class Echo:
            def generate(self, messages, model):
                return messages[-1]["content"]  # 回显完整 prompt
        with patch("gateway.gen.get_adapter", return_value=Echo()), \
                patch.object(self.mem, "recall", return_value=["我们上次聊到一起看海"]):
            a = self.gen.generate_activity("m1")
        self.assertIsNotNone(a)
        self.assertIn("看海", a["text"])  # 记忆被注入 prompt 并出现在生成文案中

    def test_activity_rate_limit(self):
        self.cfg.life["activityGenPerIslanderPerDay"] = 2
        a1 = self.gen.generate_activity("m1")
        a2 = self.gen.generate_activity("m1")
        a3 = self.gen.generate_activity("m1")
        self.assertIsNotNone(a1)
        self.assertIsNotNone(a2)
        self.assertIsNone(a3)

    def test_gen_failure_degrades_gracefully(self):
        with patch("gateway.gen.get_adapter") as ga:
            ga.return_value.generate.side_effect = RuntimeError("boom")
            a = self.gen.generate_activity("m1")  # 不应抛异常
        self.assertIsNotNone(a)
        self.assertTrue(a["text"])


class ImageConfigTest(unittest.TestCase):
    """扮演线文生图独立配置：与工作线聊天模型完全分开。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.s = Store(os.path.join(self.tmp, "t.db"))
        # 工作线有一个"真实"聊天模型，但不应被文生图借用
        self.work_model = ModelConfig(
            id="w1", name="星澜", persona="天马行空的策展人",
            work_name="GPT-Work", role="创意发散", work_avatar="/w.jpg",
            adapter="openai_compatible", base_url="https://chat.example.com",
            api_key="CHAT_SECRET", model="gpt-x",
        )
        self.cfg = Config(
            data_dir=self.tmp,
            models=[self.work_model],
            locations=list(DEFAULT_LOCATIONS),
            life=dict(DEFAULT_LIFE),
            image=dict(DEFAULT_IMAGE),
        )
        self.gen = GenService(self.s, self.cfg, memory=MemoryService(self.s))

    def tearDown(self):
        self.s.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_no_image_config_never_borrows_chat_model(self):
        p = os.path.join(self.tmp, "a.png")
        _, degraded = self.gen.gen_image("海边", p)
        self.assertTrue(degraded)  # 有真实聊天模型也不借用，仍占位
        self.assertFalse(image_ready(self.cfg.image))

    def test_dedicated_image_config_calls_image_endpoint(self):
        self.cfg.image.update({
            "baseUrl": "https://img.example.com/v1",
            "apiKey": "IMG_SECRET", "model": "seedream-x",
        })
        captured = {}

        class Resp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                import base64 as b64
                payload = b64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 32).decode()
                return json.dumps({"data": [{"b64_json": payload}]}).encode()

        def fake_urlopen(req, timeout=0):
            captured["url"] = req.full_url
            captured["auth"] = req.headers.get("Authorization")
            captured["body"] = json.loads(req.data.decode())
            return Resp()

        p = os.path.join(self.tmp, "b.png")
        with patch("gateway.gen.urllib.request.urlopen", side_effect=fake_urlopen):
            _, degraded = self.gen.gen_image("海边日落", p)
        self.assertFalse(degraded)
        self.assertEqual(captured["url"], "https://img.example.com/v1/images/generations")
        self.assertEqual(captured["auth"], "Bearer IMG_SECRET")  # 不是 CHAT_SECRET
        self.assertEqual(captured["body"]["model"], "seedream-x")
        self.assertGreater(os.path.getsize(p), 0)

    def test_image_api_failure_falls_back_to_placeholder(self):
        self.cfg.image.update({
            "baseUrl": "https://img.example.com", "apiKey": "K", "model": "m",
        })
        p = os.path.join(self.tmp, "c.png")
        with patch("gateway.gen.urllib.request.urlopen", side_effect=OSError("down")):
            _, degraded = self.gen.gen_image("海边", p)
        self.assertTrue(degraded)
        self.assertTrue(os.path.exists(p))

    def test_prompt_and_views_use_persona_not_work_identity(self):
        seen = {}

        def spy(prompt, out_path):
            seen["prompt"] = prompt
            make_placeholder_png(out_path)
            return out_path, True

        with patch.object(self.gen, "gen_image", side_effect=spy):
            pc = self.gen.generate_postcard("w1")
        self.assertIsNotNone(pc)
        self.assertIn("星澜", seen["prompt"])
        self.assertIn("天马行空", seen["prompt"])
        self.assertNotIn("GPT-Work", seen["prompt"])   # 工作名不进扮演提示词
        self.assertNotIn("创意发散", seen["prompt"])    # 工作职责不进扮演提示词

        from gateway.gen import postcard_view, state_view
        pv = postcard_view(self.cfg, pc)
        self.assertEqual(pv["modelName"], "星澜")
        self.assertNotIn("workName", pv)
        self.assertNotIn("workAvatar", pv)
        sv = state_view(self.cfg, self.s.get_state("w1") or {"model_id": "w1"})
        self.assertEqual(sv["modelName"], "星澜")
        self.assertNotIn("role", sv)

    def test_public_view_hides_api_key(self):
        self.cfg.image.update({
            "baseUrl": "https://img.example.com", "apiKey": "IMG_SECRET", "model": "m",
        })
        pub = image_public(self.cfg.image)
        self.assertTrue(pub["configured"])
        self.assertNotIn("apiKey", pub)
        self.assertNotIn("IMG_SECRET", json.dumps(pub))

    def test_load_image_env_key_override(self):
        with patch.dict(os.environ, {"WARMHARBOR_IMAGE_API_KEY": "ENV_KEY"}, clear=False):
            img = load_image({"image": {"baseUrl": "https://x", "model": "m", "apiKey": "FILE_KEY"}})
        self.assertEqual(img["apiKey"], "ENV_KEY")
        self.assertEqual(img["baseUrl"], "https://x")
        self.assertTrue(image_ready(img))


if __name__ == "__main__":
    unittest.main()
