# 暖屿 WarmHarbor — 安全审计修复版 发布说明

**版本**：v1.1.0-security · **发布日期**：2026-12-15 · **仓库**：`warmharbor-secure`

---

## 一、项目简介

暖屿（WarmHarbor）是一个**纯 Python 标准库、零第三方运行时依赖**的移动端多模块工作台，最初面向 TRAE 环境部署适配。它将多模型圆桌群聊、真实视频搜索、个人空间与运维管理台整合到一套可"一键启动"的本地服务中：

- **后端**：`services/gateway/` 下的 Python HTTP 网关（ThreadingHTTPServer），同源托管静态资源并提供 `/api/*` 接口；内置认证、限流、多模型适配器（gpt / claude / gemini / grok / meta / muse / compatible / mock）与 CCMS 认知记忆引擎。
- **前端**：`apps/mobile/` 移动端 PWA（海屿手账风格）+ `apps/admin/` 运维管理台，均为原生 HTML/CSS/JS，无需构建工具。
- **数据**：SQLite 本地持久化，运行时自动生成，不依赖外部数据库。

未配置任何真实模型密钥时，程序自动使用 4 个内置 Mock 岛民（星澜 / 小深 / 棉棉 / 阿澈），**开箱即可完整体验**；配置真实 API Key 后可无缝切换到真实模型。

---

## 二、本次审计与修复内容

本项目包在审计中发现 **2 项高危、3 项中危、2 项低危** 问题，现已全部处置。完整逐条清单（文件 / 位置 / 风险等级 / 修复建议）见 [`AUDIT.md`](AUDIT.md)。核心修复摘要：

| 等级 | 问题 | 处置 |
|---|---|---|
| 🔴 高危 | Android 签名私钥 `signing.keystore` 与明文密码随包泄露 | 签名材料全部不入库；建议轮换签名密钥 |
| 🔴 高危 | QQ OneBot 令牌与 Webhook 口令明文写在配置及 example 模板 | `config.json` 不入库；真实令牌替换为占位；强化 `.gitignore` |
| 🟠 中危 | 运行时用户数据（数据库 / 记忆 / 日志）随包分发 | 清空 `data/`，仅保留占位；整目录 gitignore |
| 🟠 中危 | README 暴露本机路径 `D:\LuckyLillia` 与内网 IP | 改为通用占位说明 |
| 🟠 中危 | Trae 分享缓存包混入 | 排除 `.trae-html-share-packages/` |
| 🟡 低危 | 测试伪令牌、扫描器误报 | 逐项核实并标注，无谓改动为零 |

**修复后复扫**：已知真实密钥串 0 命中；201 项测试全部通过；前后端启动验证成功。

---

## 三、本地运行指南

### 3.1 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows / macOS / Linux（跨平台） |
| Python | **3.10 及以上**（推荐 3.11 / 3.13） |
| 第三方依赖 | **无**（仅用 Python 标准库；可选 `pytest` 用于跑测试） |
| 浏览器 | 任意现代浏览器（移动端 PWA 与管理台） |
| 可选工具 | `cloudflared`（仅公网访问时需要）；`pytest`（仅跑测试时需要） |

### 3.2 安装与启动（三步）

```bash
# 1) 进入项目目录
cd warmharbor-secure

# 2) 无需安装依赖（零第三方运行时依赖）；如需跑测试：
#    pip install pytest

# 3) 一键启动（默认端口 8787）
python start.py
```

启动后终端会打印访问地址：

- **移动端 PWA**：<http://localhost:8787>
- **运维管理台**：<http://localhost:8787/admin/>
- **健康检查**：<http://localhost:8787/api/health>

自定义端口：`python start.py --port 9000`

局域网访问：终端会打印形如 `http://192.168.1.10:8787` 的地址，手机连同一 WiFi 即可打开。

### 3.3 配置真实模型（可选）

默认使用 Mock 演示模型。要使用真实模型：

```bash
cp config/config.example.json config/config.json
```

然后编辑 `config/config.json`，为成员填入 `provider` 与 `api_key`。密钥也支持环境变量注入（优先级高于配置文件）：

- `WARMHARBOR_IMAGE_API_KEY` / `WARMHARBOR_IMAGE_BASE_URL` / `WARMHARBOR_IMAGE_MODEL`（文生图）
- 网关令牌：`GATEWAY_TOKEN`（设置后所有 `/api/*` 需 Bearer 认证）

> **安全提示**：`config/config.json` 已被 `.gitignore` 排除，切勿手动提交。

### 3.4 运行测试

```bash
pip install pytest
python -m pytest
```

预期结果：全部通过（本次验证 201 passed）。

---

## 四、安全声明

- 本仓库**不包含任何真实密钥、令牌、密码或个人隐私数据**。
- 签名材料、运行时数据、本机路径信息已在发布前彻底清除。
- 若你曾分发过含真实凭证的旧版本，请按 `AUDIT.md` 的建议**轮换**相关密钥（尤其是 Android 签名密钥与 OneBot 令牌），因为删除文件不能使已泄露凭证失效。
- 开启公网访问时务必设置 `GATEWAY_TOKEN`，避免接口暴露在公网。

---

*本发布说明与安全审计报告同步发布。审计结论：修复后版本可安全用于本地运行与二次分发。*
