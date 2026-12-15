# 安全审计报告 — 暖屿 WarmHarbor / 移动端多模块工作台（TRAE 适配版）

- **审计日期**：2026-12-15
- **审计对象**：`WarmHarbor-2026-12-15.zip`（196 项）、`NuanYuApp - Google Play package.zip`（6 项）
- **审计范围**：敏感信息泄露（个人隐私、API 密钥、令牌、密码、凭证）、运行时数据混入、配置与分发安全
- **审计方法**：正则模式全量扫描（密钥/PII/令牌/私钥）、结构化数据（SQLite）内容审查、配置文件与文档人工核查、二进制签名材料识别
- **结论**：发现 **2 项高危、3 项中危、2 项低危** 问题，均已在本修复版中处置；处置后复扫确认 **无真实凭证残留**。

---

## 一、问题清单（按风险等级排序）

### 🔴 H-1 真实 Android 签名材料与明文密码（高危 / 严重）

- **文件与位置**
  - `NuanYuApp - Google Play package.zip` → `signing-key-info.txt` 第 3、5 行
  - 同包 → `signing.keystore`
- **泄露内容**
  - Key store 密码 / Key 密码：`n1iy****（已脱敏）`（明文）
  - Key alias：`my-key-alias`
  - 签名者身份：`暖屿 Admin` / `暖屿 WarmHarbor` / `US`
  - 配套 `signing.keystore` 私钥文件本身
- **风险**：签名私钥 + 明文密码泄露 = 任何人都可用同一签名密钥对恶意 APK 签名并冒充官方应用，突破 Google Play 的更新信任链；可导致应用被劫持、用户数据被窃取。属于**不可挽回的凭证泄露**（签名密钥一旦泄露无法"改密码"解决，只能废弃该密钥并更换包名重新上架）。
- **修复**：
  1. **本版本不分发任何签名材料**——`signing.keystore`、`signing-key-info.txt`、`assetlinks.json`、`.apk`、`.aab` 全部排除在发布仓库之外。
  2. 将签名密钥移入离线安全存储（加密 U 盘 / 密钥管理服务），仅 CI 签名时临时挂载。
  3. **强烈建议**：既然密码已随包外泄，应在 Google Play Console 中启动密钥升级或更换签名密钥流程（Play App Signing 的密钥轮换），并撤销旧 `assetlinks.json` 指纹的 Digital Asset Links 授权。
  4. `.gitignore` 增加 `*.keystore` `*.jks` `*.p12` `*.key` 规则。

### 🔴 H-2 OneBot 通道令牌与 Webhook 口令明文泄露（高危）

- **文件与位置**
  - `config/config.json` 第 18 行 `channels.qq.accessToken` = `cff9f5ec…（32 位令牌，已脱敏）`
  - `config/config.json` 第 19 行 `channels.qq.webhookSecret` = `339e4dd4…（32 位口令，已脱敏）`
  - `config/luckylillia-onebot11.example.json` 第 11、23 行重复出现上述两个值
- **风险**：两个32 位令牌是 QQ 机器人 OneBot v11 的 HTTP API 访问令牌与入站 Webhook 校验口令。泄露后攻击者可冒充机器人收发消息、读取群聊/私聊内容，或伪造上报注入指令。更严重的是**令牌被写进了标注为 `.example.json` 的模板文件**——一旦用户按模板部署并公开仓库，等于二次扩散。
- **修复**：
  1. 发布版**不含 `config/config.json`**（凭证载体不入库），仅保留 `config.example.json`。
  2. `config/luckylillia-onebot11.example.json` 中两处真实令牌替换为中文占位提示。
  3. `.gitignore` 排除 `config/config.json` 与 `config/*onebot*.json`（保留 `*.example.json`）。
  4. 建议用户在自己的部署中重新生成随机令牌，并视原令牌已泄露作作废处理。

### 🟠 M-1 运行时用户数据随包分发（中危）

- **文件与位置**：`data/` 目录下
  - `data/warmharbor.db`（176 KB，含 chats/messages/memories/qq_messages/events 等 12 张表，共百余条记录）
  - `data/ccms/store/characters/**/memory/memory-card.json`（8 个角色的记忆卡，含 `wb.chat.*` 语义键、commit 指纹、情绪标注）
  - `data/logs/warmharbor.log`（6 KB，含进程 PID、启动时间、操作记录、出站失败详情）
  - `data/appearance.json`、`data/runtime.json`
  - `data/postcards/*.png`
- **泄露内容**：演示/模拟对话记录（含"灯塔看日出"等私聊内容）、模拟 QQ 会话（`qq-private-20002`、`qq-group-3001`）、CCMS 记忆条目及哈希、运行日志与本机进程信息。
- **风险**：虽为 Mock 演示数据、未发现真实身份证/手机号/真实 QQ 号，但属于**运行时产生的使用痕迹**，公开分发会暴露使用习惯、内部标识与系统运行状态，且违背最小披露原则。
- **修复**：发布版清空 `data/` 全部内容，仅保留 `data/.gitkeep`；`.gitignore` 排除整个 `data/` 目录。程序已验证可自动初始化空数据目录并正常运行。

### 🟠 M-2 文档中的本机路径与内网 IP（中危）

- **文件与位置**
  - `README.md` 第 180 行：本机绝对路径 `D:\...`（作者私有安装目录）、`bin\...exe`
  - `README.md` 第 183 行：本机 LuckyLillia 安装目录下的 `plugins.json` 绝对路径
  - `README.md` 第 190 行：内网 IP `172.22.xxx.xxx（已脱敏）`
- **风险**：暴露作者本机目录结构与内网地址，可用于社会工程或内网测绘；"本机部署（已配好）"的表述会误导使用者以为这是可照搬的配置。
- **修复**：路径改为 `<你的安装目录>` 占位说明，内网 IP 改为 `192.168.x.x` 示例格式。

### 🟠 M-3 打包产物含分享缓存包（中危）

- **文件与位置**：`.trae-html-share-packages/apps/mobile/index.html.zip`（74 KB）
- **风险**：Trae 编辑器的网页分享缓存，包含一套前端静态资源副本，属构建/工具临时产物，不应进入源码仓库。
- **修复**：发布版排除该目录，`.gitignore` 加入 `.trae-html-share-packages/`。

### 🟡 L-1 测试文件中的伪令牌 URL（低危）

- **文件与位置**：`tests/test_ops.py` 第 605 行 `https://demo.trycloudflare.com/?token=tok-123#/`
- **评估**：`tok-123` 为测试伪造值，`trycloudflare.com` 为演示域名，非真实凭证。
- **处置**：保留（测试断言依赖该字符串），在审计中标注为已核实无害。

### 🟡 L-2 扫描器误报项（低危 / 已排除）

- `content-hygiene.mjs` 第 128 行 `-----BEGIN ... PRIVATE KEY-----`：实为**检测正则**（凭证过滤规则），非真实私钥。
- `memory-card.json` 中 `18807300753`：实为 64 位 SHA 指纹 `...ab18807300753aa...` 的子串，非手机号。
- `README.md` 中 `sk-...` / `sk-ant-...`：配置模板占位提示，非真实密钥。
- CSS 颜色值（如 `#33261f`）被误判为 QQ 号，非 PII。
- **处置**：逐项人工核实并排除，未作无谓改动。

---

## 二、修复汇总

| 编号 | 处置动作 | 状态 |
|---|---|---|
| H-1 | 签名材料（keystore / 密码 / apk / aab / assetlinks）全部不入库；建议轮换签名密钥 | ✅ 已排除 |
| H-2 | config.json 不入库；example 中真实令牌替换为占位；强化 .gitignore | ✅ 已修复 |
| M-1 | data/ 清空，仅保留 .gitkeep；排除整个目录 | ✅ 已修复 |
| M-2 | README 本机路径与内网 IP 通用化 | ✅ 已修复 |
| M-3 | 排除 .trae-html-share-packages 缓存目录 | ✅ 已修复 |
| L-1 | 核验为伪值，保留 | ✅ 已核实 |
| L-2 | 核验为误报，排除 | ✅ 已核实 |

## 三、修复后复扫结果

- 已知真实密钥串（`cff9f5ec…`、`339e4dd4…`、`n1iy****（已脱敏）`、`172.22.xxx.xxx（已脱敏）` 等）：**0 命中**
- 测试套件：**201 passed**
- 后端健康端点：`{"ok": true, "service": "warmharbor", "version": "1.1.0"}`
- 移动端页面：`HTTP 200`（title 暖屿）；管理台：`HTTP 200`
- 无 `config.json` 时自动使用内置 Mock 模型，**开箱即用**

## 四、给使用者的安全建议

1. 切勿将填写了真实密钥的 `config/config.json` 提交到任何版本库。
2. QQ / B 站通道令牌请自行生成随机值，并定期轮换。
3. 若需要公网访问，务必设置 `GATEWAY_TOKEN`，避免接口裸奔。
4. 签名密钥离线保存；若曾随包分发，按 H-1 建议轮换。
