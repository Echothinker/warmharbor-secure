import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "services", "gateway"))

from gateway.config import load_config, ModelConfig, Config  # noqa: E402


class ConfigTest(unittest.TestCase):
    def test_default_four_mock_models(self):
        cfg = load_config()
        self.assertEqual(len(cfg.models), 4)
        self.assertFalse(cfg.any_real_model())
        self.assertTrue(all(m.adapter == "mock" for m in cfg.models))

    def test_public_dict_excludes_api_key_field(self):
        m = ModelConfig(id="x", name="X", api_key="secret123",
                        base_url="http://x", model="gpt")
        self.assertNotIn("api_key", m.public_dict())

    def test_public_dict_never_leaks_secret_value(self):
        m = ModelConfig(id="x", name="X", api_key="secret123",
                        base_url="http://x", model="gpt")
        self.assertNotIn("secret123", str(m.public_dict()))

    def test_is_real_logic(self):
        self.assertFalse(ModelConfig(id="m", name="M", adapter="mock").is_real())
        real = ModelConfig(id="r", name="R", adapter="openai_compatible",
                           api_key="k", base_url="http://x", model="gpt")
        self.assertTrue(real.is_real())
        incomplete = ModelConfig(id="i", name="I", adapter="openai_compatible", api_key="k")
        self.assertFalse(incomplete.is_real())

    def test_any_real_model_detects_one_real(self):
        cfg = Config(models=[
            ModelConfig(id="a", name="A", adapter="mock"),
            ModelConfig(id="b", name="B", adapter="openai_compatible",
                        api_key="k", base_url="u", model="m"),
        ])
        self.assertTrue(cfg.any_real_model())


if __name__ == "__main__":
    unittest.main()
