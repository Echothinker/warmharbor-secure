import os
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.store import Store  # noqa: E402
from gateway.events import EventBus  # noqa: E402
from gateway.config import load_config  # noqa: E402
from gateway.orchestrator import Orchestrator  # noqa: E402


def make_stack(tmpdir):
    store = Store(os.path.join(tmpdir, "app.db"))
    events = EventBus(store)
    config = load_config()
    orch = Orchestrator(store, events, config)
    return store, events, config, orch


def wait_done(store, chat_id, timeout=10):
    for _ in range(int(timeout / 0.1)):
        if not store.active_task_for_chat(chat_id):
            return True
        time.sleep(0.1)
    return False


class OrchestratorTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp()
        self.store, self.events, self.config, self.orch = make_stack(self.tmpdir)
        self.mids = [m.id for m in self.config.models]
        self.store.create_chat("c", "圆桌", "c", "group")

    def tearDown(self):
        self.orch.shutdown()
        self.store.close()

    def _kinds(self):
        return [m["kind"] for m in self.store.list_messages("c")]

    def test_roundtable_two_contribs_one_summary(self):
        self.orch.submit_user_message("c", "hi", mentions=self.mids[:2])
        self.assertTrue(wait_done(self.store, "c"))
        self.assertEqual(self._kinds(), ["text", "contribution", "contribution", "summary"])

    def test_direct_no_summary(self):
        self.orch.submit_user_message("c", "hi", mentions=[self.mids[0]])
        self.assertTrue(wait_done(self.store, "c"))
        kinds = self._kinds()
        self.assertEqual(kinds, ["text", "contribution"])
        self.assertNotIn("summary", kinds)

    def test_cancel_drops_summary(self):
        self.orch.submit_user_message("c", "hi", mentions=self.mids[:2])
        self.orch.cancel_chat("c")
        self.assertTrue(wait_done(self.store, "c"))
        self.assertNotIn("summary", self._kinds())

    def test_unknown_model_graceful(self):
        self.orch.submit_user_message("c", "hi", mentions=["ghost_model"])
        self.assertTrue(wait_done(self.store, "c"))
        msgs = self.store.list_messages("c")
        contribs = [m for m in msgs if m["kind"] == "contribution"]
        self.assertTrue(any("未知模型" in m["content"] for m in contribs))

    def test_interrupt_then_new_task_completes(self):
        self.orch.submit_user_message("c", "first", mentions=[self.mids[0]])
        self.orch.cancel_chat("c")
        self.assertTrue(wait_done(self.store, "c"))
        self.orch.submit_user_message("c", "second", mentions=[self.mids[0]])
        self.assertTrue(wait_done(self.store, "c"))
        self.assertEqual(self._kinds().count("text"), 2)

    def test_restart_recovery(self):
        # 模拟进程崩溃：task 停在 running
        self.store.create_task("tr", "c", "direct", [self.mids[0]])
        self.store.claim_task("tr")
        self.orch.shutdown()
        self.store.close()
        # 新进程同 db
        store2 = Store(os.path.join(self.tmpdir, "app.db"))
        orch2 = Orchestrator(store2, EventBus(store2), load_config())
        try:
            self.assertTrue(wait_done(store2, "c"))
            kinds = [m["kind"] for m in store2.list_messages("c")]
            self.assertIn("contribution", kinds)
        finally:
            orch2.shutdown()
            store2.close()

    def test_event_window_contains_message_and_task(self):
        self.orch.submit_user_message("c", "hi", mentions=[self.mids[0]])
        self.assertTrue(wait_done(self.store, "c"))
        evs = self.store.list_events_after("c", 0)
        types = [e["type"] for e in evs]
        self.assertIn("message.created", types)
        self.assertIn("task.updated", types)
        # id 升序
        self.assertEqual([e["id"] for e in evs], sorted(e["id"] for e in evs))


if __name__ == "__main__":
    unittest.main()
