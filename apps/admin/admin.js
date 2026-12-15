/* 暖屿控制台 —— 纯原生 JS，无外部依赖
 * 页面：总览 / 任务 / 日志 / 配置 / 设置
 * 安全：令牌只存在当前页面内存；配置视图不含任何密钥字段。
 */
(function () {
  "use strict";

  const $ = (s, r) => (r || document).querySelector(s);
  const state = {
    token: null,
    page: "overview",
    theme: localStorage.getItem("wh-admin-theme") || "auto",
    overview: null,
    config: null,
    tasksScope: "recent",
    logLevel: "",
    logQuery: "",
    autoLogs: true,
    lastLogSig: "",
  };

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(t._tm);
    t._tm = setTimeout(() => { t.hidden = true; }, 2200);
  }

  function fmtBytes(n) {
    n = Number(n || 0);
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
    return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
  }

  function fmtUptime(sec) {
    sec = Math.max(0, Number(sec || 0));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d) return `${d} 天 ${h} 小时`;
    if (h) return `${h} 小时 ${m} 分`;
    return `${m} 分 ${Math.floor(sec % 60)} 秒`;
  }

  function fmtTime(ms) {
    if (!ms) return "-";
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "-";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function statusBadge(status) {
    const map = {
      queued: ["排队", "warn"], running: ["生成中", "info"],
      completed: ["完成", "ok"], failed: ["失败", "err"], cancelled: ["已取消", ""],
    };
    const [text, tone] = map[status] || [status || "未知", ""];
    return `<span class="badge ${tone}">${esc(text)}</span>`;
  }

  // 两套身份头像：私聊人格 = 圆形，圆桌工作身份 = 圆角方
  function idAvatar(url, work) {
    return url ? `<img class="id-av${work ? " work" : ""}" src="${esc(url)}" alt="">` : "";
  }

  // ---------- API ----------
  async function api(method, path, body) {
    const opt = { method, headers: {} };
    if (state.token) opt.headers.Authorization = "Bearer " + state.token;
    if (body != null) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    let r;
    try {
      r = await fetch(path, opt);
    } catch (e) {
      setStatus(false);
      throw e;
    }
    if (r.status === 401) {
      setStatus(false);
      const ok = await askToken();
      if (ok) return api(method, path, body);
      throw new Error("unauthorized");
    }
    setStatus(true);
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { /* 非 JSON */ }
    if (!r.ok) {
      const msg = (data && (data.error || data.message)) || ("HTTP " + r.status);
      throw new Error(msg);
    }
    return data;
  }

  function setStatus(ok) {
    const pill = $("#statusPill");
    if (!pill) return;
    pill.classList.toggle("ok", !!ok);
    pill.classList.toggle("bad", !ok);
    pill.querySelector("span").textContent = ok ? "已连接" : "连接中断";
  }

  let tokenResolve = null;
  function askToken() {
    if (tokenResolve) return new Promise((res) => { tokenResolve.push(res); });
    return new Promise((resolve) => {
      tokenResolve = [resolve];
      const modal = $("#tokenModal");
      modal.hidden = false;
      $("#tokenInput").value = "";
      $("#tokenInput").focus();
      const finish = (ok) => {
        modal.hidden = true;
        const list = tokenResolve || [];
        tokenResolve = null;
        list.forEach((fn) => fn(ok));
      };
      $("#tokenCancel").onclick = () => finish(false);
      $("#tokenOk").onclick = () => {
        const v = $("#tokenInput").value.trim();
        if (!v) { toast("令牌不能为空"); return; }
        state.token = v;
        finish(true);
      };
      $("#tokenInput").onkeydown = (e) => { if (e.key === "Enter") $("#tokenOk").click(); };
    });
  }

  // ---------- 主题 ----------
  function applyTheme() {
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const theme = state.theme === "auto" ? (prefersDark ? "dark" : "light") : state.theme;
    document.documentElement.dataset.theme = theme;
    const btn = $("#themeBtn");
    if (btn) btn.textContent = theme === "dark" ? "☀" : "◐";
  }

  // ---------- 路由 ----------
  const PAGES = {
    overview: { title: "总览", sub: "暖屿网关运行状态与模型接入", render: renderOverview },
    tasks: { title: "任务", sub: "圆桌 / 私聊生成任务的实时状态", render: renderTasks },
    logs: { title: "日志", sub: "运行日志（环形缓冲，最多 800 条）", render: renderLogs },
    config: { title: "配置", sub: "模型接入、供应商预设与目录", render: renderConfig },
    settings: { title: "设置", sub: "运行参数与默认外观", render: renderSettings },
  };

  function setPage(page) {
    if (!PAGES[page]) page = "overview";
    state.page = page;
    document.querySelectorAll("#nav button").forEach((b) =>
      b.classList.toggle("on", b.dataset.page === page));
    $("#pageTitle").textContent = PAGES[page].title;
    $("#pageSub").textContent = PAGES[page].sub;
    $("#content").innerHTML = `<div class="skeleton">加载中…</div>`;
    PAGES[page].render().catch(showError);
  }

  function showError(e) {
    const box = $("#content");
    if (box) box.innerHTML = `<div class="err-box">加载失败：${esc(e.message || e)}</div>`;
  }

  // ---------- 总览 ----------
  async function renderOverview() {
    const d = await api("GET", "/api/admin/overview");
    state.overview = d;
    $("#sideVersion").textContent = "v" + d.version;
    const m = d.models || {};
    const s = d.stats || {};
    const log = d.log || {};
    $("#content").innerHTML = `
      <div class="grid stats">
        <div class="card stat tone-ok">
          <div class="label">运行状态</div>
          <div class="value">正常</div>
          <div class="foot">已运行 ${fmtUptime(d.uptimeSeconds)}</div>
        </div>
        <div class="card stat">
          <div class="label">模型接入</div>
          <div class="value">${m.real || 0}<small>/ ${m.total || 0} 真实</small></div>
          <div class="foot">${m.mock || 0} 位演示成员</div>
        </div>
        <div class="card stat">
          <div class="label">会话 / 消息</div>
          <div class="value">${s.chats || 0}<small>/ ${s.messages || 0}</small></div>
          <div class="foot">${s.events || 0} 条事件</div>
        </div>
        <div class="card stat">
          <div class="label">记忆碎片</div>
          <div class="value">${s.memories || 0}</div>
          <div class="foot">浏览记录 ${s.videoHistory || 0} 条</div>
        </div>
        <div class="card stat ${s.activeTasks ? "tone-warn" : ""}">
          <div class="label">活跃任务</div>
          <div class="value">${s.activeTasks || 0}</div>
          <div class="foot">累计任务 ${s.tasks || 0} 个</div>
        </div>
        <div class="card stat">
          <div class="label">数据库</div>
          <div class="value" style="font-size:20px">${fmtBytes(d.dbSize)}</div>
          <div class="foot">日志 ${log.count || 0} 条 · ${esc(log.level || "INFO")}</div>
        </div>
      </div>

      <div class="grid two" style="margin-top:14px">
        <div class="card">
          <h2>主机与入口</h2>
          <p class="sub">本机网关信息，手机与电脑在同一 WiFi 即可访问。</p>
          <dl class="kv">
            <dt>版本</dt><dd>v${esc(d.version)}</dd>
            <dt>进程</dt><dd class="mono">PID ${d.pid} · Python ${esc(d.python)}</dd>
            <dt>系统</dt><dd>${esc(d.platform)}</dd>
            <dt>监听</dt><dd class="mono">${esc(d.host)}:${d.port}</dd>
            <dt>局域网</dt><dd class="mono">${esc(d.lanAccess)}</dd>
            <dt>认证</dt><dd>${d.authRequired ? '<span class="badge ok">已开启令牌</span>' : '<span class="badge warn">未设置令牌</span>'}</dd>
            <dt>数据目录</dt><dd class="mono">${esc(d.dataDir)}</dd>
            <dt>数据库</dt><dd class="mono">${esc(d.dbPath)}</dd>
            <dt>日志文件</dt><dd class="mono">${esc(log.file || "（未挂载）")}</dd>
          </dl>
        </div>
        <div class="card">
          <h2>模型接入</h2>
          <p class="sub">圆桌按真实模型身份与职责协作；人格只用于一对一私聊。密钥不会下发到任何页面。</p>
          <table>
            <thead><tr><th>工作身份</th><th>职责</th><th>供应商</th><th>模型</th><th>私聊人格</th><th>状态</th></tr></thead>
            <tbody>
              ${(d.modelList || []).map((mo) => `
                <tr>
                  <td><span class="id-cell">${idAvatar(mo.workAvatar, true)}<span>${esc(mo.workName || mo.model || mo.name)} <span class="muted mono">${esc(mo.id)}</span></span></span></td>
                  <td><span class="badge">${esc(mo.role || "协作")}</span></td>
                  <td>${esc(mo.provider || mo.adapter)}</td>
                  <td class="mono">${esc(mo.model || "-")}</td>
                  <td><span class="id-cell">${idAvatar(mo.avatar)}<span>${esc(mo.name)}</span></span></td>
                  <td>${mo.isConfigured ? '<span class="badge ok">真实</span>' : '<span class="badge warn">演示</span>'}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>

      <div class="grid two" style="margin-top:14px">
        <div class="card">
          <h2>运行参数</h2>
          <p class="sub">可在「设置」中调整，保存后立即生效。</p>
          <dl class="kv">
            <dt>日志级别</dt><dd>${esc(d.runtime.logLevel)}</dd>
            <dt>限流</dt><dd>${d.runtime.rateLimitPerMinute} 次/分 · 突发 ${d.runtime.rateLimitBurst}</dd>
            <dt>日志缓冲</dt><dd>${log.count || 0} / ${log.capacity || 0}</dd>
            <dt>主题</dt><dd>默认 ${esc(d.appearance.theme)} · 配色 ${esc(d.appearance.accent)}</dd>
          </dl>
        </div>
        <div class="card">
          <h2>快捷入口</h2>
          <p class="sub">常用操作直达。</p>
          <div class="toolbar">
            <button class="primary-btn" id="goLogs">查看日志</button>
            <button class="ghost-btn" id="goTasks">查看任务</button>
            <a class="ghost-btn" href="/" target="_blank" rel="noopener" style="text-decoration:none">打开手机端 ↗</a>
          </div>
          <p class="muted" style="font-size:12.5px;line-height:1.7">
            管理台与手机端共用同一份数据。所有对话、记忆与浏览记录只保存在本机 SQLite，不上传第三方。
          </p>
        </div>
      </div>`;
    $("#goLogs").onclick = () => setPage("logs");
    $("#goTasks").onclick = () => setPage("tasks");
  }

  // ---------- 任务 ----------
  async function renderTasks() {
    const d = await api("GET", `/api/admin/tasks?scope=${encodeURIComponent(state.tasksScope)}&limit=60`);
    const tasks = d.tasks || [];
    $("#content").innerHTML = `
      <div class="toolbar">
        <div class="seg" id="taskScope">
          <button data-v="recent" class="${state.tasksScope === "recent" ? "on" : ""}">最近</button>
          <button data-v="active" class="${state.tasksScope === "active" ? "on" : ""}">活跃</button>
          <button data-v="all" class="${state.tasksScope === "all" ? "on" : ""}">全部</button>
        </div>
        <div class="spacer"></div>
        <span class="muted" id="taskHint">共 ${tasks.length} 个任务 · 每 4 秒刷新</span>
        <button class="ghost-btn" id="taskRefresh">刷新</button>
      </div>
      <div class="card" style="padding:6px 12px">
        ${tasks.length ? `<table>
          <thead><tr><th>创建</th><th>会话</th><th>类型</th><th>状态</th><th>成员</th><th>结果</th><th>操作</th></tr></thead>
          <tbody>
            ${tasks.map((t) => `<tr>
              <td class="mono">${fmtTime(t.createdAt)}</td>
              <td>${esc(t.chatTitle || "-")}</td>
              <td>${t.type === "roundtable" ? '<span class="badge info">圆桌</span>' : '<span class="badge">私聊</span>'}</td>
              <td>${statusBadge(t.status)}</td>
              <td>${esc((t.memberNames || []).join("、") || "-")}</td>
              <td>${t.resultCount || 0}</td>
              <td>${(t.status === "queued" || t.status === "running")
                ? `<button class="ghost-btn" data-cancel="${esc(t.id)}" style="padding:4px 10px;font-size:12px">取消</button>`
                : '<span class="muted">-</span>'}</td>
            </tr>`).join("")}
          </tbody>
        </table>` : `<div class="skeleton">还没有任务。去手机端开一场圆桌吧。</div>`}
      </div>`;
    $("#taskRefresh").onclick = () => setPage("tasks");
    document.querySelectorAll("#taskScope button").forEach((b) =>
      b.onclick = () => { state.tasksScope = b.dataset.v; setPage("tasks"); });
    document.querySelectorAll("[data-cancel]").forEach((b) =>
      b.onclick = async () => {
        try {
          await api("POST", "/api/admin/tasks/cancel", { taskId: b.dataset.cancel });
          toast("已请求取消任务");
          setPage("tasks");
        } catch (e) { toast("取消失败：" + e.message); }
      });
  }

  // ---------- 日志 ----------
  async function renderLogs() {
    $("#content").innerHTML = `
      <div class="toolbar">
        <select id="logLevel">
          <option value="">全部级别</option>
          <option value="INFO">INFO 及以上</option>
          <option value="WARNING">WARNING 及以上</option>
          <option value="ERROR">ERROR 及以上</option>
          <option value="DEBUG">DEBUG 及以上</option>
        </select>
        <input id="logQuery" type="text" placeholder="搜索关键字 / 模块…" style="min-width:200px">
        <label class="check"><input type="checkbox" id="autoLogs" checked> 自动刷新</label>
        <div class="spacer"></div>
        <span class="muted" id="logHint">-</span>
        <button class="ghost-btn" id="logClear">清空缓冲</button>
      </div>
      <div class="log-box" id="logBox"><div class="log-empty">加载中…</div></div>`;
    $("#logLevel").value = state.logLevel;
    $("#logQuery").value = state.logQuery;
    $("#autoLogs").checked = state.autoLogs;
    $("#logLevel").onchange = (e) => { state.logLevel = e.target.value; refreshLogs(true); };
    let qt = null;
    $("#logQuery").oninput = (e) => {
      clearTimeout(qt);
      qt = setTimeout(() => { state.logQuery = e.target.value.trim(); refreshLogs(true); }, 260);
    };
    $("#autoLogs").onchange = (e) => { state.autoLogs = e.target.checked; };
    $("#logClear").onclick = async () => {
      try { await api("POST", "/api/admin/logs/clear", {}); toast("日志缓冲已清空"); refreshLogs(true); }
      catch (e) { toast("清空失败：" + e.message); }
    };
    await refreshLogs(true);
  }

  async function refreshLogs(force) {
    const box = $("#logBox");
    if (!box) return;
    try {
      const qs = new URLSearchParams();
      if (state.logLevel) qs.set("level", state.logLevel);
      if (state.logQuery) qs.set("q", state.logQuery);
      qs.set("limit", "300");
      const d = await api("GET", "/api/admin/logs?" + qs.toString());
      const logs = d.logs || [];
      const sig = logs.length ? `${logs[logs.length - 1].id}:${logs.length}:${state.logLevel}:${state.logQuery}` : "empty";
      if (!force && sig === state.lastLogSig) return;
      state.lastLogSig = sig;
      $("#logHint").textContent = `${logs.length} 条 · 级别 ${d.status.level} · 缓冲 ${d.status.count}/${d.status.capacity}`;
      box.innerHTML = logs.length ? logs.map((l) => `
        <div class="log-line">
          <span class="t">${fmtTime(l.time)}</span>
          <span class="lv ${esc(l.level)}">${esc(l.level)}</span>
          <span class="m">${esc(l.message)}<span class="src">  ${esc(l.logger)}</span></span>
        </div>`).join("") : `<div class="log-empty">没有匹配的日志</div>`;
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      box.innerHTML = `<div class="log-empty">日志加载失败：${esc(e.message)}</div>`;
    }
  }

  // ---------- 配置 ----------
  async function renderConfig() {
    const d = await api("GET", "/api/admin/config");
    state.config = d;
    $("#content").innerHTML = `
      <div class="toolbar">
        <span class="muted">配置文件与密钥只保存在服务端；这里只显示公开信息。</span>
        <div class="spacer"></div>
        <button class="ghost-btn" id="cfgRefresh">刷新</button>
      </div>
      <div class="card">
        <h2>工作成员</h2>
        <p class="sub">圆桌按「真实模型名 + 职责」协作；私聊人格请在手机端调整，也可在 config/config.json 配置 work_name / role。</p>
        <table>
          <thead><tr><th>工作身份</th><th>职责</th><th>ID</th><th>供应商</th><th>协议</th><th>模型</th><th>私聊人格</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            ${d.models.map((m) => `<tr>
              <td><span class="id-cell">${idAvatar(m.workAvatar, true)}<span>${esc(m.workName || m.model || m.name)}</span></span></td>
              <td><span class="badge">${esc(m.role || "协作")}</span></td>
              <td class="mono">${esc(m.id)}</td>
              <td>${esc(m.provider || "-")}</td>
              <td class="mono">${esc(m.adapter)}</td>
              <td class="mono">${esc(m.model || "-")}</td>
              <td><span class="id-cell">${idAvatar(m.avatar)}<span>${esc(m.name)}</span></span></td>
              <td>${m.isConfigured ? '<span class="badge ok">真实</span>' : '<span class="badge warn">演示</span>'}</td>
              <td><button class="ghost-btn model-del" data-del="${esc(m.id)}" data-name="${esc(m.name)}" style="padding:4px 10px;font-size:12px">删除</button></td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>

      <div class="card" style="margin-top:14px">
        <h2>新增成员</h2>
        <p class="sub">保存后写入 config/config.json 并立即生效；API Key 只保存在服务端，不会回显。</p>
        <form id="addModelForm">
          <div class="grid two">
            <label class="field">成员名称（私聊姓名）
              <input id="nmName" type="text" maxlength="20" placeholder="如：小岛">
            </label>
            <label class="field">供应商
              <select id="nmProvider">
                ${d.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join("")}
              </select>
            </label>
            <label class="field">模型 ID（留空用供应商默认）
              <input id="nmModel" type="text" placeholder="如 gpt-4o-mini">
            </label>
            <label class="field">API Key
              <input id="nmKey" type="password" placeholder="仅保存在服务端">
            </label>
            <label class="field">工作身份 work_name（圆桌显示）
              <input id="nmWork" type="text" placeholder="如 gpt-4o-mini">
            </label>
            <label class="field">职责 role（圆桌显示）
              <input id="nmRole" type="text" placeholder="如 逻辑分析">
            </label>
            <label class="field">Base URL（兼容服务时填写）
              <input id="nmBase" type="text" placeholder="https://…/v1">
            </label>
            <label class="field">私聊人格
              <input id="nmPersona" type="text" placeholder="一句话描述性格">
            </label>
            <label class="field">私聊人格头像（可选）
              <span class="up-row">
                <button type="button" class="ghost-btn up-btn" id="nmAvatarPick">选择图片</button>
                <span class="up-name" id="nmAvatarName">未选择</span>
                <img id="nmAvatarPrev" class="up-prev" alt="" hidden>
                <input id="nmAvatarFile" class="up-file" type="file" accept="image/png,image/jpeg,image/webp">
              </span>
            </label>
            <label class="field">圆桌工作头像（可选）
              <span class="up-row">
                <button type="button" class="ghost-btn up-btn" id="nmWorkAvatarPick">选择图片</button>
                <span class="up-name" id="nmWorkAvatarName">未选择</span>
                <img id="nmWorkAvatarPrev" class="up-prev work" alt="" hidden>
                <input id="nmWorkAvatarFile" class="up-file" type="file" accept="image/png,image/jpeg,image/webp">
              </span>
            </label>
          </div>
          <div class="toolbar" style="margin-top:12px">
            <span class="muted" id="nmHint"></span>
            <div class="spacer"></div>
            <button class="primary-btn" type="submit" id="nmSubmit">添加成员</button>
          </div>
        </form>
      </div>

      <div class="grid two" style="margin-top:14px">
        <div class="card">
          <h2>供应商预设</h2>
          <p class="sub">provider 会自动补齐协议与默认端点，可被 config.json 覆盖。</p>
          <table>
            <thead><tr><th>供应商</th><th>协议</th><th>默认模型</th></tr></thead>
            <tbody>
              ${d.providers.map((p) => `<tr>
                <td>${esc(p.label)}<div class="muted" style="font-size:11.5px">${esc(p.note || "")}</div></td>
                <td class="mono">${esc(p.adapter)}</td>
                <td class="mono">${esc(p.default_model || "-")}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
        <div class="card">
          <h2>目录与认证</h2>
          <p class="sub">排障时可据此定位数据与日志。</p>
          <dl class="kv">
            <dt>版本</dt><dd>v${esc(d.version)}</dd>
            <dt>认证</dt><dd>${d.authRequired ? '<span class="badge ok">GATEWAY_TOKEN 已开启</span>' : '<span class="badge warn">未设置（仅本机/局域网）</span>'}</dd>
            <dt>限流</dt><dd>${d.rateLimit.perMinute} 次/分 · 突发 ${d.rateLimit.burst}</dd>
            <dt>数据目录</dt><dd class="mono">${esc(d.paths.dataDir)}</dd>
            <dt>手机端目录</dt><dd class="mono">${esc(d.paths.mobileDir)}</dd>
            <dt>管理台目录</dt><dd class="mono">${esc(d.paths.adminDir)}</dd>
            <dt>人格覆盖</dt><dd class="mono">${esc(d.paths.personasFile)}</dd>
            <dt>外观配置</dt><dd class="mono">${esc(d.paths.appearanceFile)}</dd>
            <dt>运行参数</dt><dd class="mono">${esc(d.paths.runtimeFile)}</dd>
          </dl>
        </div>
      </div>`;
    $("#cfgRefresh").onclick = () => setPage("config");
    document.querySelectorAll(".model-del").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.del;
        const name = btn.dataset.name || id;
        if (!confirm(`确认删除成员「${name}」？会从圆桌与名册移除，历史聊天保留，且不可撤销。`)) return;
        btn.disabled = true;
        try {
          await api("POST", "/api/admin/models/delete", { id });
          toast("已删除成员 " + name);
          setPage("config");
        } catch (err) {
          toast("删除失败：" + (err.message || err));
          btn.disabled = false;
        }
      };
    });

    const providerSel = $("#nmProvider");
    const keyInput = $("#nmKey");
    const modelInput = $("#nmModel");
    const syncProvider = () => {
      const p = (d.providers || []).find((x) => x.id === providerSel.value) || {};
      keyInput.disabled = p.id === "mock";
      keyInput.placeholder = p.id === "mock" ? "演示供应商无需 Key" : (p.key_hint || "仅保存在服务端");
      modelInput.placeholder = p.default_model ? "默认 " + p.default_model : "留空用供应商默认";
      $("#nmHint").textContent = p.note || "";
    };
    providerSel.onchange = syncProvider;
    syncProvider();

    const AV_MAX = 2 * 1024 * 1024;
    const bindPreview = (fileId, imgId, nameId, pickId) => {
      const input = $(fileId);
      const img = $(imgId);
      const nameEl = $(nameId);
      $(pickId).onclick = () => input.click();
      input.onchange = () => {
        const f = input.files && input.files[0];
        if (!f) { img.hidden = true; nameEl.textContent = "未选择"; return; }
        if (!/^image\/(png|jpeg|webp)$/.test(f.type)) {
          toast("仅支持 PNG / JPG / WEBP 图片");
          input.value = "";
          img.hidden = true;
          nameEl.textContent = "未选择";
          return;
        }
        if (f.size > AV_MAX) {
          toast("图片不能超过 2MB");
          input.value = "";
          img.hidden = true;
          nameEl.textContent = "未选择";
          return;
        }
        nameEl.textContent = f.name;
        img.src = URL.createObjectURL(f);
        img.hidden = false;
      };
    };
    bindPreview("#nmAvatarFile", "#nmAvatarPrev", "#nmAvatarName", "#nmAvatarPick");
    bindPreview("#nmWorkAvatarFile", "#nmWorkAvatarPrev", "#nmWorkAvatarName", "#nmWorkAvatarPick");

    const uploadAvatar = async (fileId) => {
      const input = $(fileId);
      const f = input.files && input.files[0];
      if (!f) return "";
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(f);
      });
      const r = await api("POST", "/api/admin/avatar", { data });
      return r.url || "";
    };

    $("#addModelForm").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#nmName").value.trim();
      if (!name) { toast("请填写成员名称"); return; }
      const provider = providerSel.value;
      const apiKey = keyInput.value.trim();
      if (provider !== "mock" && !apiKey) { toast("该供应商需要 API Key"); return; }
      const btn = $("#nmSubmit");
      btn.disabled = true;
      btn.textContent = "上传中…";
      try {
        const avatar = await uploadAvatar("#nmAvatarFile");
        const workAvatar = await uploadAvatar("#nmWorkAvatarFile");
        await api("POST", "/api/admin/models", {
          name,
          provider,
          api_key: apiKey,
          model: modelInput.value.trim(),
          base_url: $("#nmBase").value.trim(),
          work_name: $("#nmWork").value.trim(),
          role: $("#nmRole").value.trim(),
          persona: $("#nmPersona").value.trim(),
          avatar,
          work_avatar: workAvatar,
        });
        toast("已添加成员 " + name);
        setPage("config");
      } catch (err) {
        toast("添加失败：" + (err.message || err));
      } finally {
        btn.disabled = false;
        btn.textContent = "添加成员";
      }
    };
  }

  // ---------- 设置 ----------
  async function renderSettings() {
    const [cfg, ap] = await Promise.all([
      api("GET", "/api/admin/config"),
      api("GET", "/api/appearance"),
    ]);
    state.config = cfg;
    state.appearance = ap.appearance;
    const rt = cfg.runtime;
    const accents = ap.accents || [];
    const cur = ap.appearance;
    $("#content").innerHTML = `
      <div class="grid two">
        <div class="card">
          <h2>运行参数</h2>
          <p class="sub">保存后立即生效，并写入数据目录 runtime.json。</p>
          <div class="form-grid">
            <label class="field">日志级别
              <select id="setLogLevel">
                ${["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"].map((lv) =>
                  `<option value="${lv}" ${lv === rt.logLevel ? "selected" : ""}>${lv}</option>`).join("")}
              </select>
            </label>
            <label class="field">限流：每分钟
              <input id="setRate" type="number" min="30" max="6000" value="${rt.rateLimitPerMinute}">
            </label>
            <label class="field">限流：突发
              <input id="setBurst" type="number" min="5" max="600" value="${rt.rateLimitBurst}">
            </label>
          </div>
          <div class="toolbar" style="margin:16px 0 0">
            <button class="primary-btn" id="saveRuntime">保存运行参数</button>
            <span class="muted" id="runtimeHint">当前：${esc(rt.logLevel)} · ${rt.rateLimitPerMinute}/分</span>
          </div>
        </div>

        <div class="card">
          <h2>默认外观</h2>
          <p class="sub">与手机端「设置 → 外观」共用同一份配置。</p>
          <label class="field" style="margin-bottom:10px">主题
            <div class="seg" id="setTheme">
              ${[["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]].map(([v, label]) =>
                `<button data-v="${v}" class="${cur.theme === v ? "on" : ""}">${label}</button>`).join("")}
            </div>
          </label>
          <label class="field" style="margin-bottom:10px">配色
            <div class="swatches" id="setAccent">
              ${accents.map((a) => `<button class="swatch ${cur.accent === a.id ? "on" : ""}" data-v="${a.id}">
                <i style="background:${esc(a.color)}"></i>${esc(a.label)}</button>`).join("")}
            </div>
          </label>
          <label class="field" style="margin-bottom:10px">圆角 <b id="setRadiusVal">${Number(cur.radius).toFixed(2)}×</b>
            <input id="setRadius" type="range" min="0.6" max="1.4" step="0.05" value="${cur.radius}" style="accent-color:var(--primary)">
          </label>
          <label class="field" style="margin-bottom:10px">字号 <b id="setFontVal">${Number(cur.fontScale).toFixed(2)}×</b>
            <input id="setFont" type="range" min="0.85" max="1.2" step="0.05" value="${cur.fontScale}" style="accent-color:var(--primary)">
          </label>
          <label class="check" style="margin-bottom:8px"><input type="checkbox" id="setCompact" ${cur.density === "compact" ? "checked" : ""}> 紧凑密度</label>
          <label class="check" style="margin-bottom:8px"><input type="checkbox" id="setMotion" ${cur.reduceMotion ? "checked" : ""}> 减少动画</label>
          <label class="check" style="margin-bottom:16px"><input type="checkbox" id="setPlain" ${cur.background === "plain" ? "checked" : ""}> 纯色背景（关闭海面渐变）</label>
          <button class="primary-btn" id="saveAppearance">保存外观</button>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <h2>访问令牌</h2>
        <p class="sub">${cfg.authRequired
          ? "当前已开启 GATEWAY_TOKEN。管理台令牌只保存在本页内存，刷新后需重新输入。"
          : "当前未设置 GATEWAY_TOKEN，仅建议在本机或可信局域网使用。"}</p>
        <div class="toolbar" style="margin-bottom:0">
          <button class="ghost-btn" id="changeToken">设置 / 更换令牌</button>
          <span class="muted">设置方式：启动前设置环境变量 <code>GATEWAY_TOKEN</code>，再重启网关。</span>
        </div>
      </div>

      <div class="card" style="margin-top:14px" id="netCard">
        <h2>公网访问</h2>
        <p class="sub">通过 Cloudflare 快速隧道把本机网关映射到 HTTPS 公网地址，手机在任意网络都能打开。启动时会自动生成访问令牌。</p>
        <dl class="kv">
          <dt>局域网</dt><dd class="mono" id="netLan">-</dd>
          <dt>公网</dt><dd class="mono" id="netPublic">未开启</dd>
          <dt>隧道</dt><dd id="netState">读取中…</dd>
        </dl>
        <div class="toolbar" style="margin-top:10px">
          <button class="primary-btn" id="netStart">启动公网访问</button>
          <button class="ghost-btn" id="netStop">停止</button>
          <button class="ghost-btn" id="netDownload" hidden>下载 cloudflared</button>
          <button class="ghost-btn" id="netLink" hidden>复制手机访问链接</button>
          <button class="ghost-btn" id="netCopy" hidden>复制公网地址</button>
        </div>
        <p class="muted" id="netHint" style="margin-top:8px;font-size:12.5px"></p>
        <p class="muted" id="netToken" style="margin-top:6px;font-size:12.5px;word-break:break-all"></p>
      </div>`;
    $("#changeToken").onclick = () => { state.token = null; askToken(); };

    async function refreshNet() {
      const n = await api("GET", "/api/admin/net");
      $("#netLan").textContent = n.lan || "-";
      $("#netPublic").textContent = n.public || (n.starting ? "正在分配地址…" : "未开启");
      $("#netState").innerHTML = n.running
        ? '<span class="badge ok">隧道运行中</span>'
        : (n.available ? '<span class="badge">未启动</span>'
          : '<span class="badge warn">未安装 cloudflared</span>');
      $("#netCopy").hidden = !n.public;
      $("#netLink").hidden = !n.public;
      $("#netDownload").hidden = !!n.available;
      $("#netStop").disabled = !n.running || !!n.starting;
      $("#netStart").disabled = !!n.running || !n.available;
      $("#netStart").title = n.available ? "" : "请先下载 cloudflared";
      $("#netHint").textContent = n.running
        ? "公网地址由 Cloudflare 临时分配，重启隧道后可能变化；分享给手机即可远程访问。"
        : (n.available
          ? "启动后会把本机网关映射到 HTTPS 公网地址，必须携带访问令牌。"
          : "未检测到 cloudflared，可点击「下载 cloudflared」自动安装到 tools/（约 40MB，需联网）。");
      if (n.tokenRequired) {
        $("#netToken").textContent = "访问令牌：已启用（保存在 data/gateway_token.txt）";
      }
    }

    $("#netStart").onclick = async () => {
      const btn = $("#netStart");
      try {
        btn.disabled = true;
        btn.textContent = "正在启动…";
        $("#netHint").textContent = "正在启动隧道，首次可能较慢（最多约 20 秒）…";
        const d = await api("POST", "/api/admin/net", { action: "start" });
        if (d.token) {
          state.token = d.token;  // 启动时新生成的令牌只显示一次
          $("#netToken").textContent = "新访问令牌（只显示这一次，请立即保存）：" + d.token;
          toast("已生成访问令牌");
        }
        if (!d.public && d.error) toast("隧道未就绪：" + d.error);
        await refreshNet();
      } catch (e) {
        toast(e.message || "启动失败");
        refreshNet().catch(() => {});
      } finally {
        btn.textContent = "启动公网访问";
      }
    };
    $("#netStop").onclick = async () => {
      try { await api("POST", "/api/admin/net", { action: "stop" }); await refreshNet(); }
      catch (e) { toast(e.message || "停止失败"); }
    };
    $("#netDownload").onclick = async () => {
      try {
        toast("正在下载 cloudflared…");
        await api("POST", "/api/admin/net", { action: "download" });
        toast("下载完成");
        await refreshNet();
      } catch (e) { toast(e.message || "下载失败"); }
    };
    $("#netCopy").onclick = async () => {
      const url = $("#netPublic").textContent;
      if (!url) return;
      try { await navigator.clipboard.writeText(url); toast("已复制公网地址"); }
      catch (_) { toast("复制失败，请手动选择"); }
    };
    $("#netLink").onclick = async () => {
      try {
        const d = await api("POST", "/api/admin/net", { action: "link" });
        await navigator.clipboard.writeText(d.link);
        toast("已复制手机访问链接");
      } catch (e) {
        toast(e.message || "复制失败");
      }
    };
    refreshNet().catch(() => {});

    let theme = cur.theme;
    document.querySelectorAll("#setTheme button").forEach((b) =>
      b.onclick = () => {
        theme = b.dataset.v;
        document.querySelectorAll("#setTheme button").forEach((x) => x.classList.toggle("on", x === b));
      });
    let accent = cur.accent;
    document.querySelectorAll("#setAccent .swatch").forEach((b) =>
      b.onclick = () => {
        accent = b.dataset.v;
        document.querySelectorAll("#setAccent .swatch").forEach((x) => x.classList.toggle("on", x === b));
      });
    $("#setRadius").oninput = (e) => { $("#setRadiusVal").textContent = Number(e.target.value).toFixed(2) + "×"; };
    $("#setFont").oninput = (e) => { $("#setFontVal").textContent = Number(e.target.value).toFixed(2) + "×"; };

    $("#saveRuntime").onclick = async () => {
      try {
        const d = await api("POST", "/api/admin/config", {
          runtime: {
            logLevel: $("#setLogLevel").value,
            rateLimitPerMinute: Number($("#setRate").value),
            rateLimitBurst: Number($("#setBurst").value),
          },
        });
        $("#runtimeHint").textContent = `当前：${d.runtime.logLevel} · ${d.runtime.rateLimitPerMinute}/分`;
        toast("运行参数已保存");
      } catch (e) { toast("保存失败：" + e.message); }
    };
    $("#saveAppearance").onclick = async () => {
      try {
        const payload = {
          theme,
          accent,
          radius: Number($("#setRadius").value),
          fontScale: Number($("#setFont").value),
          density: $("#setCompact").checked ? "compact" : "cozy",
          reduceMotion: $("#setMotion").checked,
          background: $("#setPlain").checked ? "plain" : "sea",
        };
        const d = await api("POST", "/api/appearance", { appearance: payload });
        state.appearance = d.appearance;
        toast("外观已保存，手机端刷新后生效");
      } catch (e) { toast("保存失败：" + e.message); }
    };
  }

  // ---------- 轮询 ----------
  setInterval(() => {
    if (document.hidden) return;
    if (state.page === "overview") {
      api("GET", "/api/admin/overview").then((d) => {
        state.overview = d;
        // 只更新状态数字，避免整体重绘打断阅读
        const cards = document.querySelectorAll(".stat .value");
        if (cards.length >= 6) {
          const s = d.stats || {};
          cards[2].innerHTML = `${s.chats || 0}<small>/ ${s.messages || 0}</small>`;
          cards[3].innerHTML = `${s.memories || 0}`;
          cards[4].innerHTML = `${s.activeTasks || 0}`;
          cards[5].innerHTML = fmtBytes(d.dbSize);
        }
        setStatus(true);
      }).catch(() => setStatus(false));
    } else if (state.page === "tasks") {
      api("GET", `/api/admin/tasks?scope=${encodeURIComponent(state.tasksScope)}&limit=60`)
        .then((d) => {
          const hint = $("#taskHint");
          if (hint) hint.textContent = `共 ${(d.tasks || []).length} 个任务 · 每 4 秒刷新`;
        }).catch(() => {});
    } else if (state.page === "logs" && state.autoLogs) {
      refreshLogs(false);
    }
  }, 4000);

  // ---------- 启动 ----------
  document.querySelectorAll("#nav button").forEach((b) =>
    b.onclick = () => setPage(b.dataset.page));
  $("#themeBtn").onclick = () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    localStorage.setItem("wh-admin-theme", state.theme);
    applyTheme();
  };
  $("#tokenBtn").onclick = () => askToken();
  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => { if (state.theme === "auto") applyTheme(); };
    if (mq.addEventListener) mq.addEventListener("change", onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }
  applyTheme();
  setPage("overview");
})();
