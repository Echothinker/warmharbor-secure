# 暖屿 WarmHarbor（安全审计修复版 v1.1.0-security）

一个能陪你聊天、看视频、记录生活的温暖小岛。多模型圆桌群聊 + 真实视频搜索 + 个人空间 + 运维管理台，纯 Python 标准库，零依赖一键启动。

> 🔒 **本版本已完成敏感信息审计与修复**：不含任何真实密钥、令牌、密码或运行时隐私数据，开箱即用（内置 Mock 模型）。
> 详见 [发布说明](RELEASE_NOTES.md) 与 [安全审计报告](AUDIT.md)。

## 快速开始

```bash
python start.py
```

浏览器打开 <http://localhost:8787> 即可使用，管理台在 <http://localhost:8787/admin/>。

- 默认端口 8787，可用 `python start.py --port 9000` 更改。
- `python start.py --public` 会在启动时尝试开启 Cloudflare 公网隧道；也可在管理台「设置 → 公网访问」里启动。
- 启动时终端会打印局域网访问地址，手机与电脑连同一 WiFi 即可用手机浏览器打开。
- 管理台与手机端共用同一份数据，提供总览、任务、日志、配置、设置五个页面。

## 手机访问

1. 电脑运行 `python start.py`，记下终端打印的局域网地址（形如 `http://192.168.1.10:8787`）。
2. 手机连同一 WiFi，浏览器打开该地址。
3. （可选）浏览器「添加到主屏幕」即可像 App 一样使用。

> 若提示需要访问令牌，说明网关设置了 `GATEWAY_TOKEN`，在「我 → 设置 → 设置令牌」中填入即可。令牌只保存在当前标签页的会话存储，刷新无需重输，关闭标签页即清除，不会写入长期存储。

## 远程访问

局域网访问无需额外配置。要在手机流量或其他网络下访问，可用内置的公网访问向导：

1. 电脑打开管理台「设置 → 公网访问」。
2. 首次使用先点「下载 cloudflared」（官方 GitHub Release，约 40MB，保存到 `tools/`），或自行安装并确保在 PATH 中。
3. 点「启动公网访问」，Cloudflare 会分配一个 `https://xxx.trycloudflare.com` 临时地址，复制到手机即可。
4. 启动时会自动生成访问令牌并写入 `data/gateway_token.txt`，仅在首次响应中显示一次；之后可点「复制手机访问链接」拿到带 `?token=` 的链接，手机打开即自动登录（令牌会从地址栏移除，只留在当前标签页）。

说明：公网地址由 Cloudflare 临时分配，重启隧道后会变化；隧道流量经 Cloudflare 转发，对话内容不在本机之外存储，但需自行评估第三方链路的隐私边界。管理台与手机端设置页都会显示当前公网地址；未安装 cloudflared 时「启动公网访问」按钮会禁用，避免误点。

## 功能

- **界面**：不走微信式通栏与会话行，采用「海屿手账」风格——底部浮空木栈道导航（圆桌 / 岛民 / 潮汐 / 小屋），首页是圆桌厅卡片，岛民为名册网格（顶部「＋ 添加岛民」可直接新增成员，每张卡片右上角 ✕ 可删除成员，删除前二次确认，至少保留一位岛民），潮汐为动态流（问候横幅 + 岛民/动态/日记统计 + 每日金句 + 四个快捷入口，动态可按「全部 / 圆桌小结 / 日记」筛选并刷新），小屋为功能抽屉。
- **聊天**：建群默认选 3 位成员 + @全员，多模型圆桌讨论（各自发言 → 自动汇总）；进入会话顶部显示圆桌成员胶囊；支持插话、取消生成；也可在岛民名册发起一对一私聊。输入栏可发送图片、文件（≤8MB）与常用表情，支持粘贴或拖拽文件直接上传，输入框随内容自适应高度；消息按「今天 / 昨天 / 日期」分组并显示时间，图片点开可放大预览（Esc 或点背景关闭），视频以站内文件卡片呈现。
- **消息管理**：点任意消息可复制文字、转发到其他会话或删除单条消息（删除前有二次确认，避免误删）；会话菜单支持「搜索消息」（关键词定位并高亮）与「导出记录」（Markdown，含附件链接与 SHA-256 校验和）。删除与转发通过 SSE 实时同步到其他页面。
- **会话管理**：会话页右上角「⋯」可重命名、删除会话或校验消息完整性（删除会一并清理该会话的消息、任务与事件）；SSE 断线后按 1s→15s 退避重连，并用事件游标补齐断线期间的消息，断线时顶部显示重连提示。
- **外观**：设置页可选择跟随系统 / 浅色 / 深色，5 套配色（落日、海盐、青屿、暮紫、晚樱），调整圆角、字号、密度与「减少动画」；配置保存在服务端，多设备一致。
- **管理台** `/admin/`：参照 SnowLuma WebUI 的桌面运维布局，左侧五页导航：
  - **总览**：运行时长、模型接入、会话/消息/记忆计数、活跃任务、数据库体积、主机与局域网入口；每 4 秒自动刷新。
  - **任务**：最近 / 活跃 / 全部任务，查看成员与结果数，可直接取消排队或生成中的任务。
  - **日志**：环形缓冲（最多 800 条）+ 滚动文件日志，支持级别过滤、关键字搜索、自动刷新与清空。
  - **配置**：展示模型成员（工作身份 / 职责 / 私聊人格）、供应商预设、目录与认证状态；可在「新增成员」中填写名称、供应商、Key、工作身份与职责，并为私聊人格与圆桌工作身份分别上传头像（PNG / JPG / WEBP，≤2MB，保存在 `data/avatars/`），保存后写入 `config/config.json` 并立即生效；**任何页面都不返回密钥**。
  - **设置**：调整日志级别、限流（每分钟/突发）与默认外观，保存后立即生效并持久化。
- **两套身份**：一对一私聊使用可注入的姓名与人格；圆桌项目协作使用真实模型名 + 职责（`work_name` / `role`），人格注入不会改变工作身份。两套身份各有独立头像：私聊用人格头像（`avatar`），圆桌用工作身份头像（`work_avatar`），默认读取内置头像，可在 config.json 覆盖。聊天顶栏、成员选择、消息署名、岛民名册与管理台都按当前场景显示对应身份与头像。
- **上划工作台**：在主界面向上滑动（或点右下角「⌃」木钮）唤出底部抽屉，含三个面板：
  - **私聊人格**：查看/修改每位成员的私聊姓名与人格提示词，点「保存私聊人格」立即生效并持久化到 `personas.json`；只影响一对一聊天。
  - **记忆**：按个人 / 日记 / 心情三类查看、搜索、新增、标为重要或删除记忆；重复内容会自动合并（保留更高重要度），避免召回时重复与自相矛盾；私聊时会按最近一条用户消息召回相关记忆，作为上下文注入系统提示。
  - **浏览记录**：本机保存的 B站 / 抖音等视频浏览历史，点条目可继续在站内观看，一键清空。
- **视频**：调用 B站公开搜索；「推荐 / 热门 / 留空」时展示 B站综合热门流；竖滑卡片，标注来源；点卡片在站内播放层浏览（B站内嵌官方播放器，其他来源展示封面与信息预览并提示），不跳出应用；右上角「官方页」可跳官方。
- **发现**：朋友圈聚合圆桌小结与你的日记。
- **我**：日记、心情、记忆碎片、设置（接入真实模型引导）、管理台入口。
- **语音**：优先使用浏览器语音识别（Web Speech API，中文）把语音转成文字填入输入框；浏览器不支持时退回录音占位，音频不上传网关。

## 接入真实模型

未配置时使用 4 位内置 Mock 演示成员（回复会标注「演示」）。接入真实模型：

1. 复制 `config/config.example.json` 为 `config/config.json`。
2. 为成员设置 `provider` 并填入 `api_key`（可再覆盖 `model` / `base_url`）。
3. 按需要填写圆桌协作身份：`work_name`（真实模型名，例如 `gpt-4o-mini`）与 `role`（职责，例如「逻辑分析」）；不填时真实模型自动用 `model` 作为工作名，Mock 成员使用「演示模型 A/B/C/D」。
4. （可选）用 `avatar` / `work_avatar` 指定私聊与圆桌头像，支持站内路径（如 `/assets/avatars/persona-1.jpg`）或图片 URL；不填自动分配内置头像。
5. 重启网关。

也可以在管理台「配置 → 新增成员」直接填写名称、供应商、API Key、工作身份与职责，并为两套身份分别上传头像，保存后写入 `config/config.json` 并立即生效，无需手动改文件；手机端「岛民 → ＋ 添加岛民」提供同样的表单与头像上传。

`provider` 会自动补齐协议、默认端点和默认模型：

| provider | 接口 | 协议 | 默认端点 |
|---|---|---|---|
| `gpt` | OpenAI GPT | OpenAI 兼容 | `https://api.openai.com/v1` |
| `claude` | Anthropic Claude | Messages API | `https://api.anthropic.com` |
| `gemini` | Google Gemini | generateContent | `https://generativelanguage.googleapis.com` |
| `grok` | xAI Grok | OpenAI 兼容 | `https://api.x.ai/v1` |
| `meta` | Meta Llama | OpenAI 兼容 | `https://api.llama.com/v1`（模型 ID 以控制台为准） |
| `muse` | Muse | OpenAI 兼容 | 内置本地测试端点 `/api/_test/muse/v1`（回显，非真实模型） |
| `compatible` | 其他兼容服务 | OpenAI 兼容 | 自行填写（DeepSeek / 通义 / Moonshot / Ollama 等） |

设置页会实时列出以上接口；密钥只保存在服务端 `config.json`，**不会下发到前端页面，也不会被打进 ZIP 包**。

**Muse 测试端点**：`provider: "muse"` + `api_key: "test"` 即可跑通，网关会用内置的 OpenAI 兼容端点
`/api/_test/muse/v1/chat/completions` 回显你的消息（回复自带「本地测试端点」标识，不是真实 Muse 模型）。
它仅用于验证「配置 → 适配器 → 响应解析」链路；接入真实服务时，覆盖 `base_url` 即可。

> 「🎭 私聊人格」里的姓名与人格只作用于一对一聊天，保存后立即生效并持久化到数据目录，不会写进配置文件，也不会改变圆桌里的 `work_name` / `role`。
>
> 圆桌里的系统提示按「你是 {work_name}，负责 {role}」构造，不叠加私聊人格；一对一私聊才使用人格与记忆。
>
> 管理台「配置」页会同时列出工作身份、职责与私聊人格，便于核对。

### 小岛文生图（扮演线，独立配置）

明信片照片等大模型绘图走**独立的 `image` 配置块**，与上面工作项目的聊天模型列表完全分开：
不配它就一直用占位渐变图，**绝不会借用任何聊天模型的 `base_url` / `api_key`**。提示词只使用扮演身份
（`name` / `persona`），不混入 `work_name` / `role` / `work_avatar`。

`config/config.json` 增加：

```json
"image": {
  "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
  "apiKey": "你的绘图服务密钥",
  "model": "doubao-seedream-4-0-250828",
  "size": "1024x1024"
}
```

- 接口为 OpenAI 兼容 `POST {baseUrl}/images/generations`（`baseUrl` 以 `/v1` 或 `/v3` 结尾时不再重复拼接）。
- 密钥建议用环境变量注入，优先级高于配置文件：`WARMHARBOR_IMAGE_API_KEY`、`WARMHARBOR_IMAGE_BASE_URL`、`WARMHARBOR_IMAGE_MODEL`。
- 生成失败自动降级为占位图，不影响寄明信片流程；同一序列号图片只生成一次。
- 前端可通过 `GET /api/islands/config` 的 `image.configured` 判断当前是真实绘图还是占位（该接口不下发密钥）。

## 记忆引擎：CCMS 认知记忆

暖屿的记忆层默认跑在 **CCMS（Cognitive Memory System，`geminichan/ccms-memory@1.3.0`）** 上——一套零依赖的
Node 模块，内置 34 个冻结核心模块。它负责「岛民记得你」这件事：

- **作用域隔离**：每个岛民一个 `roleId`（`islander:demo-xinglan` → `demo-xinglan` + `private`），
  互相看不见对方的记忆。
- **三层记忆**：核心层（长期事实）/ 7 天短期（含 3 天宽限）/ 3 小时临时；召回时按层融合。
- **诚实来源**：写入都带 `owner_chat` / `model_inferred` / `web_crawl` 来源标注，不伪造出处。
- **修订与撤回**：`标为重要` 走本地元数据投影；修改内容会生成新修订并保留旧版本；删除是「撤回 + 审计链」。
- **合规门**：入库前过一遍内容合规检查（涉政 / 隐私 / 密钥 / 广告），被拦的内容不会进认知层。
- **真删屏障**：不可逆删除需要主人双签，并写入防复活屏障（暖屿 UI 未开放此能力，接口保留）。

### 它是怎么跑起来的

CCMS 是 Node ESM 模块，暖屿网关是纯 Python 标准库，所以中间放了一个 **长驻子进程桥接**：

```
Python gateway/ccms.py  ⇄(stdin/stdout NDJSON)⇄  services/gateway/ccms/bridge.mjs  ⇄  CCMS 引擎
```

`CcmsMemory` 对外暴露与内置 `MemoryService` **完全一致** 的方法
（`write / search / recall / recent / update / forget`，外加 `status`），
所以聊天沉淀、行迹生成、明信片、记忆簿 UI 全部无需改动。

### 配置

`config/config.json`：

```json
"memory": {
  "engine": "ccms",
  "dataDir": "ccms",
  "timeoutSec": 25
}
```

- `engine`：`ccms` | `builtin`，改回 `builtin` 即用原来的纯 Python 记忆库。
- `dataDir`：CCMS 的存储位置，相对 `data/`，即 `data/ccms/store/characters/<roleId>/memory/`。
- 需要本机有 `node`（`WARMHARBOR_NODE` 可指定绝对路径）。
- **不可用即降级**：没装 Node、桥接崩溃、调用超时，都会自动退回内置记忆库并写告警日志，功能不受影响。
- **首次启动自动迁移**：把 SQLite `memories` 表里的历史记忆搬进 CCMS（写 `.migrated-from-sqlite` 标记，只做一次）。

### 状态接口

`GET /api/memory/status?scopeId=islander:<id>` 返回引擎版本、核心模块数、三层计数、容量水位、合规拦截统计、
真删屏障纪元；`GET /api/islanders/{id}/memories` 会带 `engine` 字段，手机端岛民详情页据此显示
「CCMS 认知记忆 · N 条在册」徽标。

## 外部通道：QQ 与 B 站

手机端「小屋 → QQ 接入 / B 站同步」对应 `#/channels`，两块都在未配置时给出手把手指引，
不会报错、不影响站内功能。

### QQ（OneBot v11 / LuckyLillia）

暖屿自己**不实现 QQ 协议**，只做 OneBot v11 适配：入站是 HTTP 上报，出站调 OneBot 的 HTTP API。
任何 OneBot v11 实现都能接，**本机已装的是 LuckyLillia**（原 LLOneBot；NapCatQQ 已于 2026 年终止，
其仓库只剩 `Ending / 到这里告一段落`，不要再按旧教程装 NapCat）。

本机部署示例（路径按你的实际安装目录调整，以下为占位说明）：

- 程序目录：`<你的 LuckyLillia 安装目录>`，双击 `LuckyLillia.cmd` 启动（或在命令行运行其 `bin/` 下的启动程序）
- WebUI：`http://127.0.0.1:3080/`（登录、扫码、插件设置都在这里）
- OneBot 配置：`<安装目录>\bin\llbot\data\instances\default\plugins.json` 里的 `@luckylillia-dev/plugin-onebot11`
  - `http`（暖屿 → 机器人）：`127.0.0.1:3000`，`token` = `channels.qq.accessToken`
  - `http-post`（机器人 → 暖屿）：`http://127.0.0.1:8787/api/qq/onebot`，`token` = `channels.qq.webhookSecret`
- 参考片段：`config/luckylillia-onebot11.example.json`

还差一步**登录**：NT 协议插件需要 auth token（WebUI 会提示去 `https://auth.luckylillia.com` 获取），
录入后扫码登录 QQ。**只有登录成功后 3000 端口才会监听**，暖屿的 `delivered` 才会变 true。

换一台机器或 Docker 时，把 `http-post.url` 的 `127.0.0.1` 换成那台机器的局域网 IP（形如 `192.168.x.x`），
并把 `config.json` 的 `onebotUrl` 指向那台机器的 3000。

`config/config.json`：

```json
"channels": {
  "qq": {
    "enabled": true,
    "onebotUrl": "http://127.0.0.1:3000",
    "accessToken": "OneBot HTTP 服务的 token（与 http 连接的 token 一致）",
    "webhookSecret": "自定义一串口令，与 httpClients.token 一致",
    "selfId": "机器人QQ号（可留空，事件里自带 self_id）",
    "replyInGroup": true,
    "groupNeedAt": true
  }
}
```

3. 重启网关。之后群里 @ 机器人、或私聊机器人，岛民就会回话。

> 回复不会被记忆写入拖慢：QQ 的记忆沉淀走后台线程，即使记忆引擎冷启动或降级，
> webhook 也会在数秒内返回（实测 2.5s，其中大部分是首次 Node 桥接预热，之后更快）。

**记忆按会话隔离**：`group:<群号>` 与 `private:<QQ号>` 是两套独立作用域
（在 CCMS 里分别落到 `qq-group-*` / `qq-private-*` 两个角色目录），群聊内容不会漏进别人的私聊。
只有机器人真正参与（被 @ 或私聊）的对话才会沉淀记忆，避免把群里的每句闲聊都塞进记忆层。
CQ 码（`[CQ:at,qq=...]`、`[CQ:image,...]`）会被剥掉，只留人话。

接口：`POST /api/qq/onebot`（入站，免网关 token、校验 `Authorization: Bearer` 或 `X-QQ-Secret`）、`GET /api/qq/status`、
`GET /api/qq/messages`、`POST /api/qq/send`（手动发）、`POST /api/qq/simulate`（不登录 QQ 也能试全链路）。

### B 站（账号级同步）

只读拉取**你自己的**观看历史与收藏，写进已有的 `video_history` 时间线（按 URL 去重，保留首次时间）。

```json
"channels": {
  "bilibili": {
    "enabled": true,
    "cookie": "",            // 建议留空，改用手机端「保存并验证」写入
    "syncIntervalSec": 1800,
    "historyLimit": 20,
    "syncFavorites": true
  }
}
```

- Cookie 存在 `data/bilibili.json`（权限 600），**不进 config.json、不下发前端**。
  手机端粘贴浏览器里 `www.bilibili.com` 的 Cookie（至少含 `SESSDATA`）即可，保存时会调 `/x/web-interface/nav` 验证并回显昵称。
- 接口：`GET /api/bilibili/status`、`POST /api/bilibili/cookie`、`POST /api/bilibili/sync`。
- 启用且已配置 cookie 时，后台按 `syncIntervalSec` 自动同步；cookie 失效会返回 `-101` 提示，不影响其它功能。
- 当前只做「历史 + 收藏」，没有接关注动态（`polymer/web-dynamic` 接口变动频繁，收益低）。

## 诚实边界

- 未配置真实模型时，所有模型回复均为 Mock，UI 明确标注「演示模式」「演示回复」。
- 视频内容来自官方公开接口，卡片标注来源；站内播放层对 B站使用官方内嵌播放器，其他来源仅展示封面与信息预览并提示，不抓取登录态内容；接口不可用时降级为搜索直达并提示。
- 私聊人格覆盖保存在本机数据目录，不会上传第三方；圆桌工作身份来自配置，不被人格覆盖。
- 访问令牌只存当前标签页的 `sessionStorage`，不写 `localStorage`，关闭标签页即清除；管理台令牌保存在当前页面内存。
- 公网访问基于 Cloudflare 快速隧道，地址为临时子域且流量经第三方转发；停止隧道或重启后会变化。开启后必须使用访问令牌。
- 聊天附件保存在本机 `data/uploads/`，单文件上限 8MB；不支持在站内直接播放视频，仅提供文件卡片。
- 消息 SHA-256 校验和能发现误改、手改数据库等不一致，但没有服务端私钥签名，无法抵御有数据库写权限者的重新计算，属于「一致性核对」而非防篡改证明。
- 对话与记录仅保存在本机网关的 SQLite 数据库，不上传第三方。
- 语音识别依赖浏览器 Web Speech API，是否可用、音频如何处理由浏览器与系统决定；不支持时仅录制占位，音频不会上传到暖屿网关。

## 数据与配置

- 数据目录默认 `<项目>/data`，可用环境变量 `DATA_DIR` 覆盖（聊天库 `warmharbor.db`）。
- 外观配置 `data/appearance.json`：主题、配色、圆角、字号、密度、减少动画、背景样式。
- 上传头像 `data/avatars/`：新增成员时上传的图片，通过 `/avatars/<文件名>` 访问，不参与打包。
- 聊天附件 `data/uploads/`：聊天发送的图片 / 文件，通过 `/uploads/<文件名>` 访问，不参与打包。
- 运行参数 `data/runtime.json`：日志级别、限流阈值，可在管理台调整并即时生效。
- 日志文件 `data/logs/warmharbor.log`：按 1MB × 3 份滚动；管理台另保留最近 800 条内存日志。
- 公网访问令牌 `data/gateway_token.txt`：首次开启公网访问时自动生成，可由环境变量 `GATEWAY_TOKEN` 覆盖。
- 网关令牌：设置环境变量 `GATEWAY_TOKEN` 后，所有 `/api/*`（除 `/api/health` 与视频搜索外）需带 `Authorization: Bearer <token>`；SSE 可通过 `?token=` 传递；手机页面也支持 `https://<公网地址>/?token=<令牌>` 首次登录，读取后会从地址栏移除。

### 新增 API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/api/appearance` | 读取 / 更新外观偏好 |
| GET | `/api/admin/overview` | 管理台总览（不含密钥） |
| GET | `/api/admin/tasks` | 任务列表（`scope` 取 active / recent / all） |
| POST | `/api/admin/tasks/cancel` | 取消任务（`{taskId}`） |
| GET/POST | `/api/admin/logs`、`/api/admin/logs/clear` | 日志查询与清空 |
| GET/POST | `/api/admin/config` | 配置视图 / 更新运行参数 |
| POST | `/api/admin/models` | 新增成员（写入 config.json，响应不含密钥） |
| POST | `/api/admin/avatar` | 上传头像（data URL → 保存到 `data/avatars/`，返回 `/avatars/...`） |
| POST | `/api/uploads` | 上传聊天附件（图片 / 视频 / 文件，≤8MB，返回 `/uploads/...`） |
| GET | `/api/chats/{id}/verify` | 校验该会话消息的 SHA-256 校验和 |
| POST | `/api/messages/delete` | 删除单条消息（`{id}`） |
| POST | `/api/messages/forward` | 转发消息到其他会话（`{id, chatId}`） |
| GET | `/api/net` | 手机端读取局域网 / 公网地址与隧道状态 |
| GET/POST | `/api/admin/net` | 读取 / 控制公网隧道（`start`、`stop`、`download`、`link`）；`link` 返回带令牌的手机访问链接 |
| POST | `/api/memories/update` | 更新记忆内容、类别或重要度 |
| POST | `/api/memories/delete` | 删除记忆 |
| POST | `/api/chats/{id}/rename`、`/api/chats/{id}/delete` | 会话重命名 / 删除 |

## 测试

```bash
python -B -m unittest discover -s tests -v                  # 后端 200 项（含 CCMS 11、通道 16）
python -B -m unittest discover -s apps/mobile/tests -v      # 前端静态 75 项
```

## 目录结构

```
start.py                     一键启动入口
services/gateway/gateway/    网关（存储 / 编排 / 记忆 / 认证 / 限流 / 视频 / 日志 / 管理台 API）
apps/mobile/                 移动端 PWA（HTML / CSS / JS）
apps/admin/                  运维管理台（总览 / 任务 / 日志 / 配置 / 设置）
config/                      配置示例（config.json 不会被打包）
tests/                       后端单元测试（含管理台 API、外观、记忆、会话管理）
.trae/specs/                 规格与任务清单
_legacy/                     旧代码备份（可删除，不影响运行）
```

## 打包

```bash
python scripts/package.py
```

生成 `dist/warmharbor.zip`，自动排除 `_legacy/`、运行数据、`config/config.json`（密钥）、缓存等。

## 常见问题

- **手机打不开**：确认手机与电脑同一 WiFi，且电脑防火墙放行 8787 端口。
- **视频搜不到 / 降级**：B站公开搜索有频率限制，短时间多次请求会暂时降级，稍后重试即可。
