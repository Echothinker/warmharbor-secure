import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.store import Store  # noqa: E402
from gateway.config import Config  # noqa: E402
from gateway import auth  # noqa: E402


class FakeHandler:
    def __init__(self, headers=None, path="/"):
        self.headers = headers or {}
        self.path = path
        self.sent = []

    def send_json(self, status, body, extra=None):
        self.sent.append((status, body))


class AuthTest(unittest.TestCase):
    def setUp(self):
        self.store = Store(tempfile.mktemp(suffix=".db"))

    def tearDown(self):
        self.store.close()

    def test_no_token_skips_auth(self):
        self.assertTrue(auth.check_auth(FakeHandler(), Config(gateway_token="")))

    def test_correct_bearer_passes(self):
        cfg = Config(gateway_token="secret")
        self.assertTrue(auth.check_auth(FakeHandler({"Authorization": "Bearer secret"}), cfg))

    def test_wrong_bearer_401(self):
        cfg = Config(gateway_token="secret")
        h = FakeHandler({"Authorization": "Bearer wrong"})
        self.assertFalse(auth.check_auth(h, cfg))
        self.assertEqual(h.sent[0][0], 401)

    def test_query_token_allowed_for_sse(self):
        cfg = Config(gateway_token="secret")
        h = FakeHandler(path="/api/events?token=secret")
        self.assertTrue(auth.check_auth(h, cfg, allow_query_token=True))

    def test_query_token_rejected_by_default(self):
        cfg = Config(gateway_token="secret")
        h = FakeHandler(path="/api/events?token=secret")
        self.assertFalse(auth.check_auth(h, cfg, allow_query_token=False))

    def test_scope_personal_allowed(self):
        self.assertTrue(auth.authorize_scope(FakeHandler(), self.store, "personal"))

    def test_scope_evil_denied_403(self):
        h = FakeHandler()
        self.assertFalse(auth.authorize_scope(h, self.store, "evil"))
        self.assertEqual(h.sent[0][0], 403)
        self.assertEqual(h.sent[0][1].get("error"), "scope_denied")

    def test_scope_matching_chat_allowed(self):
        self.store.create_chat("c1", "t", "scope_c1")
        self.assertTrue(auth.authorize_scope(FakeHandler(), self.store, "scope_c1", chat_id="c1"))

    def test_diary_and_mood_scopes_allowed(self):
        self.assertTrue(auth.authorize_scope(FakeHandler(), self.store, "diary"))
        self.assertTrue(auth.authorize_scope(FakeHandler(), self.store, "mood"))

    def test_direct_chat_scope_allowed(self):
        self.assertTrue(auth.authorize_scope(FakeHandler(), self.store, "direct_abc"))
        # direct_ 放行，但任意其他自定义 scope 仍拒绝
        h = FakeHandler()
        self.assertFalse(auth.authorize_scope(h, self.store, "someone_else"))
        self.assertEqual(h.sent[0][0], 403)


if __name__ == "__main__":
    unittest.main()
