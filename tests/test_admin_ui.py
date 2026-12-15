"""管理台前端静态回归：结构、五个页面、接口与安全边界。"""

import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ADMIN = os.path.abspath(os.path.join(HERE, "..", "apps", "admin"))


def read(name):
    with open(os.path.join(ADMIN, name), encoding="utf-8") as f:
        return f.read()


HTML = read("index.html")
CSS = read("admin.css")
JS = read("admin.js")


class AdminUiTest(unittest.TestCase):
    def test_files_referenced(self):
        self.assertIn("/admin/admin.css", HTML)
        self.assertIn("/admin/admin.js", HTML)

    def test_five_pages(self):
        for page in ["总览", "任务", "日志", "配置", "设置"]:
            self.assertIn(page, HTML)
        for page in ["overview", "tasks", "logs", "config", "settings"]:
            self.assertIn(page, JS)

    def test_admin_api_endpoints(self):
        for api in ["/api/admin/overview", "/api/admin/tasks", "/api/admin/logs",
                    "/api/admin/config", "/api/appearance"]:
            self.assertIn(api, JS)

    def test_token_stays_in_memory(self):
        self.assertIn("state.token", JS)
        self.assertNotIn("localStorage.setItem(\"wh-admin-token", JS)

    def test_no_secret_leak_in_ui(self):
        self.assertNotIn("m.api_key", JS)
        self.assertIn("isConfigured", JS)

    def test_add_member_form(self):
        self.assertIn("addModelForm", JS)
        self.assertIn("/api/admin/models", JS)
        self.assertIn("新增成员", JS)

    def test_add_member_avatar_upload(self):
        for token in ["/api/admin/avatar", "nmAvatarFile", "nmWorkAvatarFile", "readAsDataURL"]:
            self.assertIn(token, JS)
        self.assertIn(".up-prev", CSS)

    def test_log_viewer_and_cancel(self):
        self.assertIn("logBox", JS)
        self.assertIn("autoLogs", JS)
        self.assertIn("/api/admin/tasks/cancel", JS)

    def test_dark_theme_supported(self):
        self.assertIn('[data-theme="dark"]', CSS)
        self.assertIn("themeBtn", JS)


if __name__ == "__main__":
    unittest.main()
