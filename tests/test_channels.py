"""外部通道接入测试：QQ（OneBot 适配）与 B 站（账号级同步）。

不访问真实网络：出站与 B 站接口都打桩。
"""

import os
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.bilibili import BiliError, BiliService  # noqa: E402
from gateway.config import Config, ModelConfig, DEFAULT_CHANNELS  # noqa: E402
from gateway.qq import QqService, memory_scope, scene_of  # noqa: E402
from gateway.store import Store  # noqa: E402


class FakeGen:
    def gen_text(self, prompt, model_id=None):
        return f"收到啦：{prompt.splitlines()[-1][:20]}"


def make_cfg(data_dir, **channels):
    cfg = Config(
        data_dir=data_dir,
        models=[ModelConfig(id="demo-xinglan", name="星澜", persona="温柔", adapter="mock")],
        channels={**{k: dict(v) for k, v in DEFAULT_CHANNELS.items()}},
    )
    for name, patch_ in channels.items():
        cfg.channels[name].update(patch_)
    return cfg


class QqServiceTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_qq_")
        self.store = Store(os.path.join(self.dir, "t.db"))
        self.cfg = make_cfg(self.dir, qq={"enabled": True, "selfId": "10000",
                                          "defaultIslander": "demo-xinglan"})
        self.qq = QqService(self.store, self.cfg, gen=FakeGen())

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def _group_event(self, text="大家好呀", at=True, uid="20001", gid="3001"):
        segs = [{"type": "text", "data": {"text": text}}]
        if at:
            segs.insert(0, {"type": "at", "data": {"qq": "10000"}})
        return {
            "post_type": "message", "message_type": "group",
            "group_id": gid, "user_id": uid, "message_id": 11,
            "raw_message": ("[CQ:at,qq=10000] " if at else "") + text,
            "message": segs, "self_id": "10000",
            "sender": {"nickname": "小甲"},
        }

    def _private_event(self, text="在吗", uid="20002"):
        return {
            "post_type": "message", "message_type": "private",
            "user_id": uid, "message_id": 12, "raw_message": text,
            "message": [{"type": "text", "data": {"text": text}}],
            "self_id": "10000", "sender": {"nickname": "小乙"},
        }

    def test_scene_and_scope_mapping(self):
        self.assertEqual(scene_of("group", 3001, None), ("group", "3001"))
        self.assertEqual(scene_of("private", None, 20002), ("private", "20002"))
        self.assertNotEqual(memory_scope("group", "3001"), memory_scope("private", "3001"))

    def test_group_message_with_at_replies(self):
        res = self.qq.handle_event(self._group_event())
        self.assertTrue(res["replied"])
        self.assertEqual(res["scene"], "group")
        self.assertEqual(res["conversationId"], "3001")
        rows = self.store.list_qq_messages(10)
        self.assertEqual(len(rows), 2)  # 入站 + 出站
        self.assertEqual({r["direction"] for r in rows}, {"in", "out"})
        # 未配置 onebotUrl → 不真的发送
        self.assertFalse(res["delivered"])

    def test_group_without_at_records_but_silent(self):
        res = self.qq.handle_event(self._group_event(at=False))
        self.assertFalse(res["replied"])
        self.assertEqual(len(self.store.list_qq_messages(10)), 1)

    def test_private_message_replies(self):
        res = self.qq.handle_event(self._private_event())
        self.assertTrue(res["replied"])
        self.assertEqual(res["scene"], "private")
        self.assertEqual(res["conversationId"], "20002")

    def test_bot_own_message_ignored(self):
        ev = self._private_event(uid="10000")
        res = self.qq.handle_event(ev)
        self.assertTrue(res["ignored"])
        self.assertEqual(self.store.list_qq_messages(10), [])

    def test_non_message_event_ignored(self):
        self.assertTrue(self.qq.handle_event({"post_type": "notice"})["ignored"])
        self.assertTrue(self.qq.handle_event({"post_type": "message",
                                              "message_type": "discuss"})["ignored"])

    def test_manual_send_persists(self):
        item = self.qq.send_manual("group", "3001", "我来啦")
        self.assertEqual(item["direction"], "out")
        self.assertEqual(item["scene"], "group")
        self.assertFalse(item["delivered"])

    def test_webhook_secret(self):
        self.assertTrue(self.qq.check_secret(""))  # 未配置 secret 时放行
        self.cfg.channels["qq"]["webhookSecret"] = "s3cret"
        self.assertFalse(self.qq.check_secret(""))
        self.assertFalse(self.qq.check_secret("wrong"))
        self.assertTrue(self.qq.check_secret("s3cret"))

    def test_webhook_accepts_bearer_and_custom_header(self):
        from urllib.parse import urlparse

        from gateway import channels_api

        class H:
            def __init__(self, headers, app):
                self.headers = headers
                self.app = app
                self.sent = []

            def read_json_body(self):
                return {"post_type": "message", "message_type": "private",
                        "user_id": "20002", "raw_message": "在吗", "self_id": "10000"}

            def send_json(self, status, body, extra=None):
                self.sent.append((status, body))

        fake_app = type("A", (), {"qq": self.qq})()
        self.cfg.channels["qq"]["webhookSecret"] = "s3cret"
        for headers, expect in (
            ({"X-QQ-Secret": "s3cret"}, 200),
            ({"Authorization": "Bearer s3cret"}, 200),
            ({"Authorization": "Bearer nope"}, 401),
            ({}, 401),
        ):
            h = H(headers, fake_app)
            channels_api._qq_webhook(h, urlparse("/api/qq/onebot"))
            self.assertEqual(h.sent[0][0], expect, headers)

    def test_cq_codes_stripped_from_text(self):
        # 真实 NapCat 会把图片/表情拆成独立 segment，raw_message 里才有 CQ 码
        ev = {
            "post_type": "message", "message_type": "group",
            "group_id": "3001", "user_id": "20001", "message_id": 13,
            "raw_message": "[CQ:at,qq=10000] 看看这个[CQ:image,file=a.jpg]好美",
            "message": [
                {"type": "at", "data": {"qq": "10000"}},
                {"type": "text", "data": {"text": "看看这个"}},
                {"type": "image", "data": {"file": "a.jpg"}},
                {"type": "text", "data": {"text": "好美"}},
            ],
            "self_id": "10000", "sender": {"nickname": "小甲"},
        }
        res = self.qq.handle_event(ev)
        self.assertTrue(res["replied"])
        stored = [m for m in self.store.list_qq_messages(10) if m["direction"] == "in"][0]
        self.assertEqual(stored["content"], "看看这个好美")
        self.assertNotIn("[CQ:", stored["content"])

    def test_status_reports_stats(self):
        self.qq.handle_event(self._group_event())
        st = self.qq.status()
        self.assertTrue(st["enabled"])
        self.assertFalse(st["configured"])  # 没填 onebotUrl
        self.assertEqual(st["stats"]["total"], 2)
        self.assertEqual(st["stats"]["groupConversations"], 1)


class BiliServiceTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wh_bili_")
        self.store = Store(os.path.join(self.dir, "t.db"))
        self.cfg = make_cfg(self.dir, bilibili={"enabled": True})
        self.bili = BiliService(self.store, self.cfg)

    def tearDown(self):
        self.bili.stop()
        self.store.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_status_not_configured(self):
        st = self.bili.status()
        self.assertTrue(st["enabled"])
        self.assertFalse(st["configured"])
        self.assertFalse(st["hasCookie"])

    def test_sync_without_cookie(self):
        out = self.bili.sync()
        self.assertFalse(out["ok"])
        self.assertEqual(out["reason"], "not_configured")

    def test_sync_disabled(self):
        self.cfg.channels["bilibili"]["enabled"] = False
        self.assertEqual(self.bili.sync()["reason"], "disabled")

    def test_cookie_runtime_roundtrip(self):
        self.assertTrue(self.bili.set_cookie("SESSDATA=abc")["saved"])
        self.assertEqual(self.bili.cookie(), "SESSDATA=abc")
        self.assertTrue(os.path.isfile(os.path.join(self.dir, "bilibili.json")))
        self.assertTrue(self.bili.status()["configured"])
        self.bili.set_cookie("")
        self.assertEqual(self.bili.cookie(), "")

    def test_sync_history_and_favorites_dedup(self):
        self.bili.set_cookie("SESSDATA=abc")

        def fake_get(path, cookie, params=None, timeout=12.0):
            if path == "/x/web-interface/nav":
                return {"isLogin": True, "mid": 42, "uname": "测试号"}
            if path == "/x/web-interface/history/cursor":
                return {"list": [{
                    "title": "海边日落 4K", "cover": "//i0.hdslb.com/a.jpg",
                    "author_name": "摄影UP",
                    "history": {"bvid": "BV1xx", "oid": 1, "view_at": 1700000000},
                }]}
            if path == "/x/v3/fav/folder/created/list-all":
                return {"list": [{"id": 777, "title": "收藏夹"}]}
            if path == "/x/v3/fav/resource/list":
                return {"medias": [{"title": "深海纪录片", "cover": "//i0/b.jpg",
                                    "bvid": "BV2yy", "upper": {"name": "纪录片组"}}]}
            raise AssertionError(f"未预期的接口 {path}")

        with patch("gateway.bilibili._get", side_effect=fake_get):
            first = self.bili.sync()
            self.assertTrue(first["ok"])
            self.assertEqual(first["added"], 2)
            self.assertEqual(first["errors"], [])
            # 再同步一次：全部去重
            second = self.bili.sync()
            self.assertEqual(second["added"], 0)
            self.assertGreaterEqual(second["seen"], 2)

        items = self.store.list_video_history(10)
        self.assertEqual(len(items), 2)
        self.assertTrue(all(i["platform"] == "bilibili-sync" for i in items))
        self.assertEqual(self.bili.status()["syncedCount"], 2)
        self.assertEqual(self.bili.status()["uname"], "测试号")

    def test_sync_handles_expired_cookie(self):
        self.bili.set_cookie("SESSDATA=bad")

        def fake_get(path, cookie, params=None, timeout=12.0):
            raise BiliError("cookie 已失效或未登录（-101）")

        with patch("gateway.bilibili._get", side_effect=fake_get):
            out = self.bili.sync()
        self.assertFalse(out["ok"])
        self.assertIn("失效", out["reason"])
        self.assertEqual(self.store.list_video_history(10), [])


if __name__ == "__main__":
    unittest.main()
