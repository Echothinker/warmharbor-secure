import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.store import Store  # noqa: E402


class StoreTest(unittest.TestCase):
    def setUp(self):
        fd, self.db = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.s = Store(self.db)

    def tearDown(self):
        self.s.close()
        if os.path.exists(self.db):
            os.remove(self.db)

    def test_create_and_get_chat(self):
        c = self.s.create_chat("c1", "t", "scope_c1", "group")
        self.assertEqual(c["id"], "c1")
        self.assertEqual(c["title"], "t")
        self.assertEqual(self.s.chat_scope("c1"), "scope_c1")

    def test_chat_not_found(self):
        self.assertIsNone(self.s.get_chat("nope"))

    def test_list_chats_order_by_updated(self):
        self.s.create_chat("a", "A", "sa")
        self.s.create_chat("b", "B", "sb")
        self.s.touch_chat("a")
        ids = [c["id"] for c in self.s.list_chats()]
        self.assertEqual(ids[0], "a")

    def test_message_ascending_order(self):
        self.s.create_chat("c", "t", "s")
        self.s.add_message("m1", "c", "user", "text", "1")
        self.s.add_message("m2", "c", "assistant", "contribution", "2")
        msgs = self.s.list_messages("c")
        self.assertEqual([m["id"] for m in msgs], ["m1", "m2"])
        self.assertEqual(msgs[0]["role"], "user")

    def test_last_message_returns_latest(self):
        self.s.create_chat("c", "t", "s")
        self.assertIsNone(self.s.last_message("c"))
        self.s.add_message("m1", "c", "user", "text", "第一")
        self.s.add_message("m2", "c", "assistant", "summary", "最后")
        self.assertEqual(self.s.last_message("c")["content"], "最后")

    def test_create_task_initial_state(self):
        self.s.create_chat("c", "t", "s")
        t = self.s.create_task("t1", "c", "roundtable", ["a", "b"])
        self.assertEqual(t["status"], "queued")
        self.assertEqual(t["result_count"], 0)
        self.assertEqual(t["current_index"], 0)
        self.assertEqual(t["mentions"], ["a", "b"])
        self.assertEqual(t["type"], "roundtable")

    def test_claim_then_reclaim_fails(self):
        self.s.create_chat("c", "t", "s")
        self.s.create_task("t1", "c", "direct", ["a"])
        self.assertTrue(self.s.claim_task("t1"))
        self.assertFalse(self.s.claim_task("t1"))
        self.assertEqual(self.s.get_task("t1")["status"], "running")

    def test_cancel_blocks_claim_race(self):
        self.s.create_chat("c", "t", "s")
        self.s.create_task("t1", "c", "direct", ["a"])
        self.s.set_task_status("t1", "cancelled", expected_from=("queued", "running"))
        self.assertFalse(self.s.claim_task("t1"))
        self.assertEqual(self.s.get_task("t1")["status"], "cancelled")

    def test_invalid_transition_rejected(self):
        self.s.create_chat("c", "t", "s")
        self.s.create_task("t1", "c", "direct", ["a"])
        self.s.claim_task("t1")
        self.assertFalse(self.s.set_task_status("t1", "queued", expected_from=("queued",)))
        self.assertEqual(self.s.get_task("t1")["status"], "running")

    def test_active_task_chat_lifecycle(self):
        self.s.create_chat("c", "t", "s")
        self.s.create_task("t1", "c", "direct", ["a"])
        self.assertIsNotNone(self.s.active_task_for_chat("c"))
        self.s.set_task_status("t1", "completed", expected_from=("queued", "running"))
        self.assertIsNone(self.s.active_task_for_chat("c"))

    def test_list_active_excludes_terminal(self):
        self.s.create_chat("c", "t", "s")
        self.s.create_task("t1", "c", "direct", ["a"])
        self.s.create_task("t2", "c", "direct", ["a"])
        self.s.set_task_status("t2", "completed", expected_from=("queued", "running"))
        self.assertEqual([t["id"] for t in self.s.list_active_tasks()], ["t1"])

    def test_events_after_cursor(self):
        self.s.create_chat("c", "t", "s")
        e1 = self.s.add_event("c", "message.created", {"a": 1})
        e2 = self.s.add_event("c", "task.updated", {"b": 2})
        evs = self.s.list_events_after("c", 0)
        self.assertEqual([e["type"] for e in evs], ["message.created", "task.updated"])
        self.assertEqual([e["id"] for e in self.s.list_events_after("c", e1)], [e2])

    def test_event_data_roundtrip_unicode(self):
        self.s.create_chat("c", "t", "s")
        self.s.add_event("c", "x", {"k": "值"})
        self.assertEqual(self.s.list_events_after("c", 0)[0]["data"], {"k": "值"})


class IslanderStoreTest(unittest.TestCase):
    def setUp(self):
        fd, self.db = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.s = Store(self.db)

    def tearDown(self):
        self.s.close()
        if os.path.exists(self.db):
            os.remove(self.db)

    def test_state_upsert_defaults_and_merge(self):
        st = self.s.upsert_state("m1", location="plaza", activity="在广场喂鸽子")
        self.assertEqual(st["model_id"], "m1")
        self.assertEqual(st["location"], "plaza")
        self.assertEqual(st["mood"], 70)  # 默认值
        st2 = self.s.upsert_state("m1", mood=90)
        self.assertEqual(st2["mood"], 90)
        self.assertEqual(st2["location"], "plaza")  # 合并保留
        self.assertEqual(len(self.s.list_states()), 1)

    def test_activity_delta_json_roundtrip(self):
        a = self.s.add_activity("m1", 1000, "pier", "卸了一船货",
                                {"stamina": -5, "coins": 12})
        self.assertEqual(a["delta"], {"stamina": -5, "coins": 12})
        rows = self.s.list_activities("m1")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["text"], "卸了一船货")
        self.assertEqual(rows[0]["delta"]["coins"], 12)

    def test_activity_global_and_since(self):
        self.s.add_activity("m1", 1000, "plaza", "a1")
        self.s.add_activity("m2", 2000, "beach", "a2")
        self.assertEqual(len(self.s.list_activities()), 2)
        self.assertEqual(len(self.s.list_activities(since=1500)), 1)

    def test_postcard_serial_monotonic_and_list(self):
        s1 = self.s.next_postcard_serial("m1")
        self.s.add_postcard("p1", "m1", 1000, "beach", "msg", "/x/a.jpg", s1)
        s2 = self.s.next_postcard_serial("m1")
        self.assertGreater(s2, s1)
        self.s.add_postcard("p2", "m1", 2000, "pier", "msg2", "/x/b.jpg", s2)
        rows = self.s.list_postcards("m1")
        self.assertEqual([r["serial"] for r in rows], [s2, s1])  # 倒序
        self.assertTrue(self.s.mark_postcard_read("p1"))
        self.assertEqual(self.s.get_postcard("p1")["read"], 1)


if __name__ == "__main__":
    unittest.main()
