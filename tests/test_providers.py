"""供应商预设：必须涵盖 gpt / claude / gemini / grok / meta / muse。"""

import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.config import ModelConfig  # noqa: E402
from gateway.providers import (PROVIDER_BY_ID, apply_presets,  # noqa: E402
                               public_list)


class ProvidersTest(unittest.TestCase):
    def test_required_providers_present(self):
        for pid in ["gpt", "claude", "gemini", "grok", "meta", "muse"]:
            self.assertIn(pid, PROVIDER_BY_ID)

    def test_apply_presets_for_claude(self):
        m = ModelConfig(id="c", name="C", provider="claude")
        apply_presets([m])
        self.assertEqual(m.adapter, "anthropic")
        self.assertIn("anthropic.com", m.base_url)
        self.assertTrue(m.model)

    def test_apply_presets_for_gemini(self):
        m = ModelConfig(id="g", name="G", provider="gemini")
        apply_presets([m])
        self.assertEqual(m.adapter, "gemini")
        self.assertIn("generativelanguage", m.base_url)

    def test_grok_and_gpt_are_openai_compatible(self):
        for pid in ["gpt", "grok", "meta"]:
            m = ModelConfig(id=pid, name=pid, provider=pid)
            apply_presets([m])
            self.assertEqual(m.adapter, "openai_compatible")
            self.assertTrue(m.base_url)

    def test_muse_points_to_local_test_endpoint(self):
        m = ModelConfig(id="m", name="M", provider="muse")
        apply_presets([m], port=9000)
        self.assertIn("127.0.0.1:9000", m.base_url)
        self.assertIn("/api/_test/muse/v1", m.base_url)
        self.assertEqual(m.model, "muse-test")

    def test_muse_user_base_url_not_overwritten(self):
        m = ModelConfig(id="m", name="M", provider="muse",
                        base_url="https://the-real-muse.example/v1")
        apply_presets([m], port=9000)
        self.assertEqual(m.base_url, "https://the-real-muse.example/v1")

    def test_user_values_not_overwritten(self):
        m = ModelConfig(id="x", name="X", provider="gpt",
                        adapter="openai_compatible", base_url="https://my.proxy/v1",
                        model="my-model")
        apply_presets([m])
        self.assertEqual(m.base_url, "https://my.proxy/v1")
        self.assertEqual(m.model, "my-model")

    def test_public_list_has_no_secret_fields(self):
        for item in public_list():
            self.assertNotIn("api_key", item)
            self.assertIn("label", item)
            self.assertIn("adapter", item)


if __name__ == "__main__":
    unittest.main()
