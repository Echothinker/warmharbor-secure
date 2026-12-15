"""Claude / Gemini 适配器：请求构造与响应解析（不发起真实网络）。"""

import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.adapters.anthropic import AnthropicAdapter  # noqa: E402
from gateway.adapters.gemini import GeminiAdapter  # noqa: E402
from gateway.config import ModelConfig  # noqa: E402


class FakeResp:
    """模拟 urlopen 的上下文管理器响应。"""

    def __init__(self, body: bytes):
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class AnthropicAdapterTest(unittest.TestCase):
    def test_builds_system_and_parses_text(self):
        captured = {}

        def fake_urlopen(req, timeout=0):
            captured["url"] = req.full_url
            captured["headers"] = {k.lower(): v for k, v in req.header_items()}
            captured["body"] = json.loads(req.data.decode("utf-8"))
            return FakeResp(json.dumps({
                "content": [{"type": "text", "text": "海风很轻"}],
            }).encode("utf-8"))

        cfg = ModelConfig(id="c", name="C", adapter="anthropic", model="claude-x",
                          base_url="https://api.anthropic.com", api_key="secret-key")
        with mock.patch("gateway.adapters.anthropic.urllib.request.urlopen", fake_urlopen):
            out = AnthropicAdapter().generate([
                {"role": "system", "content": "你是棉棉"},
                {"role": "user", "content": "你好"},
            ], cfg)
        self.assertEqual(out, "海风很轻")
        self.assertTrue(captured["url"].endswith("/v1/messages"))
        self.assertEqual(captured["headers"]["x-api-key"], "secret-key")
        self.assertEqual(captured["headers"]["anthropic-version"], "2023-06-01")
        self.assertEqual(captured["body"]["system"], "你是棉棉")
        self.assertEqual(captured["body"]["messages"][0]["role"], "user")

    def test_incomplete_config_raises(self):
        from gateway.adapters.base import ModelError
        cfg = ModelConfig(id="c", name="C", adapter="anthropic")
        with self.assertRaises(ModelError):
            AnthropicAdapter().generate([{"role": "user", "content": "hi"}], cfg)


class GeminiAdapterTest(unittest.TestCase):
    def test_url_and_payload(self):
        captured = {}

        def fake_urlopen(req, timeout=0):
            captured["url"] = req.full_url
            captured["body"] = json.loads(req.data.decode("utf-8"))
            return FakeResp(json.dumps({
                "candidates": [{"content": {"parts": [{"text": "潮汐来了"}]}}],
            }).encode("utf-8"))

        cfg = ModelConfig(id="g", name="G", adapter="gemini", model="models/gemini-1.5-flash",
                          base_url="https://generativelanguage.googleapis.com", api_key="gkey")
        with mock.patch("gateway.adapters.gemini.urllib.request.urlopen", fake_urlopen):
            out = GeminiAdapter().generate([
                {"role": "system", "content": "你是阿澈"},
                {"role": "user", "content": "在吗"},
                {"role": "assistant", "content": "在"},
            ], cfg)
        self.assertEqual(out, "潮汐来了")
        self.assertIn(":generateContent", captured["url"])
        self.assertIn("key=gkey", captured["url"])
        # models/ 前缀不应重复
        self.assertNotIn("models/models/", captured["url"])
        body = captured["body"]
        self.assertEqual(body["systemInstruction"]["parts"][0]["text"], "你是阿澈")
        self.assertEqual(body["contents"][0]["role"], "user")
        self.assertEqual(body["contents"][1]["role"], "model")


if __name__ == "__main__":
    unittest.main()
