"""移动端静态回归测试：读取前端源码，断言结构、路由、诚实性与隐私约束。
无需启动浏览器或网关。
"""
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))


def read(name):
    with open(os.path.join(ROOT, name), encoding="utf-8") as f:
        return f.read()


APP = read("js/app.js")
HTML = read("index.html")
CSS = read("styles.css")
MANIFEST = read("manifest.webmanifest")


def read_admin(name):
    with open(os.path.join(ROOT, "..", "admin", name), encoding="utf-8") as f:
        return f.read()


ADMIN = read_admin("admin.js")
SW = read("sw.js")


class StaticTest(unittest.TestCase):

    # ---- 四标签与路由 ----
    def test_four_tabs(self):
        for t in ["圆桌", "岛民", "潮汐", "小屋"]:
            self.assertIn(t, APP)

    def test_tabbar_is_floating_dock(self):
        self.assertIn("tabbar button .lb", CSS)
        self.assertIn(".lb { display: none", CSS)

    def test_home_is_roundtable_board(self):
        for token in ["home-hero", "table-card", "avatarStack", "tc-stack"]:
            self.assertIn(token, APP)

    def test_contacts_is_islander_grid(self):
        for token in ["islander-grid", "is-avatar", "renderContacts"]:
            self.assertIn(token, APP)

    def test_discover_is_tide(self):
        self.assertIn("tide-tiles", APP)
        self.assertIn("潮汐动态", APP)

    def test_me_is_room_grid(self):
        for token in ["room-grid", "room-tile", "小屋抽屉"]:
            self.assertIn(token, APP)

    def test_chat_has_roster_strip(self):
        self.assertIn("table-roster", APP)
        self.assertIn("drawRoster", APP)

    def test_persona_and_memory_entries(self):
        for token in ["qMemory", "mePersona", "meMemory", "workbench-entries"]:
            self.assertIn(token, APP)
        self.assertIn('openDrawer("persona", b.dataset.mid)', APP)

    def test_persona_can_be_renamed(self):
        for token in ["pc-name-input", "私聊姓名", "保存私聊人格"]:
            self.assertIn(token, APP)

    def test_settings_lists_supported_providers(self):
        self.assertIn("/api/providers", APP)
        self.assertIn("支持的模型接口", APP)

    def test_hash_routes_covered(self):
        for r in ["chats", "contacts", "discover", "video", "me",
                  "settings", "diary", "mood", "memory",
                  "moments", "compose"]:
            self.assertIn('case "' + r + '"', APP, "missing route: " + r)

    def test_home_redirect_logic(self):
        self.assertIn('location.hash === "#/home"', APP)

    def test_tabbar_uses_hash(self):
        self.assertIn("data-hash", APP)

    # ---- 聊天 ----
    def test_compose_default_three_members(self):
        self.assertIn("i < 3", APP)

    def test_at_all_checkbox(self):
        self.assertIn("atAll", APP)

    def test_sse_integration(self):
        self.assertIn("EventSource", APP)
        self.assertIn("after=", APP)
        self.assertIn("message.created", APP)

    def test_interrupt_and_cancel(self):
        self.assertIn("interrupt", APP)
        self.assertIn("cancel", APP)

    def test_summary_kind_present(self):
        self.assertIn("summary", APP)

    # ---- 诚实性 ----
    def test_demo_mode_labels(self):
        self.assertIn("演示模式", APP)
        self.assertIn("演示回复", APP)

    def test_token_never_written_to_localstorage(self):
        self.assertNotIn("localStorage.setItem", APP)

    def test_token_kept_in_memory_only(self):
        self.assertIn("state.token", APP)

    # ---- 视频 ----
    def test_video_source_label(self):
        self.assertIn("来源：", APP)

    def test_video_degraded_tip(self):
        self.assertIn("degraded", APP)
        self.assertIn("降级", APP)

    def test_video_opens_official_new_tab(self):
        self.assertIn('target="_blank"', APP)

    # ---- 发现/朋友圈 ----
    def test_moments_only_summary_and_diary(self):
        self.assertIn('kind === "summary"', APP)
        self.assertIn("scopeId=diary", APP)

    # ---- 我/设置 ----
    def test_settings_real_model_guide(self):
        self.assertIn("config.json", APP)
        self.assertIn("api_key", APP)

    def test_personal_memory_scope(self):
        self.assertIn("scopeId=personal", APP)

    def test_diary_and_mood_scopes(self):
        self.assertIn("scopeId=diary", APP)
        self.assertIn("mood", APP)

    def test_direct_chat_entry(self):
        self.assertIn("openDirect", APP)

    # ---- 语音 ----
    def test_voice_recording_resources(self):
        self.assertIn("getUserMedia", APP)
        self.assertIn("getTracks", APP)
        self.assertIn("revokeObjectURL", APP)
        self.assertIn("MediaRecorder", APP)

    # ---- 安全/XSS ----
    def test_escapes_html(self):
        self.assertIn("textContent", APP)

    def test_hidden_attribute_enforced(self):
        self.assertIn("[hidden]", CSS)
        self.assertIn("display: none", CSS)

    # ---- PWA / 视觉 ----
    def test_manifest_referenced(self):
        self.assertIn("manifest.webmanifest", HTML)

    def test_manifest_standalone_theme(self):
        self.assertIn("standalone", MANIFEST)
        self.assertIn("theme_color", MANIFEST)

    def test_sw_cleans_only_warmharbor_caches(self):
        self.assertIn('startsWith("warmharbor-")', SW)
        self.assertIn("/api/", SW)  # 不缓存 API

    def test_warm_color_palette(self):
        self.assertIn("#ff8a5b", CSS)

    def test_safe_area_inset(self):
        self.assertIn("safe-area-inset-bottom", CSS)

    def test_viewport_meta(self):
        self.assertIn("viewport", HTML)
        self.assertIn("viewport-fit=cover", HTML)

    # ---- 通用 ----
    def test_toast_helper_exists(self):
        self.assertIn("toast", APP)

    def test_api_sends_auth_header(self):
        self.assertIn("Authorization", APP)

    # ---- 上划工作台 ----
    def test_drawer_and_player_containers(self):
        self.assertIn('id="drawer"', HTML)
        self.assertIn('id="player"', HTML)
        self.assertIn('id="wbPill"', HTML)

    def test_drawer_three_panels(self):
        for label in ["私聊人格", "记忆", "浏览记录"]:
            self.assertIn(label, APP)

    def test_two_identity_systems(self):
        # 私聊人格与圆桌工作身份在界面上明确分开
        for token in ["workName", "workRoleOf", "工作身份", "圆桌工作成员",
                      "私聊人格", "仅影响一对一私聊"]:
            self.assertIn(token, APP)
        self.assertIn(".work-role", CSS)
        self.assertIn(".roster-role", CSS)

    def test_two_identity_avatars(self):
        # 两套身份各有独立头像
        for token in ["workAvatar", "avatarUrlOf", "faceOf", "av-face"]:
            self.assertIn(token, APP)
        self.assertIn(".av-face", CSS)

    def test_chat_attachments_and_integrity(self):
        # 图片 / 文件 / 表情 / 校验 / 断线提示
        for token in ["attachBtn", "attachFile", "/api/uploads", "emojiPanel",
                      "msg-img", "msg-file", "chatVerify", "/verify", "setNetBar"]:
            self.assertIn(token, APP)
        for token in [".msg-img", ".msg-file", ".emoji-panel", ".netbar"]:
            self.assertIn(token, CSS)

    def test_message_management(self):
        for token in ["openMessageMenu", "openForwardPicker", "/api/messages/delete",
                      "/api/messages/forward", "data-mid", "message.deleted",
                      "openChatSearch", "exportChat", "SHA-256"]:
            self.assertIn(token, APP)
        self.assertIn("复制文字", APP)
        self.assertIn("转发到", APP)
        self.assertIn("导出记录", APP)
        # 删除增加二次确认，避免误删
        self.assertIn("确认删除这条消息", APP)
        self.assertIn("delOk", APP)

    def test_chat_polish(self):
        # 日期分隔 + 每条消息时间
        for token in ["dayDividerFor", "dayKey", "clockLabel", "msg-time", "day-divider"]:
            self.assertIn(token, APP)
        self.assertIn("今天", APP)
        self.assertIn("昨天", APP)
        # 粘贴 / 拖拽上传走同一入口
        for token in ["addPendingFile", "paste", "dragover", "drop", "drag-over"]:
            self.assertIn(token, APP)
        # 图片预览：Esc / 点击背景关闭
        for token in ["onImgKey", "img-close"]:
            self.assertIn(token, APP)
        # 输入框自适应高度
        self.assertIn("autoSize", APP)
        for token in [".day-divider", ".msg-time", ".drag-over"]:
            self.assertIn(token, CSS)

    def test_public_access_entry(self):
        for token in ["/api/net", "远程访问", "copyNet"]:
            self.assertIn(token, APP)
        for token in ["/api/admin/net", "netStart", "公网访问", "cloudflared"]:
            self.assertIn(token, ADMIN)

    def test_islander_can_be_added(self):
        # 岛民页可直接添加成员（含两套头像上传）
        for token in ["islanderAdd", "openAddIslander", "添加岛民",
                      "/api/admin/models", "/api/admin/avatar"]:
            self.assertIn(token, APP)
        self.assertIn(".is-add", CSS)
        self.assertIn(".add-sheet", CSS)
        for name in ["persona-1", "persona-2", "persona-3", "persona-4",
                     "work-1", "work-2", "work-3", "work-4"]:
            self.assertTrue(
                os.path.isfile(os.path.join(ROOT, "assets", "avatars", name + ".jpg")),
                name + ".jpg 缺失",
            )

    def test_islander_can_be_deleted(self):
        # 岛民卡片可删除（带二次确认）；「至少保留一位」由后端校验并以 toast 提示
        for token in ["deleteIslander", "/api/admin/models/delete", "is-del",
                      "确认删除"]:
            self.assertIn(token, APP)
        self.assertIn(".is-del", CSS)

    def test_tide_enriched(self):
        # 潮汐页：横幅统计 + 快捷入口 + 动态筛选/刷新
        for token in ["TIDE_QUOTES", "tide-hero", "tide-stats", "tide-quote",
                      "tideRefresh", "filter-chips", "发起圆桌", "写日记", "记心情"]:
            self.assertIn(token, APP)
        for token in [".tide-hero", ".tide-stats", ".tide-quote",
                      ".filter-chips", ".chip.active", ".tide-tile.t3"]:
            self.assertIn(token, CSS)

    def test_admin_can_delete_model(self):
        for token in ["model-del", "/api/admin/models/delete", "确认删除成员"]:
            self.assertIn(token, ADMIN)

    def test_swipe_up_gesture(self):
        self.assertIn("bindSwipe", APP)
        self.assertIn("touchstart", APP)
        self.assertIn("touchend", APP)

    def test_persona_injection_api(self):
        self.assertIn("/api/personas", APP)
        self.assertIn("保存私聊人格", APP)
        self.assertIn("persona-note", APP)

    def test_memory_panel_scopes(self):
        self.assertIn("renderMemoryTab", APP)
        self.assertIn("scopeName", APP)

    def test_history_panel_api(self):
        self.assertIn("/api/video/history", APP)
        self.assertIn("/api/video/history/clear", APP)

    # ---- 站内播放 ----
    def test_video_opens_in_app(self):
        self.assertIn("openVideo", APP)
        self.assertIn("embedUrl", APP)
        self.assertIn(r"player\.bilibili\.com", APP)
        self.assertIn("站内", APP)

    def test_video_player_iframe(self):
        self.assertIn("<iframe", APP)

    # ---- 美术 ----
    def test_art_animations_and_gradients(self):
        for token in ["fadeUp", "linear-gradient", "backdrop-filter"]:
            self.assertIn(token, CSS)

    # ---- 主题外观 ----
    def test_appearance_system(self):
        for token in ["applyAppearance", "loadAppearance", "saveAppearance",
                      "/api/appearance", "accent-chip", "appearanceCard",
                      "dataset.accent", "dataset.theme"]:
            self.assertIn(token, APP)
        self.assertIn('[data-theme="dark"]', CSS)
        self.assertIn('[data-accent="ocean"]', CSS)

    def test_appearance_controls_in_settings(self):
        for token in ["apTheme", "apAccent", "apRadius", "apFont", "apCompact", "apMotion"]:
            self.assertIn(token, APP)

    # ---- 管理台入口 ----
    def test_admin_console_entry(self):
        self.assertIn('"/admin/"', APP)
        self.assertIn("管理台", APP)

    # ---- 会话管理 ----
    def test_chat_management(self):
        for token in ["openChatMenu", "/rename", "/delete", "chatMenuBtn", "重命名"]:
            self.assertIn(token, APP)

    # ---- 语音识别与兜底 ----
    def test_speech_recognition_with_recorder_fallback(self):
        self.assertIn("SpeechRecognition", APP)
        self.assertIn("webkitSpeechRecognition", APP)
        self.assertIn("toggleVoice", APP)
        self.assertIn("MediaRecorder", APP)   # 兜底仍保留

    # ---- 记忆管理 ----
    def test_memory_update_and_delete(self):
        for token in ["/api/memories/update", "/api/memories/delete", "mi-btn", "标为重要"]:
            self.assertIn(token, APP)
        self.assertIn(".mi-actions", CSS)

    # ---- SSE 断线重连 ----
    def test_sse_manual_reconnect(self):
        self.assertIn("sseRetry", APP)
        self.assertIn("sseTimer", APP)
        self.assertIn("setTimeout(openSSE", APP)

    # ---- 公网访问与令牌会话 ----
    def test_phone_link_token_intake(self):
        # 手机访问链接 (?token=) 可直接进入，令牌只留在当前标签页
        for token in ["intakeToken", "sessionStorage", "warmharbor_token",
                      "forgetToken", "clearToken", "history.replaceState"]:
            self.assertIn(token, APP)
        self.assertNotIn("localStorage.setItem", APP)

    def test_admin_public_access_polish(self):
        # 管理台：缺 cloudflared 时禁用启动、启动中有忙状态、可复制手机链接
        for token in ["netLink", "复制手机访问链接", "正在启动", "请先下载 cloudflared"]:
            self.assertIn(token, ADMIN)

    # ---- 鲸蓝星：导览地图 ----
    def test_tr_5_atlas_map(self):
        # APP 里出现地图容器、岛民标记、指北针与渲染函数；CSS 里有地图样式
        for token in ["atlas-map", "islander-marker", "compass", "renderAtlas"]:
            self.assertIn(token, APP)
        self.assertIn(".atlas-map", CSS)

    # ---- 鲸蓝星：明信片墙与潮汐整合 ----
    def test_tr_6_postcards(self):
        for token in ["postcard-wall", "postcard", "stamp", "tide-postcard"]:
            self.assertIn(token, APP)
        # 潮汐筛选里出现「明信片」过滤项
        self.assertIn('data-f="postcard"', APP)
        self.assertIn("明信片", APP)

    # ---- 鲸蓝星：岛民详情 / 状态条 / 世界钟 ----
    def test_tr_7_islander_detail_clock(self):
        for token in ["whereabouts-timeline", "stat-bar", "world-clock"]:
            self.assertIn(token, APP)

    # ---- 鲸蓝星：纸感手账美学 ----
    def test_tr_8_paper_aesthetic(self):
        # 衬线字体变量、纸纹背景类、邮戳贴纸样式
        self.assertIn("--font-serif", CSS)
        self.assertIn(".paper-bg", CSS)
        self.assertIn(".stamp", CSS)

    def test_tr_9_ccms_memory_badge(self):
        # 岛民详情页展示 CCMS 认知记忆引擎徽标，并读取后端返回的 engine 字段
        self.assertIn("mem-engine", APP)
        self.assertIn("mem-engine", CSS)
        self.assertIn('mem.engine', APP)
        api_py = os.path.join(os.path.dirname(__file__), "..", "..", "..",
                              "services", "gateway", "gateway", "islands_api.py")
        with open(api_py, encoding="utf-8") as f:
            self.assertIn("/api/memory/status", f.read())

    def test_tr_10_image_config_hint(self):
        # 明信片墙内嵌文生图配置引导：未配置时提示，密钥只走环境变量
        self.assertIn("image-config-hint", APP)
        self.assertIn(".image-config-hint", CSS)
        self.assertIn("mountImageConfigHint", APP)
        self.assertIn("WARMHARBOR_IMAGE_API_KEY", APP)
        self.assertIn("ark.cn-beijing.volces.com", APP)
        self.assertIn("islands/config", APP)
        self.assertIn("wh_imgcfg_hide", APP)  # 本次会话可关闭

    def test_tr_10_channels(self):
        # 外部通道页：QQ 接入（状态 / 模拟 / 消息流）+ B 站同步（Cookie / 同步）
        for token in ["renderChannels", "ch-msg", "/api/qq/simulate",
                      "/api/bilibili/sync"]:
            self.assertIn(token, APP)
        for token in [".channel-card", ".ch-badge"]:
            self.assertIn(token, CSS)

    def test_tr_11_warmth_layout(self):
        # 温馨度与布局打磨：尊重减少动画、底部安全间隙、进入微动效、图片懒加载
        for token in ["prefers-reduced-motion", "safe-area-inset-bottom", "fade-up"]:
            self.assertIn(token, CSS)
        self.assertIn('loading="lazy"', APP)

    def test_tr_12_sunny_palette(self):
        # 阳光白昼：近白暖米底、页面顶部暖阳光晕、卡片 1px 日光高光；落日深橙退场
        self.assertIn("#fffdf7", CSS)          # 页面底色（暖白，不用纯白）
        self.assertIn("radial-gradient", CSS)  # 阳光光晕 / 日光渐变
        self.assertIn("inset 0 1px 0", CSS)    # 卡片顶部 1px 日光高光
        self.assertNotIn("#f2733f", CSS)       # 旧主色（落日深橙）已移除
        self.assertIn("--on-primary", CSS)     # 橙底文字走 token，保证对比度
        self.assertIn("--sun-halo", CSS)       # 光晕只由单一 token 提供


if __name__ == "__main__":
    unittest.main()
