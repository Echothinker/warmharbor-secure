"""运维增强：外观 / 运行参数 / 记忆管理 / 会话管理 / 管理台 / 记忆召回。"""

import base64
import os
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway import admin_api, appearance, chats_api, logs, public_api, runtime, uploads_api, public_access  # noqa: E402
from gateway.app import App  # noqa: E402
from gateway.config import Config, ModelConfig, _default_models  # noqa: E402
from gateway.store import Store  # noqa: E402
from gateway import personas_api  # noqa: E402


class FakeHandler:
    def __init__(self, app=None, body=None, path="/"):
        self.app = app
        self._body = body or {}
        self.path = path
        self.headers = {}
        self.sent = []

    def read_json_body(self):
        return self._body

    def send_json(self, status, body, extra=None):
        self.sent.append((status, body))


def make_app(data_dir):
    return App(Config(data_dir=data_dir, models=[
        ModelConfig(id="m1", name="星澜", persona="创意策展人", adapter="mock"),
        ModelConfig(id="m2", name="小深", persona="冷静分析师", adapter="mock"),
    ]))


class AppearanceTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_ap_")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_defaults(self):
        ap = appearance.load(self.dir)
        self.assertEqual(ap["theme"], "light")
        self.assertEqual(ap["accent"], "sunset")

    def test_save_and_persist(self):
        appearance.save(self.dir, {"theme": "dark", "accent": "ocean", "radius": 1.2})
        ap = appearance.load(self.dir)
        self.assertEqual(ap["theme"], "dark")
        self.assertEqual(ap["accent"], "ocean")
        self.assertEqual(ap["radius"], 1.2)

    def test_invalid_values_fall_back_or_clamp(self):
        ap = appearance.save(self.dir, {"theme": "neon", "accent": "rainbow",
                                        "radius": 9, "fontScale": 0.1,
                                        "density": "huge", "reduceMotion": True})
        self.assertEqual(ap["theme"], "light")
        self.assertEqual(ap["accent"], "sunset")
        self.assertEqual(ap["radius"], 1.4)
        self.assertEqual(ap["fontScale"], 0.85)
        self.assertEqual(ap["density"], "cozy")
        self.assertTrue(ap["reduceMotion"])

    def test_meta_lists_accents(self):
        ids = [a["id"] for a in appearance.meta()["accents"]]
        self.assertIn("sunset", ids)
        self.assertIn("ocean", ids)


class RuntimeTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_rt_")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_clamp_and_persist(self):
        rt = runtime.save(self.dir, {"logLevel": "debug", "rateLimitPerMinute": 1,
                                     "rateLimitBurst": 9999})
        self.assertEqual(rt["logLevel"], "DEBUG")
        self.assertEqual(rt["rateLimitPerMinute"], 30)
        self.assertEqual(rt["rateLimitBurst"], 600)
        self.assertEqual(runtime.load(self.dir)["logLevel"], "DEBUG")


class MemoryOpsTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_mem_")
        self.app = make_app(self.dir)

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_update_importance_and_delete_via_api(self):
        mem = self.app.memory.write("personal", "fact", "我喜欢猫", importance=0.2)
        h = FakeHandler(self.app, {"id": mem["id"], "scopeId": "personal", "importance": 0.9})
        chats_api._update_memory(h, None)
        self.assertEqual(h.sent[0][0], 200)
        self.assertEqual(h.sent[0][1]["memory"]["importance"], 0.9)

        h2 = FakeHandler(self.app, {"id": mem["id"], "scopeId": "personal"})
        chats_api._delete_memory(h2, None)
        self.assertTrue(h2.sent[0][1]["deleted"])
        self.assertEqual(self.app.store.list_memories("personal"), [])

    def test_delete_wrong_scope_is_denied(self):
        mem = self.app.memory.write("personal", "fact", "私密")
        h = FakeHandler(self.app, {"id": mem["id"], "scopeId": "evil"})
        chats_api._delete_memory(h, None)
        self.assertEqual(h.sent[0][0], 403)
        self.assertEqual(len(self.app.store.list_memories("personal")), 1)

    def test_recall_returns_relevant_content(self):
        self.app.memory.write("personal", "fact", "我住在杭州，喜欢猫")
        self.app.memory.write("personal", "fact", "周末常去西湖散步")
        got = self.app.memory.recall("猫", scopes=["personal"], limit=2)
        self.assertTrue(got)
        self.assertIn("猫", got[0])


class ChatAdminTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_chat_")
        self.app = make_app(self.dir)
        self.chat = self.app.store.create_chat("c1", "旧标题", "c1", "group",
                                               {"memberIds": ["m1", "m2"]})
        self.app.store.add_message("msg1", "c1", "user", "text", "你好")
        self.app.store.create_task("t1", "c1", "direct", ["m1"])

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_rename_chat(self):
        h = FakeHandler(self.app, {"title": "新标题"}, path="/api/chats/c1/rename")
        chats_api._post_chat_sub(h, type("P", (), {"path": "/api/chats/c1/rename"})())
        self.assertEqual(h.sent[0][0], 200)
        self.assertEqual(self.app.store.get_chat("c1")["title"], "新标题")

    def test_delete_chat_removes_related_rows(self):
        h = FakeHandler(self.app, {}, path="/api/chats/c1/delete")
        chats_api._post_chat_sub(h, type("P", (), {"path": "/api/chats/c1/delete"})())
        self.assertTrue(h.sent[0][1]["deleted"])
        self.assertIsNone(self.app.store.get_chat("c1"))
        self.assertEqual(self.app.store.list_messages("c1"), [])
        self.assertIsNone(self.app.store.active_task_for_chat("c1"))

    def test_rename_requires_title(self):
        h = FakeHandler(self.app, {"title": "  "}, path="/api/chats/c1/rename")
        chats_api._post_chat_sub(h, type("P", (), {"path": "/api/chats/c1/rename"})())
        self.assertEqual(h.sent[0][0], 400)


class MemoryInjectionTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_inject_")
        self.app = make_app(self.dir)
        self.app.store.create_chat("c1", "圆桌", "c1", "group")

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_memory_injected_into_system_prompt(self):
        self.app.memory.write("personal", "fact", "岛民最近在学做咖啡")
        model = self.app.config.models[0]
        history = [{"role": "user", "content": "咖啡好难喝"}]
        msgs = self.app.orchestrator._compose_messages(history, model, "c1")
        self.assertEqual(msgs[0]["role"], "system")
        self.assertIn("记忆", msgs[0]["content"])
        self.assertIn("咖啡", msgs[0]["content"])

    def test_no_memory_service_is_safe(self):
        from gateway.orchestrator import Orchestrator
        from gateway.events import EventBus
        store = Store(os.path.join(self.dir, "x.db"))
        orch = Orchestrator(store, EventBus(store), self.app.config)
        try:
            msgs = orch._compose_messages([{"role": "user", "content": "hi"}],
                                          self.app.config.models[0], None)
            self.assertEqual(msgs[0]["role"], "system")
        finally:
            orch.shutdown()
            store.close()


class AdminApiTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_admin_")
        self.app = make_app(self.dir)
        self.app.store.create_chat("c1", "圆桌", "c1", "group")
        self.app.store.add_message("msg1", "c1", "user", "text", "你好")

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_overview_has_stats_and_no_keys(self):
        app = self.app
        app.config.models[0].api_key = "secret-key"
        h = FakeHandler(app)
        admin_api._overview(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["service"], "warmharbor")
        self.assertIn("stats", body)
        self.assertEqual(body["stats"]["chats"], 1)
        self.assertNotIn("secret-key", str(body))
        self.assertIn("admin", "/admin/")

    def test_config_view_excludes_secrets(self):
        self.app.config.models[0].api_key = "secret-key"
        h = FakeHandler(self.app)
        admin_api._config(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertNotIn("secret-key", str(body))
        self.assertIn("paths", body)
        self.assertIn("runtime", body)

    def test_add_model_appends_and_hides_key(self):
        with patch.object(admin_api, "save_models") as save:
            h = FakeHandler(self.app, {
                "name": "小岛", "provider": "compatible", "api_key": "sk-test",
                "base_url": "https://example.com/v1", "model": "demo-1",
                "work_name": "demo-1", "role": "测试职责", "persona": "安静的新成员",
                "avatar": "/avatars/av-test.png",
                "work_avatar": "https://example.com/work.png",
            })
            admin_api._add_model(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["model"]["name"], "小岛")
        self.assertEqual(body["model"]["role"], "测试职责")
        self.assertNotIn("sk-test", str(body))
        self.assertTrue(save.called)
        added = self.app.config.models[-1]
        self.assertEqual(added.provider, "compatible")
        self.assertEqual(added.adapter, "openai_compatible")
        self.assertEqual(added.avatar, "/avatars/av-test.png")
        self.assertEqual(added.work_avatar, "https://example.com/work.png")

    def test_add_model_drops_unsafe_avatar_url(self):
        with patch.object(admin_api, "save_models"):
            h = FakeHandler(self.app, {
                "name": "坏头像", "provider": "mock",
                "avatar": "javascript:alert(1)",
            })
            admin_api._add_model(h, None)
        self.assertEqual(h.sent[0][0], 200)
        added = self.app.config.models[-1]
        self.assertTrue(added.avatar.startswith("/assets/avatars/persona-"))
        self.assertTrue(added.work_avatar.startswith("/assets/avatars/work-"))

    def test_upload_avatar_saves_file_and_returns_url(self):
        png = base64.b64encode(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="))
        h = FakeHandler(self.app, {"data": "data:image/png;base64," + png.decode()})
        admin_api._upload_avatar(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertTrue(body["url"].startswith("/avatars/av-"))
        full = os.path.join(self.dir, "avatars", os.path.basename(body["url"]))
        self.assertTrue(os.path.isfile(full))

    def test_upload_avatar_rejects_non_image(self):
        h = FakeHandler(self.app, {"data": "data:text/plain;base64,aGVsbG8="})
        admin_api._upload_avatar(h, None)
        self.assertEqual(h.sent[0][0], 400)

    def test_add_model_validates_name_and_key(self):
        h = FakeHandler(self.app, {"name": "", "provider": "mock"})
        admin_api._add_model(h, None)
        self.assertEqual(h.sent[0][0], 400)
        h2 = FakeHandler(self.app, {"name": "缺钥匙", "provider": "gpt"})
        admin_api._add_model(h2, None)
        self.assertEqual(h2.sent[0][0], 400)
        self.assertEqual(len(self.app.config.models), 2)

    def test_delete_model_removes_and_persists(self):
        target = self.app.config.models[1]
        with patch.object(admin_api, "save_models") as save:
            h = FakeHandler(self.app, {"id": target.id})
            admin_api._delete_model(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["deleted"], target.id)
        self.assertEqual(len(self.app.config.models), 1)
        self.assertNotIn(target.id, [m.id for m in self.app.config.models])
        self.assertTrue(save.called)
        self.assertNotIn("api_key", str(body))

    def test_delete_unknown_model_404(self):
        h = FakeHandler(self.app, {"id": "nope"})
        admin_api._delete_model(h, None)
        self.assertEqual(h.sent[0][0], 404)

    def test_delete_missing_id_400(self):
        h = FakeHandler(self.app, {})
        admin_api._delete_model(h, None)
        self.assertEqual(h.sent[0][0], 400)

    def test_delete_last_model_blocked(self):
        # 先删到只剩一位，再删应被拒绝
        first = self.app.config.models[0]
        with patch.object(admin_api, "save_models"):
            admin_api._delete_model(FakeHandler(self.app, {"id": first.id}), None)
        self.assertEqual(len(self.app.config.models), 1)
        last = self.app.config.models[0]
        with patch.object(admin_api, "save_models"):
            h = FakeHandler(self.app, {"id": last.id})
            admin_api._delete_model(h, None)
        self.assertEqual(h.sent[0][0], 400)
        self.assertEqual(len(self.app.config.models), 1)

    def test_update_runtime_applies_immediately(self):
        h = FakeHandler(self.app, {"runtime": {"logLevel": "WARNING",
                                               "rateLimitPerMinute": 500,
                                               "rateLimitBurst": 80}})
        admin_api._update_config(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(self.app.limiter.per_minute, 500)
        self.assertEqual(self.app.limiter.burst, 80)
        self.assertEqual(runtime.load(self.dir)["logLevel"], "WARNING")
        logs.set_level("INFO")  # 还原，避免影响其他测试

    def test_tasks_endpoint_returns_chat_title(self):
        self.app.store.create_task("t1", "c1", "direct", ["m1"])
        h = FakeHandler(self.app)
        admin_api._tasks(h, type("P", (), {"query": "scope=recent&limit=10"})())
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["tasks"][0]["chatTitle"], "圆桌")
        self.assertEqual(body["tasks"][0]["memberNames"], ["演示模型（综合协作）"])

    def test_cancel_task(self):
        self.app.store.create_task("t1", "c1", "direct", ["m1"])
        h = FakeHandler(self.app, {"taskId": "t1"})
        admin_api._cancel_task(h, None)
        self.assertTrue(h.sent[0][1]["cancelled"])
        self.assertEqual(self.app.store.get_task("t1")["status"], "cancelled")


class WorkIdentityTest(unittest.TestCase):
    """私聊人格与圆桌工作身份必须是两套互不覆盖的身份。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_identity_")
        self.app = make_app(self.dir)
        self.app.store.create_chat("c1", "项目圆桌", "c1", "group")

    def tearDown(self):
        self.app.orchestrator.shutdown()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_default_models_have_work_identity(self):
        models = _default_models()
        self.assertEqual([m.display_work_name() for m in models],
                         ["演示模型 A", "演示模型 B", "演示模型 C", "演示模型 D"])
        self.assertEqual([m.work_role() for m in models],
                         ["创意发散", "逻辑分析", "需求洞察", "落地执行"])

    def test_default_models_have_two_avatars(self):
        models = _default_models()
        self.assertEqual(models[0].avatar, "/assets/avatars/persona-1.jpg")
        self.assertEqual(models[0].work_avatar, "/assets/avatars/work-1.jpg")
        self.assertTrue(all(m.avatar and m.work_avatar for m in models))
        pub = models[2].public_dict()
        self.assertEqual(pub["avatar"], "/assets/avatars/persona-3.jpg")
        self.assertEqual(pub["workAvatar"], "/assets/avatars/work-3.jpg")

    def test_roundtable_prompt_uses_work_identity_not_persona(self):
        m = self.app.config.models[0]
        sys = self.app.orchestrator._compose_messages(
            [{"role": "user", "content": "排一下上线计划"}], m, "c1",
            mode="roundtable")[0]["content"]
        self.assertIn(m.display_work_name(), sys)
        self.assertIn(m.work_role(), sys)
        self.assertNotIn(m.persona, sys)

    def test_direct_prompt_uses_persona(self):
        m = self.app.config.models[0]
        sys = self.app.orchestrator._compose_messages(
            [{"role": "user", "content": "今天有点累"}], m, "c1",
            mode="direct")[0]["content"]
        self.assertIn(m.name, sys)
        self.assertIn(m.persona, sys)

    def test_contribution_author_depends_on_mode(self):
        m = self.app.config.models[0]
        self.app.store.create_task("t-work", "c1", "roundtable", [m.id])
        self.app.store.create_task("t-chat", "c1", "direct", [m.id])
        work_task = self.app.store.get_task("t-work")
        chat_task = self.app.store.get_task("t-chat")

        self.app.orchestrator._write_contribution(work_task, m, "工作回复")
        self.app.orchestrator._write_contribution(chat_task, m, "私聊回复")
        msgs = self.app.store.list_messages("c1", limit=10)
        by_content = {x["content"]: x for x in msgs}
        self.assertEqual(by_content["工作回复"]["author_name"], m.display_work_name())
        self.assertEqual(by_content["工作回复"]["meta"]["role"], m.work_role())
        self.assertEqual(by_content["私聊回复"]["author_name"], m.name)

    def test_persona_override_keeps_work_identity(self):
        m = self.app.config.models[0]
        work_before = m.display_work_name()
        role_before = m.work_role()
        h = FakeHandler(self.app, {"modelId": m.id, "name": "新私聊名", "persona": "新私聊人格"})
        personas_api._update(h, None)
        self.assertEqual(h.sent[0][0], 200)
        updated = next(x for x in self.app.config.models if x.id == m.id)
        self.assertEqual(updated.name, "新私聊名")
        self.assertEqual(updated.persona, "新私聊人格")
        self.assertEqual(updated.display_work_name(), work_before)
        self.assertEqual(updated.work_role(), role_before)


class LogsTest(unittest.TestCase):
    def test_snapshot_level_filter_and_query(self):
        logs.setup("DEBUG")
        import logging
        lg = logging.getLogger("warmharbor.test")
        lg.debug("调试-苹果")
        lg.warning("警告-香蕉")
        only_warn = logs.snapshot(level="WARNING", limit=50)
        self.assertTrue(all(x["level"] in ("WARNING", "ERROR", "CRITICAL") for x in only_warn))
        found = logs.snapshot(limit=50, query="苹果")
        self.assertTrue(any("苹果" in x["message"] for x in found))
        logs.set_level("INFO")


class ChatAttachmentTest(unittest.TestCase):
    PNG_1PX = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk"
               "YAAAAAYAAjCB0C8AAAAASUVORK5CYII=")

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_up_")
        self.app = make_app(self.dir)
        self.app.store.create_chat("c1", "测试", "c1", "group", {})

    def tearDown(self):
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_upload_and_message_attachment(self):
        png = base64.b64encode(base64.b64decode(self.PNG_1PX)).decode()
        h = FakeHandler(self.app, {"name": "海边.png",
                                   "data": "data:image/png;base64," + png})
        uploads_api._upload(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["kind"], "image")
        self.assertTrue(body["url"].startswith("/uploads/"))
        full = os.path.join(self.dir, "uploads", os.path.basename(body["url"]))
        self.assertTrue(os.path.isfile(full))

        msg = self.app.orchestrator.submit_user_message("c1", "", [], [body])
        self.assertEqual(msg["meta"]["attachments"][0]["url"], body["url"])
        history = self.app.orchestrator._build_history("c1")
        self.assertIn("海边.png", history[-1]["content"])

    def test_verify_detects_tampering(self):
        self.app.orchestrator.submit_user_message("c1", "原始内容", [])
        ok = self.app.store.verify_messages("c1")
        self.assertTrue(ok["ok"])
        self.assertEqual(ok["total"], 1)
        first = self.app.store.list_messages("c1")[0]
        self.assertTrue(first["checksum"])
        with self.app.store._lock:
            self.app.store.conn.execute(
                "UPDATE messages SET content=? WHERE chat_id=?", ("被改过", "c1"))
            self.app.store.conn.commit()
        bad = self.app.store.verify_messages("c1")
        self.assertFalse(bad["ok"])
        self.assertEqual(len(bad["mismatched"]), 1)

    def test_memory_dedup(self):
        a = self.app.memory.write("personal", "note", "喜欢  海边")
        b = self.app.memory.write("personal", "note", "喜欢 海边")
        self.assertTrue(b.get("duplicate"))
        self.assertEqual(a["id"], b["id"])
        self.assertEqual(len(self.app.store.list_memories("personal")), 1)

    def test_verify_route(self):
        self.app.orchestrator.submit_user_message("c1", "hi", [])
        h = FakeHandler(self.app, path="/api/chats/c1/verify")
        parsed = type("P", (), {"path": "/api/chats/c1/verify"})()
        chats_api._chat_detail(h, parsed)
        self.assertEqual(h.sent[0][0], 200)
        self.assertTrue(h.sent[0][1]["ok"])
        self.assertEqual(h.sent[0][1]["total"], 1)

    def test_clean_attachments_rejects_external(self):
        got = chats_api._clean_attachments([
            {"url": "/uploads/x.png", "name": "x", "size": 3, "kind": "image"},
            {"url": "https://evil.example/x.png"},
            {"url": "javascript:alert(1)"},
        ])
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]["url"], "/uploads/x.png")


class MessageManageTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_mm_")
        self.app = make_app(self.dir)
        self.app.store.create_chat("c1", "来源", "c1", "group", {})
        self.app.store.create_chat("c2", "目标", "c2", "group", {})

    def tearDown(self):
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_delete_message(self):
        self.app.store.add_message("m1", "c1", "user", "text", "要删除",
                                   author_id="user", author_name="我")
        h = FakeHandler(self.app, {"id": "m1"})
        chats_api._delete_message(h, None)
        self.assertEqual(h.sent[0][0], 200)
        self.assertTrue(h.sent[0][1]["deleted"])
        self.assertIsNone(self.app.store.get_message("m1"))

    def test_forward_message_keeps_content(self):
        self.app.store.add_message("m2", "c1", "assistant", "contribution", "可转发的回复",
                                   author_id="demo-xinglan", author_name="演示模型 A")
        h = FakeHandler(self.app, {"id": "m2", "chatId": "c2"})
        chats_api._forward_message(h, None)
        out = h.sent[0][1]["message"]
        self.assertEqual(out["chatId"], "c2")
        self.assertEqual(out["content"], "可转发的回复")
        self.assertEqual(out["meta"]["forwardedFrom"]["authorName"], "演示模型 A")

    def test_forward_missing_target(self):
        self.app.store.add_message("m3", "c1", "user", "text", "x")
        h = FakeHandler(self.app, {"id": "m3", "chatId": "nope"})
        chats_api._forward_message(h, None)
        self.assertEqual(h.sent[0][0], 404)


class PublicAccessTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_net_")
        self.app = make_app(self.dir)

    def tearDown(self):
        public_access.stop()
        self.app.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_status_shape(self):
        st = public_access.status(8787)
        for key in ("available", "running", "url", "lan", "provider"):
            self.assertIn(key, st)
        self.assertFalse(st["running"])

    def test_ensure_token_writes_file(self):
        self.app.config.gateway_token = ""
        token = public_access.ensure_token(self.app.config)
        self.assertTrue(token)
        self.assertEqual(self.app.config.gateway_token, token)
        path = os.path.join(self.dir, "gateway_token.txt")
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(public_access.ensure_token(self.app.config), "")

    def test_start_without_binary_issues_no_token(self):
        self.app.config.gateway_token = ""
        h = FakeHandler(self.app, {"action": "start"})
        with patch("gateway.public_access.binary_path", return_value=""):
            public_api._admin_net_action(h, None)
        self.assertEqual(h.sent[0][0], 400)
        self.assertIn("cloudflared", h.sent[0][1]["error"])
        self.assertFalse(os.path.isfile(os.path.join(self.dir, "gateway_token.txt")))

    def test_link_requires_running_tunnel(self):
        h = FakeHandler(self.app, {"action": "link"})
        public_api._admin_net_action(h, None)
        self.assertEqual(h.sent[0][0], 400)

    def test_link_carries_token_for_phone(self):
        self.app.config.gateway_token = "tok-123"
        h = FakeHandler(self.app, {"action": "link"})
        fake = {"available": True, "provider": "cloudflared", "running": True,
                "starting": False, "url": "https://demo.trycloudflare.com",
                "error": "", "lan": "http://127.0.0.1:8787"}
        with patch("gateway.public_api.public_access.status", return_value=fake):
            public_api._admin_net_action(h, None)
        status, body = h.sent[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["link"], "https://demo.trycloudflare.com/?token=tok-123#/")

    def test_unknown_action_rejected(self):
        h = FakeHandler(self.app, {"action": "launch"})
        public_api._admin_net_action(h, None)
        self.assertEqual(h.sent[0][0], 400)


if __name__ == "__main__":
    unittest.main()
