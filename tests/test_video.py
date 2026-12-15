import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway import video_search  # noqa: E402


def fake_items():
    return [{
        "title": "t", "cover": "//i/x.jpg", "author": "a",
        "plays": 5, "duration": "1:00",
        "url": "http://www.bilibili.com/video/x",
        "source": "B站公开搜索", "degraded": False,
    }]


class VideoSearchTest(unittest.TestCase):
    def test_success_returns_real_items(self):
        with mock.patch.dict(video_search._SEARCHERS, {"bilibili": lambda q: fake_items()}):
            r = video_search.search("bilibili", "猫")
        self.assertFalse(r["degraded"])
        self.assertEqual(len(r["items"]), 1)
        self.assertTrue(r["items"][0]["cover"].startswith("https://"))
        self.assertTrue(r["items"][0]["url"].startswith("https://"))
        self.assertIn("B站", r["items"][0]["source"])

    def test_exception_degrades_without_raising(self):
        with mock.patch.dict(video_search._SEARCHERS, {"bilibili": mock.Mock(side_effect=Exception("boom"))}):
            r = video_search.search("bilibili", "猫")  # 不抛 500
        self.assertTrue(r["degraded"])
        self.assertEqual(len(r["items"]), 1)
        self.assertIn("bilibili.com", r["items"][0]["url"])
        self.assertIn("搜索直达", r["items"][0]["source"])

    def test_empty_result_degrades(self):
        with mock.patch.dict(video_search._SEARCHERS, {"bilibili": lambda q: []}):
            r = video_search.search("bilibili", "猫")
        self.assertTrue(r["degraded"])

    def test_douyin_degrades_to_search_redirect(self):
        r = video_search.search("douyin", "猫")
        self.assertTrue(r["degraded"])
        self.assertIn("douyin.com", r["items"][0]["url"])

    def test_qq_degrades(self):
        r = video_search.search("qq", "猫")
        self.assertTrue(r["degraded"])
        self.assertIn("qq.com", r["items"][0]["url"])

    def test_unknown_platform_raises(self):
        with self.assertRaises(ValueError):
            video_search.search("weird", "猫")

    def test_embed_url_built_from_bvid(self):
        url = video_search._embed_url("BV1xx411c7mD")
        self.assertIn("player.bilibili.com", url)
        self.assertIn("BV1xx411c7mD", url)

    def test_embed_url_empty_without_bvid(self):
        self.assertEqual(video_search._embed_url(""), "")

    def test_unknown_platform_http_returns_400(self):
        class FakeHandler:
            def __init__(self):
                self.status = None
                self.body = None

            def send_json(self, status, body):
                self.status = status
                self.body = body

        class FakeParsed:
            query = "platform=weird&q=猫"

        h = FakeHandler()
        video_search._video_search(h, FakeParsed())
        self.assertEqual(h.status, 400)
        self.assertEqual(h.body.get("error"), "unknown_platform")


if __name__ == "__main__":
    unittest.main()
