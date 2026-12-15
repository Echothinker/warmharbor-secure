"""Muse 本地测试端点：回显可用且自我标明不是真实模型。"""

import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway import muse_test  # noqa: E402


class FakeHandler:
    def __init__(self, body=None):
        self._body = body or {}
        self.sent = []

    def read_json_body(self):
        return self._body

    def send_json(self, status, body, extra=None):
        self.sent.append((status, body))


class MuseTestEndpointTest(unittest.TestCase):
    def test_health(self):
        h = FakeHandler()
        muse_test._health(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertIn("非真实", body["note"])

    def test_chat_returns_openai_shape_and_echoes(self):
        h = FakeHandler({
            "model": "muse-test",
            "messages": [
                {"role": "system", "content": "你是缪斯"},
                {"role": "user", "content": "帮我找点灵感"},
            ],
        })
        muse_test._chat_completions(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["object"], "chat.completion")
        self.assertEqual(body["model"], "muse-test")
        content = body["choices"][0]["message"]["content"]
        self.assertIn("帮我找点灵感", content)
        self.assertIn("本地测试端点", content)
        self.assertIn("不是真实 Muse", content)

    def test_empty_body_still_replies(self):
        h = FakeHandler()
        muse_test._chat_completions(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertTrue(body["choices"][0]["message"]["content"])


if __name__ == "__main__":
    unittest.main()
