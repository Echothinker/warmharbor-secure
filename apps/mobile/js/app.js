/* 暖屿移动端 SPA —— 真实聊天 + 视频 + 个人空间
 * 诚实边界：token 只存当前标签页会话存储（关闭标签即失效，不写入 localStorage）；
 * 无真实模型时标注「演示」；视频标来源并跳官方。
 */
(function () {
  "use strict";

  // ---------- 状态 ----------
  const state = {
    token: null,            // 当前标签页会话存储，不写 localStorage
    models: [],
    anyReal: false,
    chats: [],
    currentChatId: null,
    messages: [],
    activeTask: null,
    lastEventId: 0,
    es: null,
    videoItems: [],        // 当前视频列表（供站内播放）
    appearance: null,      // 主题外观（服务端持久化）
    appearanceMeta: null,  // 可选主题 / 配色
    sseRetry: 0,           // SSE 重连退避次数
    sseTimer: null,
    currentChatType: "roundtable",
    pendingAttachments: [],  // 已上传、待发送的附件
    islandStates: [],        // 岛民实时状态（/api/islanders/states）
    islandClock: null,       // 小岛世界钟 {hour,minute,label,isDay}
    pollTimers: [],          // 页面级轮询句柄，切路由时统一清理
    atlasData: null,         // 导览地图快照
  };

  const $ = (s, r) => (r || document).querySelector(s);
  const view = () => $("#view");
  const topbar = () => $("#topbar");
  const tabbarEl = () => $("#tabbar");

  function toast(msg, ms) {
    const t = $("#toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(t._tm); t._tm = setTimeout(() => { t.hidden = true; }, ms || 1800);
  }

  function esc(s) {
    const d = document.createElement("div"); d.textContent = s == null ? "" : String(s);
    return d.innerHTML;
  }

  // 三态（加载 / 空 / 失败）统一文案卡：一句人话 + 一个图标 + 可选的下一步按钮
  function stateHtml(kind, icon, text, actLabel, actId) {
    const act = actLabel
      ? `<button class="btn ghost st-act" id="${esc(actId)}" type="button">${esc(actLabel)}</button>`
      : "";
    return `<div class="state-box ${kind || ""}">`
      + `<span class="st-ic" aria-hidden="true">${icon || "🍊"}</span>`
      + `<div class="st-tx">${text}</div>${act}</div>`;
  }
  function bindStateAct(id, fn) {
    const b = id ? $("#" + id) : null;
    if (b) b.onclick = fn;
  }
  // 图片兜底：加载失败时换成暖色渐变占位，不显示破图
  const IMG_FAIL = "this.classList.add('img-fail');this.removeAttribute('src')";
  const AV_FAIL = "this.style.display='none'";

  // 提交类按钮：请求中禁用并改文案，防重复提交
  async function withBusy(btn, label, fn) {
    const text = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = label || "处理中…"; }
    try { return await fn(); }
    finally {
      if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = text; }
    }
  }

  function avatarOf(name) {
    return (name || "?").trim().slice(0, 1).toUpperCase();
  }
  function modelById(id) { return state.models.find(m => m.id === id); }
  // 工作身份：圆桌里用真实模型名 + 职责；私聊人格只用于一对一
  function workNameOf(m) { return (m && (m.workName || m.model || m.name)) || ""; }
  function workRoleOf(m) { return (m && m.role) || "协作"; }
  function isDirectChat(chat) {
    return !!chat && (chat.type === "direct" || String(chat.scopeId || "").startsWith("direct_"));
  }
  // 两套头像：私聊用人格头像，圆桌用工作身份头像
  function avatarUrlOf(m, isWork) {
    if (!m) return "";
    return (isWork ? m.workAvatar : m.avatar) || "";
  }
  function faceOf(m, isWork) {
    const url = avatarUrlOf(m, isWork);
    return url ? `<img class="av-face" src="${esc(url)}" alt="" loading="lazy" onerror="${AV_FAIL}">` : "";
  }
  function colorOf(id) {
    const n = (id || "").length;
    const palette = ["#ffb264", "#ff9a3c", "#f2a0b4", "#8fcf9a", "#6cb6e0", "#b9a2e8"];
    return palette[n % palette.length];
  }
  function greeting() {
    const h = new Date().getHours();
    if (h < 6) return "夜深了";
    if (h < 11) return "早上好";
    if (h < 14) return "中午好";
    if (h < 18) return "下午好";
    return "晚上好";
  }
  function todayLabel() {
    const d = new Date();
    const week = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
    return `${d.getMonth() + 1}月${d.getDate()}日 · 星期${week}`;
  }
  function seaNote() {
    const h = new Date().getHours();
    if (h < 6) return "夜里的小岛很安静，留一盏灯给你。";
    if (h < 11) return "早安，今天的海面很轻，适合慢慢醒过来。";
    if (h < 17) return "午后阳光落在桌上，什么都不做也很好。";
    if (h < 22) return "晚风把海面吹皱，也把心事吹软。";
    return "把今天收进抽屉，明天再慢慢打开。";
  }
  function timeLabel(ms) {
    if (!ms) return "";
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "";
    const p = n => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function clockLabel(ms) {
    if (!ms) return "";
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "";
    const p = n => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function dayKey(ms) {
    if (!ms) return "";
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }
  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear()
      && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }
  function dayDividerFor(ms) {
    if (!ms) return "";
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "";
    const now = new Date();
    const yest = new Date(now); yest.setDate(now.getDate() - 1);
    let label;
    if (sameDay(d, now)) label = "今天";
    else if (sameDay(d, yest)) label = "昨天";
    else {
      const week = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
      label = `${d.getMonth() + 1}月${d.getDate()}日 · 星期${week}`;
    }
    return `<div class="day-divider"><span>${esc(label)}</span></div>`;
  }
  function avatarStack(ids, direct) {
    const list = (ids || []).map(modelById).filter(Boolean).slice(0, 4);
    if (!list.length) return `<span class="stack-av fallback">桌</span>`;
    return list.map(m =>
      `<span class="stack-av" style="background:${colorOf(m.id)}">${esc(avatarOf(direct ? m.name : workNameOf(m)))}${faceOf(m, !direct)}</span>`
    ).join("");
  }

  // ---------- 小岛生活：状态 / 世界钟 / 轮询 ----------
  // 行迹里的属性变化 key → 中文标签
  const DELTA_LABELS = { mood: "心情", stamina: "体力", satiety: "饱腹", cleanliness: "清洁", coins: "鲸币" };

  function worldClockChip(clock) {
    if (!clock) return "";
    const p = n => String(n).padStart(2, "0");
    return `<span class="world-clock" title="小岛时间 · ${esc(clock.label || "")}">${clock.isDay ? "☀️" : "🌙"} ${p(clock.hour)}:${p(clock.minute)}<em>${esc(clock.label || "")}</em></span>`;
  }
  // 顶栏右侧容器：把世界钟 / 按钮包进同一个 .right，避免绝对定位重叠
  function topRight(inner) { return inner ? `<span class="right">${inner}</span>` : ""; }

  function statBarHtml(label, value, max) {
    const v = Number(value) || 0;
    const m = Number(max) || 100;
    const pct = Math.max(0, Math.min(100, (v / m) * 100));
    return `<div class="stat-row"><span class="stat-label">${esc(label)}</span>`
      + `<div class="stat-bar"><span class="stat-fill" style="width:${pct}%"></span></div>`
      + `<span class="stat-val">${Math.round(v)}</span></div>`;
  }
  function miniStatsHtml(s) {
    if (!s) return "";
    const bar = v => `<span class="ms-bar"><span class="ms-fill" style="width:${Math.max(0, Math.min(100, Number(v) || 0))}%"></span></span>`;
    return `<span class="islander-mini-stats">
      <span class="mini-stat"><span class="ms-label">心情</span>${bar(s.mood)}</span>
      <span class="mini-stat"><span class="ms-label">体力</span>${bar(s.stamina)}</span>
    </span>`;
  }
  function deltaChipsHtml(delta) {
    const d = delta || {};
    return Object.keys(d).map(k => {
      const v = Number(d[k]);
      if (!v) return "";
      const sign = v > 0 ? "+" : "";
      return `<span class="delta-chip ${v > 0 ? "pos" : "neg"}">${esc(DELTA_LABELS[k] || k)} ${sign}${v}</span>`;
    }).join("");
  }
  function stateOf(mid) { return (state.islandStates || []).find(s => s.modelId === mid); }

  async function loadIslandStates() {
    try {
      const r = await api.get("/api/islanders/states");
      state.islandStates = r.states || [];
      state.islandClock = r.clock || null;
    } catch (e) { /* 网络错误已由 req 提示 */ }
  }
  function clearPolls() {
    (state.pollTimers || []).forEach(id => clearInterval(id));
    state.pollTimers = [];
  }
  function addPoll(fn, ms) {
    const id = setInterval(fn, ms);
    state.pollTimers.push(id);
    return id;
  }
  // 切回前台时，若停留在生活相关页则刷新一次数据（SSE 是单聊级，拿不到全局事件）
  const LIVE_PATHS = ["contacts", "islander", "atlas", "postcards", "discover"];
  function refreshIfLive() {
    if (document.hidden) return;
    const path = (location.hash || "#/").slice(2).split("/")[0];
    if (LIVE_PATHS.indexOf(path) !== -1) route();
  }

  // ---------- 外观（主题 / 配色 / 圆角 / 字号 / 密度） ----------
  const APPEARANCE = {
    defaults: { theme: "light", accent: "sunset", radius: 1, fontScale: 1,
      density: "cozy", reduceMotion: false, background: "sea", autoplay: true },
  };

  function systemDark() {
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  }

  function applyAppearance(a) {
    if (!a) return;
    state.appearance = a;
    const root = document.documentElement;
    const theme = a.theme === "system" ? (systemDark() ? "dark" : "light") : a.theme;
    root.dataset.theme = theme;
    root.dataset.accent = a.accent || "sunset";
    root.dataset.density = a.density === "compact" ? "compact" : "cozy";
    root.dataset.background = a.background === "plain" ? "plain" : "sea";
    root.style.setProperty("--radius-scale", String(a.radius || 1));
    root.style.setProperty("--font-scale", String(a.fontScale || 1));
    root.classList.toggle("reduce-motion", !!a.reduceMotion);
  }

  async function loadAppearance() {
    try {
      const r = await api.get("/api/appearance");
      state.appearanceMeta = { accents: r.accents || [], defaults: r.defaults || APPEARANCE.defaults };
      applyAppearance(r.appearance || APPEARANCE.defaults);
    } catch (e) {
      applyAppearance(APPEARANCE.defaults);
    }
  }

  // 兜底：宿主外壳或第三方脚本会在加载后强行改写 data-theme，
  // 这里始终以外观设置为准，把主题拉回用户看到的样子。
  function watchTheme() {
    const root = document.documentElement;
    const want = () => {
      const a = state.appearance || APPEARANCE.defaults;
      return a.theme === "system" ? (systemDark() ? "dark" : "light") : a.theme;
    };
    new MutationObserver(() => {
      const w = want();
      if (root.dataset.theme !== w) root.dataset.theme = w;
    }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  }

  async function saveAppearance(patch) {
    const next = Object.assign({}, state.appearance || APPEARANCE.defaults, patch);
    applyAppearance(next);   // 先本地生效，失败再由服务端结果覆盖
    try {
      const r = await api.post("/api/appearance", { appearance: next });
      applyAppearance(r.appearance || next);
      toast("外观已保存");
    } catch (e) {
      toast("外观保存失败，已保留本地预览");
    }
  }

  // ---------- API ----------
  async function req(method, path, body) {
    const opt = { method, headers: {} };
    if (state.token) opt.headers["Authorization"] = "Bearer " + state.token;
    if (body != null) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    let r;
    try { r = await fetch(path, opt); }
    catch (e) { toast("网络错误：" + e.message); throw e; }
    if (r.status === 401) {
      const stale = !!state.token;
      forgetToken();
      const t = await promptToken(stale ? "令牌无效或已更换，请重新输入。" : "");
      if (!t) { toast("需要访问令牌"); throw new Error("unauthorized"); }
      return req(method, path, body);  // 拿到新令牌后重试一次
    }
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    if (!r.ok) {
      const msg = (data && data.error) ? data.error : ("HTTP " + r.status);
      toast(msg); throw new Error(msg);
    }
    return data;
  }
  const api = {
    get: p => req("GET", p),
    post: (p, b) => req("POST", p, b),
  };

  // 令牌只写当前标签页的 sessionStorage：刷新不用重输，关闭标签即清除
  const TOKEN_KEY = "warmharbor_token";
  function rememberToken(t) {
    state.token = t || null;
    try {
      if (t) sessionStorage.setItem(TOKEN_KEY, t);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (_) {}
  }
  function forgetToken() {
    state.token = null;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {}
  }
  function recallToken() {
    try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch (_) { return ""; }
  }

  // 支持从管理台复制的「手机访问链接」(?token=…) 直接进入，并把令牌从地址栏抹掉
  function intakeToken() {
    try {
      const url = new URL(location.href);
      const t = (url.searchParams.get("token") || "").trim();
      if (t) {
        rememberToken(t);
        url.searchParams.delete("token");
        history.replaceState(null, "", url.pathname + (url.search || "") + url.hash);
        return;
      }
    } catch (_) {}
    const saved = recallToken();
    if (saved) state.token = saved;
  }

  function promptToken(note) {
    return new Promise(resolve => {
      const m = $("#modal");
      m.hidden = false; m.classList.remove("hidden");
      m.innerHTML = `<div class="sheet">
        <h3>需要访问令牌</h3>
        <p class="hint">${esc(note || "网关设置了 GATEWAY_TOKEN。令牌只保存在当前标签页，关闭标签页后自动清除。")}</p>
        <input id="tk" class="input" type="password" placeholder="粘贴令牌">
        <div class="row" style="justify-content:flex-end;gap:10px"><button class="btn ghost" id="tkCancel">取消</button><button class="btn" id="tkOk">确定</button></div>
      </div>`;
      $("#tkCancel").onclick = () => { m.hidden = true; m.classList.add("hidden"); resolve(null); };
      $("#tkOk").onclick = () => {
        const t = $("#tk").value.trim();
        if (t) rememberToken(t);
        m.hidden = true; m.classList.add("hidden");
        resolve(t || null);
      };
      const box = $("#tk");
      box.onkeydown = (e) => { if (e.key === "Enter") $("#tkOk").click(); };
      box.focus();
    });
  }

  // ---------- 路由 ----------
  function route() {
    const hash = location.hash || "#/";
    const [path, ...rest] = hash.slice(2).split("/");
    const ctx = { path, arg: rest[0] };
    // 关闭旧 SSE（除非还在聊天同页）
    if (state.es && path !== "chat") { state.es.close(); state.es = null; setNetBar(false); }
    // 切换页面时收起覆盖层，避免卡住
    const pl = $("#player"); if (pl && !pl.hidden) closeVideo();
    const dw = $("#drawer"); if (dw && !dw.hidden) closeDrawer();
    const pill = $("#wbPill");
    if (pill) pill.hidden = (path === "chat" || path === "video");
    clearPolls();   // 切路由时清理页面级轮询，避免泄漏
    stopVideoFeeds();   // 离开视频页时停掉内嵌播放器，避免后台出声
    switch (path) {
      case "":
      case "home":
      case "chats": return renderHome();
      case "chat": return renderChat(ctx.arg);
      case "compose": return renderCompose();
      case "contacts": return renderContacts();
      case "islander": return renderIslander(ctx.arg);
      case "atlas": return renderAtlas();
      case "postcards": return renderPostcards();
      case "discover":
      case "moments": return renderDiscover();
      case "video": return renderVideo();
      case "me": return renderMe();
      case "channels": return renderChannels();
      case "settings": return renderSettings();
      case "diary": return renderDiary();
      case "mood": return renderMood();
      case "memory": return renderMemory();
      default: return renderHome();
    }
  }
  const TABS = [
    { hash: "#/", label: "圆桌", ic: "🍵" },
    { hash: "#/contacts", label: "岛民", ic: "🐚" },
    { hash: "#/discover", label: "潮汐", ic: "🌊" },
    { hash: "#/me", label: "小屋", ic: "🏝" },
  ];
  function renderTabbar(active) {
    tabbarEl().style.display = "";
    tabbarEl().innerHTML = TABS.map(t =>
      `<button data-hash="${t.hash}" class="${active === t.hash ? "active" : ""}"><span class="ic">${t.ic}</span><span class="lb">${t.label}</span></button>`
    ).join("");
    tabbarEl().querySelectorAll("button").forEach(b =>
      b.onclick = () => { location.hash = b.dataset.hash; });
  }
  function renderTop(title, opts) {
    opts = opts || {};
    let left = opts.back ? `<span class="left" id="tbBack">‹ 返回</span>` : "";
    let right = opts.right || "";
    const badge = opts.badge ? `<span class="top-badge">${esc(opts.badge)}</span>` : "";
    topbar().innerHTML = left + `<span class="tb-title">${esc(title)}</span>` + badge + right;
    if (opts.back) $("#tbBack").onclick = () => history.back();
  }
  function hideTabbar() { tabbarEl().style.display = "none"; }

  // ---------- 首页：圆桌厅 ----------
  async function renderHome() {
    renderTop("暖屿", { right: `<span class="right" id="newChat">＋</span>` });
    renderTabbar("#/");
    $("#newChat").onclick = () => { location.hash = "#/compose"; };
    view().innerHTML = `<div class="home-hero">
        <div class="hh-scene" aria-hidden="true">
          <span class="hh-sun"></span>
          <span class="hh-cloud hh-c1"></span>
          <span class="hh-cloud hh-c2"></span>
          <span class="hh-gull"></span>
          <span class="hh-sea"></span>
        </div>
        <div class="hh-hi">${greeting()}，岛民</div>
        <div class="hh-sub">把今天的心事，交给圆桌上的他们</div>
        <div class="hh-actions">
          <button class="hh-btn primary" id="heroNew">＋ 开启圆桌</button>
          <button class="hh-btn" id="heroPersona">🎭 私聊人格</button>
        </div>
        <div class="hh-quick">
          <button id="qMemory">🧠 记忆</button>
        </div>
        <div class="hh-foot">${todayLabel()} · 海风温和，适合慢慢聊</div>
      </div>
      <div class="section-title">最近的会话</div>
      <div id="tableList"><div class="empty">正在摆好椅子…</div></div>
      <div class="sea-note">
        <span class="sn-tape" aria-hidden="true"></span>
        <div class="sn-date">今日海风 · ${todayLabel()}</div>
        <div class="sn-line">${seaNote()}</div>
        <div class="sn-sign">—— 暖屿</div>
      </div>
      <div class="home-sign">暖屿 · 今天也有人在等你</div>`;
    $("#heroNew").onclick = () => { location.hash = "#/compose"; };
    $("#heroPersona").onclick = () => openDrawer("persona");
    $("#qMemory").onclick = () => openDrawer("memory");
    try {
      const data = await api.get("/api/chats");
      state.chats = data.chats || [];
      const box = $("#tableList");
      if (!box) return;
      if (!state.chats.length) {
        box.innerHTML = stateHtml("", "☕", "桌上还没有人落座<br>点「开启圆桌」，让岛民陪你坐一会儿",
          "＋ 开启圆桌", "homeNew");
        bindStateAct("homeNew", () => { location.hash = "#/compose"; });
        return;
      }
      box.innerHTML = `<div class="table-list">` + state.chats.map(c => {
        const last = c.lastMessage || {};
        const preview = last.content ? esc(last.content).slice(0, 42) : "（还没有人开口）";
        const direct = isDirectChat(c);
        return `<div class="table-card" data-id="${esc(c.id)}">
          <div class="tc-top">
            <div class="tc-stack">${avatarStack(c.memberIds, direct)}</div>
            <span class="tc-time">${timeLabel(c.updatedAt)}</span>
          </div>
          <div class="tc-title">${esc(c.title)}</div>
          <div class="tc-last">${preview}</div>
          <div class="tc-foot"><span class="tc-chip">${direct ? "一对一" : `${(c.memberIds || []).length || 0} 人圆桌`}</span><span class="tc-go">进入 ›</span></div>
        </div>`;
      }).join("") + `</div>`;
      box.querySelectorAll(".table-card").forEach(el =>
        el.onclick = () => { location.hash = "#/chat/" + el.dataset.id; });
    } catch (e) {
      const box = $("#tableList");
      if (!box) return;
      box.innerHTML = stateHtml("err", "🌧", "海风把桌上的纸条吹乱了，<br>没能读到最近的会话。", "重新试试", "homeRetry");
      bindStateAct("homeRetry", () => renderHome());
    }
  }

  // ---------- 建群 ----------
  async function renderCompose() {
    renderTop("新建讨论", { back: true });
    hideTabbar();
    if (!state.models.length) await loadModels();
    view().innerHTML = `<div class="card">
      <label class="hint">讨论主题</label>
      <input id="cTitle" class="input" placeholder="例如：周末去哪玩" style="margin-top:6px">
      <div class="section-title" style="padding-left:0">选择成员（默认 3 人）</div>
      <div id="memList"></div>
      <label class="row"><input type="checkbox" id="atAll" checked> @全员参与</label>
      <button class="btn" id="cGo" style="width:100%;margin-top:10px">开始讨论</button>
    </div>`;
    const list = $("#memList");
    // 默认勾选前 3 个
    state.models.forEach((m, i) => {
      const row = document.createElement("label");
      row.className = "row";
      row.innerHTML = `<input type="checkbox" class="memCb" value="${esc(m.id)}" ${i < 3 ? "checked" : ""}>
        <span class="avatar" style="width:30px;height:30px;font-size:13px;background:${colorOf(m.id)}">${esc(avatarOf(workNameOf(m)))}${faceOf(m, true)}</span>
        <span class="mem-name">${esc(workNameOf(m))}<em class="work-role">${esc(workRoleOf(m))}</em>
          <small class="hint">私聊人格：${esc(m.name)}</small></span>
        ${m.isConfigured ? "" : '<span class="demo-badge">演示</span>'}`;
      list.appendChild(row);
    });
    $("#cGo").onclick = async () => {
      const title = $("#cTitle").value.trim() || "圆桌讨论";
      const ids = Array.from(list.querySelectorAll(".memCb:checked")).map(c => c.value);
      if (!ids.length) { toast("至少选一位成员"); return; }
      const atAll = $("#atAll").checked;
      await withBusy($("#cGo"), "正在搬椅子…", async () => {
        try {
          const r = await api.post("/api/chats", { title, memberIds: ids });
          const cid = r.chat.id;
          // 首条消息触发讨论
          await api.post(`/api/chats/${cid}/messages`, { content: "我们来聊聊吧～", mentions: atAll ? ids : [ids[0]] });
          location.hash = "#/chat/" + cid;
        } catch (e) {}
      });
    };
  }

  // ---------- 聊天页 ----------
  async function renderChat(id) {
    state.currentChatId = id;
    state.lastEventId = 0;
    hideTabbar();
    view().innerHTML = `<div class="chat-page">
      <div class="table-roster" id="roster" hidden></div>
      <div class="messages" id="msgs"><div class="empty">正在铺开信纸…</div></div>
      <div class="typing" id="typing" hidden></div>
      <div class="emoji-panel" id="emojiPanel" hidden></div>
      <div class="attach-bar" id="attachBar" hidden></div>
      <div class="composer">
        <button class="ic-btn" id="attachBtn" title="图片 / 文件">＋</button>
        <button class="ic-btn" id="emojiBtn" title="表情">🙂</button>
        <button class="ic-btn" id="micBtn" title="语音">🎤</button>
        <textarea id="input" rows="1" placeholder="说点什么…"></textarea>
        <button class="btn" id="sendBtn">发送</button>
      </div>
      <input id="attachFile" type="file" accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,.pdf,.txt,.md,.csv,.zip,.docx,.xlsx" hidden>
    </div>`;
    state.pendingAttachments = [];
    const data = await api.get(`/api/chats/${id}/messages`);
    state.messages = data.messages || [];
    state.activeTask = data.activeTask || null;
    const chat = data.chat || (state.chats.find(c => c.id === id)) || { title: "会话" };
    state.currentChatType = isDirectChat(chat) ? "direct" : "roundtable";
    if (!state.chats.find(c => c.id === id)) state.chats.push(chat);
    const demoFlag = state.anyReal ? "" : "演示";
    renderTop(chat.title, { back: true, badge: demoFlag,
      right: `<span class="right tb-actions"><span id="chatMenuBtn" title="会话管理">⋯</span>
        <span id="cancelBtn" ${state.activeTask ? "" : "hidden"}>取消</span></span>` });
    $("#chatMenuBtn").onclick = () => openChatMenu(chat);
    $("#cancelBtn").onclick = cancelCurrent;
    drawRoster(chat);
    drawMessages();
    bindComposer();
    openSSE();
  }

  // ---------- 会话管理：重命名 / 删除 ----------
  function openChatMenu(chat) {
    const m = $("#modal");
    m.hidden = false; m.classList.remove("hidden");
    m.innerHTML = `<div class="sheet">
      <h3>${esc(chat.title || "会话")}</h3>
      <p class="hint">圆桌 / 私聊的改名与删除只影响本机会话记录。每条消息都带 SHA-256 校验和，可随时核对是否被改动。</p>
      <label class="pc-label">新的会话名</label>
      <input id="renameIn" class="input" maxlength="60" value="${esc(chat.title || "")}" placeholder="给这场圆桌起个名字">
      <div class="row" style="justify-content:space-between;margin-top:14px">
        <button class="btn ghost danger" id="chatDelete">删除会话</button>
        <button class="btn ghost" id="chatVerify">校验记录</button>
      </div>
      <div class="row" style="justify-content:space-between;margin-top:10px">
        <button class="btn ghost" id="chatSearch">搜索消息</button>
        <button class="btn ghost" id="chatExport">导出记录</button>
      </div>
      <div class="row" style="justify-content:flex-end;gap:8px;margin-top:10px">
        <button class="btn ghost" id="chatCancel">取消</button>
        <button class="btn" id="chatRename">保存名称</button>
      </div>
    </div>`;
    const close = () => closeModal();
    m.onclick = (e) => { if (e.target === m) close(); };
    $("#chatSearch").onclick = () => openChatSearch(chat);
    $("#chatExport").onclick = () => { close(); exportChat(chat); };
    $("#chatCancel").onclick = close;
    $("#chatRename").onclick = async () => {
      const title = $("#renameIn").value.trim();
      if (!title) { toast("名称不能为空"); return; }
      await withBusy($("#chatRename"), "保存中…", async () => {
        try {
          await api.post(`/api/chats/${chat.id}/rename`, { title });
          chat.title = title;
          const cached = state.chats.find(c => c.id === chat.id);
          if (cached) cached.title = title;
          close();
          renderTop(title, { back: true, badge: state.anyReal ? "" : "演示",
            right: `<span class="right tb-actions"><span id="chatMenuBtn">⋯</span>
              <span id="cancelBtn" ${state.activeTask ? "" : "hidden"}>取消</span></span>` });
          $("#chatMenuBtn").onclick = () => openChatMenu(chat);
          $("#cancelBtn").onclick = cancelCurrent;
          toast("已改名");
        } catch (e) {}
      });
    };
    $("#chatDelete").onclick = async () => {
      try {
        await api.post(`/api/chats/${chat.id}/delete`, {});
        state.chats = state.chats.filter(c => c.id !== chat.id);
        close();
        state.currentChatId = null;
        if (state.es) { state.es.close(); state.es = null; }
        location.hash = "#/";
        toast("会话已删除");
      } catch (e) {}
    };
    $("#chatVerify").onclick = async () => {
      try {
        const r = await api.get(`/api/chats/${chat.id}/verify`);
        close();
        toast(r.ok
          ? `共 ${r.total} 条记录，校验全部通过`
          : `发现 ${(r.mismatched || []).length} 条记录校验异常`, 2800);
      } catch (e) {}
    };
  }

  function drawRoster(chat) {
    const box = $("#roster");
    if (!box) return;
    const ids = (chat && chat.memberIds) || [];
    const isWork = chat && !isDirectChat(chat);
    const chips = ids.map(id => {
      const m = modelById(id);
      if (!m) return "";
      const name = isWork ? workNameOf(m) : m.name;
      const role = isWork ? `<em class="roster-role">${esc(workRoleOf(m))}</em>` : "";
      const tip = isWork ? `工作身份：${workNameOf(m)} · ${workRoleOf(m)}` : "私聊人格";
      return `<button class="roster-chip" data-mid="${esc(m.id)}" title="${esc(tip)}"><i style="background:${colorOf(m.id)}">${esc(avatarOf(name))}${faceOf(m, isWork)}</i><span>${esc(name)}</span>${role}</button>`;
    }).join("");
    box.hidden = !chips;
    box.innerHTML = chips;
    box.querySelectorAll(".roster-chip").forEach(b =>
      b.onclick = () => openDrawer("persona", b.dataset.mid));
  }

  function drawMessages() {
    const box = $("#msgs");
    if (!box) return;
    // 长会话只渲染最近 200 条，避免一次性铺几百条
    const all = state.messages || [];
    const LIMIT = 200;
    const shown = all.length > LIMIT ? all.slice(-LIMIT) : all;
    let lastDay = "";
    const html = shown.map(m => {
      const key = dayKey(m.createdAt);
      let sep = "";
      if (key && key !== lastDay) { lastDay = key; sep = dayDividerFor(m.createdAt); }
      return sep + bubbleHtml(m);
    }).join("");
    const note = all.length > LIMIT
      ? `<div class="list-note">更早的 ${all.length - LIMIT} 条已折叠，可在「会话管理 → 导出记录」里看全</div>`
      : "";
    box.innerHTML = note + (html || `<div class="empty">还没有消息，说点什么吧～</div>`);
    box.scrollTop = box.scrollHeight;
  }
  function bubbleHtml(m) {
    if (m.kind === "system") {
      return `<div class="msg" style="align-self:center"><div class="hint">${esc(m.content)}</div></div>`;
    }
    const mine = m.role === "user";
    const mid = m.authorId || m.senderId || "";
    const model = modelById(mid);
    const isWork = state.currentChatType === "roundtable";
    const name = isWork
      ? ((m.meta && m.meta.workName) || workNameOf(model) || m.authorName || "成员")
      : ((model && model.name) || m.authorName || m.senderName || "成员");
    const roleBadge = isWork && model ? `<em class="who-role">${esc(workRoleOf(model))}</em>` : "";
    const av = mine ? "我" : avatarOf(name);
    let tag = "";
    if (m.kind === "summary") tag = '<div class="tag">· 圆桌小结 ·</div>';
    else if (m.kind === "contribution" && model && !model.isConfigured) tag = '<div class="tag">· 演示回复 ·</div>';
    if (m.kind === "voice") tag = '<div class="tag">· 语音（未转写）·</div>';
    const atts = (m.meta && m.meta.attachments) || [];
    const attHtml = atts.length ? `<div class="msg-atts">${atts.map(a => {
      if (a.kind === "image") {
        return `<img class="msg-img" src="${esc(a.url)}" alt="${esc(a.name)}" data-url="${esc(a.url)}" loading="lazy" onerror="${IMG_FAIL}">`;
      }
      const icon = a.kind === "video" ? "🎬" : "📄";
      return `<a class="msg-file" href="${esc(a.url)}" target="_blank" rel="noopener" download="${esc(a.name)}">
        <span>${icon} ${esc(a.name)}</span><small>${fmtSize(a.size)}</small></a>`;
    }).join("")}</div>` : "";
    return `<div class="msg ${mine ? "mine" : ""} ${m.kind}" data-mid="${esc(m.id)}">
      <div class="avatar av" style="background:${mine ? "#ccc" : colorOf(mid)}">${esc(av)}${mine ? "" : faceOf(model, isWork)}</div>
      <div>
        ${mine ? "" : `<div class="who">${esc(name)}${roleBadge}</div>`}
        ${m.content ? `<div class="bubble">${esc(m.content)}</div>` : ""}
        ${attHtml}${tag}
        ${clockLabel(m.createdAt) ? `<div class="msg-time">${esc(clockLabel(m.createdAt))}</div>` : ""}
      </div>
    </div>`;
  }
  function fmtSize(n) {
    n = Number(n || 0);
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1024 / 1024).toFixed(1) + " MB";
  }
  function openImage(url) {
    const pl = $("#player");
    if (!pl) return;
    pl.hidden = false;
    pl.innerHTML = `<div class="img-view"><img src="${esc(url)}" alt="图片"><span class="img-close" id="imgClose">✕</span></div>`;
    const close = () => {
      pl.hidden = true; pl.innerHTML = "";
      document.removeEventListener("keydown", onImgKey);
    };
    const onImgKey = (e) => { if (e.key === "Escape") close(); };
    pl.querySelector(".img-view").onclick = (e) => {
      if (e.target.tagName !== "IMG") close();   // 点击背景关闭
    };
    pl.querySelector("#imgClose").onclick = (e) => { e.stopPropagation(); close(); };
    document.addEventListener("keydown", onImgKey);
  }

  function closeModal() {
    const m = $("#modal");
    if (!m) return;
    m.hidden = true;
    m.classList.add("hidden");
    m.innerHTML = "";
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制");
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); toast("已复制"); }
      catch (_) { toast("复制失败"); }
      ta.remove();
    }
  }

  function openMessageMenu(mid) {
    const m = state.messages.find(x => x.id === mid);
    if (!m) return;
    const atts = (m.meta && m.meta.attachments) || [];
    const text = m.content || atts.map(a => a.name).join("、");
    const modal = $("#modal");
    modal.hidden = false;
    modal.classList.remove("hidden");
    modal.innerHTML = `<div class="sheet">
      <h3>消息操作</h3>
      <p class="hint">${esc((text || "附件消息").slice(0, 80))}</p>
      <button class="menu-item" id="mmCopy">复制文字</button>
      <button class="menu-item" id="mmForward">转发到…</button>
      <button class="menu-item danger" id="mmDelete">删除这条消息</button>
      <button class="btn ghost" id="mmCancel" style="width:100%;margin-top:10px">取消</button>
    </div>`;
    $("#mmCancel").onclick = closeModal;
    $("#mmCopy").onclick = () => { copyText(text || ""); closeModal(); };
    $("#mmForward").onclick = () => openForwardPicker(mid);
    const doDelete = async () => {
      try {
        await api.post("/api/messages/delete", { id: mid });
        state.messages = state.messages.filter(x => x.id !== mid);
        drawMessages();
        closeModal();
        toast("已删除这条消息");
      } catch (e) { closeModal(); }
    };
    $("#mmDelete").onclick = () => {
      modal.innerHTML = `<div class="sheet">
        <h3>确认删除这条消息？</h3>
        <p class="hint">${esc((text || "附件消息").slice(0, 80))}</p>
        <p class="hint" style="color:#c04a4a">删除后无法恢复，已打开的其他页面也会同步移除。</p>
        <div class="row" style="justify-content:space-between;margin-top:12px">
          <button class="btn ghost" id="delBack">返回</button>
          <button class="btn ghost danger" id="delOk">确认删除</button>
        </div>
      </div>`;
      $("#delBack").onclick = () => openMessageMenu(mid);
      $("#delOk").onclick = doDelete;
    };
  }

  function messageAuthor(m) {
    if (m.role === "user") return "我";
    const model = modelById(m.authorId || "");
    const work = state.currentChatType === "roundtable";
    return (work ? workNameOf(model) : (model && model.name)) || m.authorName || "成员";
  }

  function openChatSearch(chat) {
    const modal = $("#modal");
    modal.hidden = false;
    modal.classList.remove("hidden");
    modal.innerHTML = `<div class="sheet">
      <h3>搜索消息</h3>
      <p class="hint">在当前会话的已加载消息中查找，点击结果可定位。</p>
      <input id="csInput" class="input" placeholder="输入关键词">
      <div class="search-list" id="csList"><p class="hint">输入关键词后会列出匹配消息</p></div>
      <button class="btn ghost" id="csClose" style="width:100%;margin-top:10px">关闭</button>
    </div>`;
    const input = $("#csInput");
    const render = () => {
      const q = input.value.trim().toLowerCase();
      if (!q) {
        $("#csList").innerHTML = '<p class="hint">输入关键词后会列出匹配消息</p>';
        return;
      }
      const hits = state.messages.filter(m =>
        (m.content || "").toLowerCase().includes(q) ||
        (((m.meta || {}).attachments) || []).some(a => (a.name || "").toLowerCase().includes(q)));
      $("#csList").innerHTML = hits.length ? hits.slice(0, 50).map(m => {
        const text = m.content || (((m.meta || {}).attachments) || []).map(a => a.name).join("、");
        const idx = Math.max(0, text.toLowerCase().indexOf(q) - 12);
        const snippet = (idx > 0 ? "…" : "") + text.slice(idx, idx + 70);
        return `<button class="search-item" data-mid="${esc(m.id)}">
          <b>${esc(messageAuthor(m))}</b><small>${timeLabel(m.createdAt)}</small>
          <p>${esc(snippet)}</p></button>`;
      }).join("") : '<p class="hint">没有匹配的消息</p>';
      $("#csList").querySelectorAll("[data-mid]").forEach(b => b.onclick = () => {
        closeModal();
        focusMessage(b.dataset.mid);
      });
    };
    input.oninput = render;
    $("#csClose").onclick = closeModal;
    input.focus();
  }

  function focusMessage(mid) {
    const node = document.querySelector(`.msg[data-mid="${mid}"]`);
    if (!node) { toast("这条消息不在当前已加载范围"); return; }
    node.scrollIntoView({ behavior: "smooth", block: "center" });
    node.classList.add("flash");
    setTimeout(() => node.classList.remove("flash"), 1600);
  }

  function exportChat(chat) {
    const lines = [
      `# ${chat.title || "暖屿会话"}`,
      "",
      `- 导出时间：${new Date().toLocaleString()}`,
      `- 消息数：${state.messages.length}`,
      `- 说明：每条消息附带落库时的 SHA-256 校验和，可用于核对是否被改动。`,
      "",
    ];
    state.messages.forEach(m => {
      lines.push(`## ${messageAuthor(m)} · ${timeLabel(m.createdAt)}`);
      lines.push("");
      if (m.content) lines.push(m.content, "");
      const atts = (m.meta && m.meta.attachments) || [];
      atts.forEach(a => lines.push(`- 附件（${a.kind}，${fmtSize(a.size)}）：${a.name} ${location.origin}${a.url}`));
      if (atts.length) lines.push("");
      if (m.checksum) lines.push(`> SHA-256: ${m.checksum}`, "");
    });
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(chat.title || "暖屿会话").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast("已导出 Markdown");
  }

  function openForwardPicker(mid) {
    const modal = $("#modal");
    modal.hidden = false;
    modal.classList.remove("hidden");
    modal.innerHTML = `<div class="sheet">
      <h3>转发到</h3>
      ${state.chats.length ? state.chats.map(c =>
        `<button class="menu-item" data-cid="${esc(c.id)}">${esc(c.title)}</button>`).join("")
        : '<p class="hint">还没有可转发的会话</p>'}
      <button class="btn ghost" id="fwCancel" style="width:100%;margin-top:10px">取消</button>
    </div>`;
    $("#fwCancel").onclick = closeModal;
    modal.querySelectorAll("[data-cid]").forEach(b => b.onclick = async () => {
      try {
        await api.post("/api/messages/forward", { id: mid, chatId: b.dataset.cid });
        closeModal();
        toast("已转发");
      } catch (e) { closeModal(); }
    });
  }
  function appendMessage(m) {
    if (!m || !m.id) return;
    if (state.messages.some(x => x.id === m.id)) return;  // SSE 补发时不重复渲染
    state.messages.push(m);
    const box = $("#msgs");
    if (!box) return;
    const tpl = document.createElement("template");
    tpl.innerHTML = bubbleHtml(m);
    box.appendChild(tpl.content.firstElementChild);
    box.scrollTop = box.scrollHeight;
  }

  const EMOJIS = ["😀", "😄", "😊", "🥰", "😘", "😴", "🤔", "😂", "😭", "🥺",
    "😅", "👍", "🙏", "✨", "🌙", "🌊", "🍊", "☕", "❤️", "🎉"];

  function readFileData(f) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error("读取文件失败"));
      fr.readAsDataURL(f);
    });
  }

  function renderAttachBar() {
    const bar = $("#attachBar");
    if (!bar) return;
    bar.hidden = !state.pendingAttachments.length;
    bar.innerHTML = state.pendingAttachments.map((a, i) =>
      `<span class="att-chip">${a.kind === "image" ? "🖼" : a.kind === "video" ? "🎬" : "📄"}
        ${esc(a.name)}<b data-i="${i}">✕</b></span>`).join("");
    bar.querySelectorAll("b").forEach(b => b.onclick = () => {
      state.pendingAttachments.splice(Number(b.dataset.i), 1);
      renderAttachBar();
    });
  }

  // 文件上传统一入口：选择 / 粘贴 / 拖拽都走这里
  async function addPendingFile(f) {
    if (!f) return;
    if (f.size > 8 * 1024 * 1024) { toast("文件不能超过 8MB"); return; }
    toast("正在上传 " + f.name, 1200);
    try {
      const data = await readFileData(f);
      const r = await api.post("/api/uploads", { name: f.name, data });
      state.pendingAttachments.push(r);
      renderAttachBar();
    } catch (e) { toast("上传失败，请重试"); }
  }

  function bindComposer() {
    const ta = $("#input"), send = $("#sendBtn"), mic = $("#micBtn");
    send.onclick = () => sendCurrent();
    ta.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendCurrent(); }
    });
    mic.onclick = toggleVoice;

    const file = $("#attachFile");
    $("#attachBtn").onclick = () => file.click();
    file.onchange = () => {
      const f = file.files && file.files[0];
      file.value = "";
      addPendingFile(f);
    };

    // 输入框自适应高度
    const autoSize = () => {
      ta.style.height = "auto";
      ta.style.height = Math.min(ta.scrollHeight, 104) + "px";
    };
    ta.addEventListener("input", autoSize);

    // 粘贴图片 / 文件直接上传
    ta.addEventListener("paste", e => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const it of items) {
        if (it.kind === "file") {
          const f = it.getAsFile();
          if (f) { e.preventDefault(); addPendingFile(f); break; }
        }
      }
    });

    const panel = $("#emojiPanel");
    panel.innerHTML = EMOJIS.map(e => `<button type="button">${e}</button>`).join("");
    $("#emojiBtn").onclick = () => { panel.hidden = !panel.hidden; };
    panel.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      ta.value += b.textContent;
      ta.focus();
      panel.hidden = true;
    };

    $("#msgs").onclick = (e) => {
      if (e.target.closest("a")) return;  // 附件链接直接下载 / 打开
      const img = e.target.closest(".msg-img");
      if (img) { openImage(img.dataset.url); return; }
      const node = e.target.closest(".msg[data-mid]");
      if (node) openMessageMenu(node.dataset.mid);
    };

    // 拖拽文件到聊天页直接上传（桌面端体验）
    const page = view().querySelector(".chat-page");
    if (page) {
      page.addEventListener("dragover", e => {
        e.preventDefault();
        if (!page.classList.contains("drag-over")) page.classList.add("drag-over");
      });
      page.addEventListener("dragleave", e => {
        if (e.target === page) page.classList.remove("drag-over");
      });
      page.addEventListener("drop", e => {
        e.preventDefault();
        page.classList.remove("drag-over");
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) addPendingFile(f);
      });
    }
  }

  async function sendCurrent() {
    const ta = $("#input");
    const content = ta.value.trim();
    const attachments = state.pendingAttachments.slice();
    if ((!content && !attachments.length) || !state.currentChatId) return;
    const payload = { content, mentions: getMentions(), attachments };
    const btn = $("#sendBtn");
    if (btn) { btn.disabled = true; btn.textContent = state.activeTask ? "送出…" : "发送中…"; }
    try {
      if (state.activeTask) {
        await api.post(`/api/chats/${state.currentChatId}/interrupt`, payload);
      } else {
        await api.post(`/api/chats/${state.currentChatId}/messages`, payload);
      }
    } catch (e) {
      if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = "发送"; }
      return;
    }
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = "发送"; }
    ta.value = "";
    state.pendingAttachments = [];
    renderAttachBar();
    $("#emojiPanel").hidden = true;
  }
  function getMentions() {
    // 默认@全员：取当前会话成员
    const chat = state.chats.find(c => c.id === state.currentChatId);
    return chat && chat.memberIds ? chat.memberIds.slice(0, 3) : (state.models.slice(0, 3).map(m => m.id));
  }
  async function cancelCurrent() {
    if (!state.currentChatId) return;
    try { await api.post(`/api/chats/${state.currentChatId}/cancel`, {}); toast("已取消生成"); }
    catch (e) {}
  }

  // ---------- SSE（断线退避重连 + 事件游标） ----------
  function setNetBar(show, text) {
    let bar = $("#netbar");
    if (!show) {
      if (bar) bar.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "netbar";
      bar.className = "netbar";
      document.body.appendChild(bar);
    }
    bar.textContent = text || "与海岛的连接断开，正在重连…";
  }

  function openSSE() {
    if (state.es) { state.es.close(); state.es = null; }
    clearTimeout(state.sseTimer); state.sseTimer = null;
    if (!state.currentChatId) return;
    const chatId = state.currentChatId;
    const url = `/api/events?chatId=${chatId}&after=${state.lastEventId}` +
      (state.token ? "&token=" + encodeURIComponent(state.token) : "");
    const es = new EventSource(url);
    state.es = es;
    es.onopen = () => { state.sseRetry = 0; setNetBar(false); };
    es.onmessage = (ev) => {
      let obj; try { obj = JSON.parse(ev.data); } catch (_) { return; }
      if (obj.id) state.lastEventId = Math.max(state.lastEventId, obj.id);
      if (obj.type === "message.created" && obj.data && obj.data.chatId === state.currentChatId) {
        appendMessage(obj.data);
      } else if (obj.type === "message.deleted" && obj.data && obj.data.chatId === state.currentChatId) {
        state.messages = state.messages.filter(x => x.id !== obj.data.id);
        drawMessages();
      } else if (obj.type === "task.updated" && obj.data) {
        state.activeTask = (obj.data.status === "completed" || obj.data.status === "failed" || obj.data.status === "cancelled") ? null : obj.data;
        updateTaskUI();
      } else if (obj.type === "chat.deleted" && obj.data && obj.data.id === state.currentChatId) {
        toast("这个会话已被删除");
        state.currentChatId = null;
        location.hash = "#/";
      }
    };
    es.onerror = () => {
      if (state.es !== es) return;
      es.close();
      state.es = null;
      if (state.currentChatId !== chatId) return;
      setNetBar(true);
      // 1s,2s,4s… 最多 15s；重连时带上最后事件游标，补齐断线期间的消息
      const delay = Math.min(15000, 1000 * Math.pow(2, state.sseRetry++));
      state.sseTimer = setTimeout(openSSE, delay);
    };
  }
  function updateTaskUI() {
    const typing = $("#typing");
    if (!typing) return;
    typing.hidden = !state.activeTask;
    if (state.activeTask) typing.textContent = "正在生成…";
    const btn = topbar().querySelector("#cancelBtn");
    if (btn) btn.hidden = !state.activeTask;
  }

  // ---------- 语音输入：优先浏览器语音识别，不支持时退回录音占位 ----------
  let speech = null, speechBase = "";

  function speechFactory() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function stopSpeechUI() {
    speech = null;
    const btn = $("#micBtn");
    if (btn) { btn.classList.remove("recording"); btn.textContent = "🎤"; }
  }

  function toggleVoice() {
    const SR = speechFactory();
    if (!SR) { toggleRecord(); return; }   // 旧浏览器 / 非安全上下文：走录音占位
    if (speech) { try { speech.stop(); } catch (_) {} return; }
    const rec = new SR();
    speech = rec;
    rec.lang = "zh-CN";
    rec.interimResults = true;
    rec.continuous = false;
    const input = $("#input");
    const btn = $("#micBtn");
    speechBase = input && input.value ? input.value + " " : "";
    if (btn) { btn.classList.add("recording"); btn.textContent = "⏹"; }
    rec.onresult = (e) => {
      let text = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        text += e.results[i][0].transcript;
      }
      if (input) input.value = (speechBase + text).slice(0, 1000);
    };
    rec.onerror = (e) => {
      stopSpeechUI();
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        toast("麦克风被拒绝，可在浏览器设置中允许");
      } else if (e.error !== "aborted" && e.error !== "no-speech") {
        toast("语音识别不可用，已切换为录音占位");
      }
    };
    rec.onend = () => stopSpeechUI();
    try {
      rec.start();
      toast("正在听，再点一次结束");
    } catch (e) {
      stopSpeechUI();
      toggleRecord();
    }
  }

  // ---------- 语音录制（识别不可用时的兜底） ----------
  let recorder = null, recChunks = [], recStream = null;
  async function toggleRecord() {
    const btn = $("#micBtn");
    if (recorder && recorder.state === "recording") {
      recorder.stop(); return;
    }
    if (!navigator.mediaDevices || !window.MediaRecorder) { toast("当前环境不支持录音"); return; }
    try {
      recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recChunks = [];
      recorder = new MediaRecorder(recStream);
      recorder.ondataavailable = e => { if (e.data.size) recChunks.push(e.data); };
      recorder.onstop = () => {
        // 释放轨道
        recStream.getTracks().forEach(t => t.stop()); recStream = null;
        const blob = new Blob(recChunks, { type: "audio/webm" });
        const url = URL.createObjectURL(blob);
        confirmVoice(url, blob.size);
      };
      recorder.start();
      btn.classList.add("recording"); btn.textContent = "⏹";
      toast("正在录音，再点停止");
    } catch (e) { toast("无法访问麦克风：" + e.message); }
  }
  function confirmVoice(url, size) {
    const m = $("#modal"); m.hidden = false; m.classList.remove("hidden");
    m.innerHTML = `<div class="sheet">
      <h3>语音消息</h3>
      <p class="hint">暖屿暂未接入语音识别，将以「语音消息」占位发送（${(size/1024).toFixed(1)} KB）。音频仅在本机预览，不会上传。</p>
      <audio controls src="${url}" style="width:100%"></audio>
      <div class="row" style="justify-content:flex-end;gap:10px">
        <button class="btn ghost" id="vCancel">丢弃</button>
        <button class="btn" id="vSend">发送占位</button>
      </div></div>`;
    const close = () => { m.hidden = true; m.classList.add("hidden"); URL.revokeObjectURL(url);
      const b = $("#micBtn"); if (b) { b.classList.remove("recording"); b.textContent = "🎤"; } };
    $("#vCancel").onclick = close;
    $("#vSend").onclick = async () => {
      close();
      if (!state.currentChatId) return;
      try {
        await api.post(`/api/chats/${state.currentChatId}/messages`,
          { content: "🎤 语音消息（暂未转写）", mentions: getMentions() });
      } catch (e) {}
    };
  }

  // ---------- 岛民名册 ----------
  async function renderContacts() {
    clearPolls();
    renderTop("岛民名册", { right: topRight(worldClockChip(state.islandClock)
      + `<span id="atlasEntry" class="tb-link" title="小岛导览">🗺 地图</span>`) });
    renderTabbar("#/contacts");
    if (!state.models.length) await loadModels();
    view().innerHTML = `<div class="islander-hero">
        <div class="hint">点一位岛民看看 TA 此刻在哪、在做什么；也可以约一场一对一的海边散步。</div>
        <button class="btn is-add" id="islanderAdd">＋ 添加岛民</button>
      </div>
      <div class="islander-grid" id="islanderGrid"><div class="empty">正在唤醒岛民…</div></div>
      <div class="info-block">人格与姓名只用于一对一私聊；圆桌工作身份来自真实模型与职责配置。点卡片右上角 ✕ 可删除岛民。</div>`;
    const drawGrid = () => {
      const grid = $("#islanderGrid");
      if (!grid) return;
      if (!state.models.length) {
        grid.innerHTML = stateHtml("", "🐚", "海岛上还没有岛民<br>添一位上来，让小岛热闹起来", "＋ 添加岛民", "gridAdd");
        bindStateAct("gridAdd", openAddIslander);
        return;
      }
      grid.innerHTML = state.models.map(m => {
        const s = stateOf(m.id);
        const loc = s && s.locationName ? esc(s.locationName) : "小岛某处";
        const act = s && s.activity ? esc(s.activity) : "正在安顿…";
        return `<button class="islander" data-id="${esc(m.id)}">
          <span class="is-del" data-del="${esc(m.id)}" title="删除岛民">✕</span>
          <span class="is-avatar" style="background:${colorOf(m.id)}">${esc(avatarOf(m.name))}${faceOf(m, false)}</span>
          <span class="is-name">${esc(m.name)}</span>
          <span class="is-work">${esc(workNameOf(m))} · ${esc(workRoleOf(m))}</span>
          <span class="is-loc">📍 ${loc}</span>
          <span class="is-act">${act}</span>
          ${miniStatsHtml(s)}
          <span class="is-badge ${m.isConfigured ? "real" : ""}">${m.isConfigured ? "真实" : "演示"}</span>
        </button>`;
      }).join("");
      grid.querySelectorAll(".islander").forEach(el =>
        el.onclick = (e) => { if (e.target.closest(".is-del")) return; location.hash = "#/islander/" + el.dataset.id; });
      grid.querySelectorAll(".is-del").forEach(el =>
        el.onclick = (e) => { e.stopPropagation(); deleteIslander(el.dataset.del); });
    };
    const refresh = async () => {
      await loadIslandStates();
      const chip = topbar().querySelector(".world-clock");
      if (chip && state.islandClock) chip.outerHTML = worldClockChip(state.islandClock);
      drawGrid();
    };
    $("#islanderAdd").onclick = openAddIslander;
    const ae = $("#atlasEntry"); if (ae) ae.onclick = () => { location.hash = "#/atlas"; };
    drawGrid();
    await refresh();
    addPoll(refresh, 45000);
  }

  // 删除岛民：从名册与圆桌成员移除，历史聊天保留
  async function deleteIslander(mid) {
    const m = modelById(mid);
    if (!m) return;
    const modal = $("#modal");
    modal.hidden = false; modal.classList.remove("hidden");
    modal.innerHTML = `<div class="sheet">
      <h3>删除岛民「${esc(m.name)}」？</h3>
      <p class="hint">会从名册与圆桌成员中移除，历史聊天记录仍会保留。此操作不可撤销。</p>
      <div class="row" style="justify-content:space-between;margin-top:12px">
        <button class="btn ghost" id="delBack">返回</button>
        <button class="btn ghost danger" id="delOk">确认删除</button>
      </div>
    </div>`;
    $("#delBack").onclick = closeModal;
    $("#delOk").onclick = async () => {
      const btn = $("#delOk"); btn.disabled = true;
      try {
        await api.post("/api/admin/models/delete", { id: mid });
        state.models = state.models.filter(x => x.id !== mid);
        closeModal();
        toast("已删除岛民：" + m.name);
        renderContacts();
      } catch (e) { btn.disabled = false; }
    };
  }

  // 添加岛民：写入服务端配置，立即出现在名册里
  async function openAddIslander() {
    const modal = $("#modal");
    modal.hidden = false; modal.classList.remove("hidden");
    modal.innerHTML = `<div class="sheet add-sheet"><h3>添加岛民</h3><p class="hint">正在读取供应商…</p></div>`;
    let list = [];
    try {
      list = (await api.get("/api/providers")).providers || [];
    } catch (_) {}
    if (!list.length) { toast("读取供应商失败，请稍后再试"); closeModal(); return; }
    const opts = list.map(p => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join("");
    modal.innerHTML = `<div class="sheet add-sheet">
      <h3>添加岛民</h3>
      <p class="hint">保存后会立即加入名册；API Key 只留在服务端，不会显示在页面上。</p>
      <label class="fld">名称<input id="adName" class="input" maxlength="20" placeholder="如：小岛"></label>
      <label class="fld">供应商<select id="adProvider" class="input">${opts}</select></label>
      <label class="fld">模型 ID<input id="adModel" class="input" placeholder="留空用供应商默认"></label>
      <label class="fld">API Key<input id="adKey" class="input" type="password" placeholder="仅保存在服务端"></label>
      <div class="fld-row">
        <label class="fld">工作身份<input id="adWork" class="input" placeholder="如 gpt-4o-mini"></label>
        <label class="fld">职责<input id="adRole" class="input" placeholder="如 逻辑分析"></label>
      </div>
      <label class="fld">私聊人格<input id="adPersona" class="input" placeholder="一句话描述性格"></label>
      <div class="fld-row">
        <label class="fld">私聊头像
          <span class="up-line">
            <button type="button" class="btn ghost up-pick" id="adAvatarPick">选择图片</button>
            <img id="adAvatarPrev" class="up-prev" alt="" hidden>
          </span>
          <span class="up-note" id="adAvatarNote">未选择</span>
          <input id="adAvatarFile" type="file" accept="image/png,image/jpeg,image/webp" hidden>
        </label>
        <label class="fld">工作头像
          <span class="up-line">
            <button type="button" class="btn ghost up-pick" id="adWorkAvatarPick">选择图片</button>
            <img id="adWorkAvatarPrev" class="up-prev work" alt="" hidden>
          </span>
          <span class="up-note" id="adWorkAvatarNote">未选择</span>
          <input id="adWorkAvatarFile" type="file" accept="image/png,image/jpeg,image/webp" hidden>
        </label>
      </div>
      <span class="hint" id="adNote"></span>
      <div class="row" style="justify-content:flex-end;gap:10px;margin-top:14px">
        <button class="btn ghost" id="adCancel">取消</button>
        <button class="btn" id="adSave">添加</button>
      </div>
    </div>`;
    $("#adCancel").onclick = closeModal;

    const sel = $("#adProvider");
    const keyInput = $("#adKey");
    const modelInput = $("#adModel");
    const syncProvider = () => {
      const p = list.find(x => x.id === sel.value) || {};
      const isMock = p.id === "mock";
      keyInput.disabled = isMock;
      keyInput.placeholder = isMock ? "演示成员无需 Key" : (p.key_hint || "仅保存在服务端");
      modelInput.placeholder = p.default_model ? "默认 " + p.default_model : "留空用供应商默认";
      $("#adNote").textContent = p.note || "";
    };
    sel.onchange = syncProvider;
    sel.value = "mock";
    syncProvider();

    const bindPick = (btnId, inputId, prevId, noteId) => {
      $(btnId).onclick = () => $(inputId).click();
      $(inputId).onchange = () => {
        const input = $(inputId);
        const f = input.files && input.files[0];
        const img = $(prevId);
        if (!f) { img.hidden = true; $(noteId).textContent = "未选择"; return; }
        if (!/^image\/(png|jpeg|webp)$/.test(f.type)) {
          toast("仅支持 PNG / JPG / WEBP 图片"); input.value = ""; img.hidden = true; return;
        }
        if (f.size > 2 * 1024 * 1024) {
          toast("图片不能超过 2MB"); input.value = ""; img.hidden = true; return;
        }
        $(noteId).textContent = f.name;
        img.src = URL.createObjectURL(f);
        img.hidden = false;
      };
    };
    bindPick("#adAvatarPick", "#adAvatarFile", "#adAvatarPrev", "#adAvatarNote");
    bindPick("#adWorkAvatarPick", "#adWorkAvatarFile", "#adWorkAvatarPrev", "#adWorkAvatarNote");

    const uploadPick = async (inputId) => {
      const f = $(inputId).files && $(inputId).files[0];
      if (!f) return "";
      const data = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(new Error("读取图片失败"));
        fr.readAsDataURL(f);
      });
      const r = await api.post("/api/admin/avatar", { data });
      return r.url || "";
    };

    $("#adSave").onclick = async () => {
      const name = $("#adName").value.trim();
      if (!name) { toast("请填写岛民名称"); return; }
      const provider = sel.value;
      if (provider !== "mock" && !keyInput.value.trim()) { toast("该供应商需要 API Key"); return; }
      const btn = $("#adSave");
      btn.disabled = true; btn.textContent = "添加中…";
      try {
        const avatar = await uploadPick("#adAvatarFile");
        const workAvatar = await uploadPick("#adWorkAvatarFile");
        await api.post("/api/admin/models", {
          name,
          provider,
          api_key: keyInput.value.trim(),
          model: modelInput.value.trim(),
          work_name: $("#adWork").value.trim(),
          role: $("#adRole").value.trim(),
          persona: $("#adPersona").value.trim(),
          avatar,
          work_avatar: workAvatar,
        });
        closeModal();
        await loadModels();
        toast("已添加岛民：" + name);
        renderContacts();
      } catch (e) {
        /* toast 已由 api 层提示 */
      } finally {
        btn.disabled = false;
      }
    };
  }
  async function openDirect(mid) {
    // 已有同成员单聊则进入，否则创建
    let chat = state.chats.find(c => isDirectChat(c) && c.memberIds && c.memberIds[0] === mid);
    if (!chat) {
      try {
        const r = await api.post("/api/chats", { title: (modelById(mid) || {}).name || "私聊", memberIds: [mid], scopeId: "direct_" + mid, type: "direct" });
        chat = r.chat;
        state.chats.push(chat);
      } catch (e) { return; }
    }
    location.hash = "#/chat/" + chat.id;
  }

  // ---------- 潮汐：动态流 ----------
  const TIDE_QUOTES = [
    "潮水会带走一些，也会带来新的。",
    "把心事说给海听，它会替你保密。",
    "慢慢来，海浪也不是一次就成型的。",
    "今天的风，刚好适合重新开始。",
    "日落不是结束，是海在换一盏灯。",
    "有些话不必急着回答，海会慢慢想。",
    "留一盏灯，等晚归的船。",
  ];

  async function renderDiscover() {
    renderTop("潮汐", { right: topRight(worldClockChip(state.islandClock)) });
    renderTabbar("#/discover");
    if (!state.models.length) await loadModels();
    const quote = TIDE_QUOTES[new Date().getDate() % TIDE_QUOTES.length];
    view().innerHTML = `<div class="tide-hero">
        <div class="th-greet">${esc(greeting())}，岛民</div>
        <div class="th-note">${esc(seaNote())}</div>
        <div class="tide-stats">
          <div class="ts"><b id="statIslanders">${state.models.length}</b><span>岛民</span></div>
          <div class="ts"><b id="statMoments">—</b><span>动态</span></div>
          <div class="ts"><b id="statDiary">—</b><span>日记</span></div>
        </div>
        <div class="tide-quote">「${esc(quote)}」</div>
      </div>
      <div class="tide-tiles">
        <div class="tide-tile t1" data-h="#/compose"><span class="tt-ic">🍵</span><span class="tt-name">发起圆桌</span><span class="tt-sub">和他们聊聊</span></div>
        <div class="tide-tile t2" data-h="#/diary"><span class="tt-ic">📖</span><span class="tt-name">写日记</span><span class="tt-sub">记下今天</span></div>
        <div class="tide-tile t3" data-h="#/mood"><span class="tt-ic">🌤</span><span class="tt-name">记心情</span><span class="tt-sub">此刻感受</span></div>
        <div class="tide-tile t4" data-h="#/video"><span class="tt-ic">🎬</span><span class="tt-name">视频潮汐</span><span class="tt-sub">B站 · 抖音</span></div>
        <div class="tide-tile t5" data-h="#/postcards"><span class="tt-ic">✉️</span><span class="tt-name">明信片墙</span><span class="tt-sub">小岛来信</span></div>
      </div>
      <div class="tide-section-head">
        <span class="tide-section-label">潮汐动态</span>
        <button class="tide-refresh" id="tideRefresh" title="刷新">↻</button>
      </div>
      <div class="filter-chips" id="tideFilters">
        <button class="chip active" data-f="all">全部</button>
        <button class="chip" data-f="summary">圆桌小结</button>
        <button class="chip" data-f="diary">日记</button>
        <button class="chip" data-f="postcard">明信片</button>
      </div>
      <div id="momentList"><div class="empty">正在听潮…</div></div>`;
    view().querySelectorAll(".tide-tile").forEach(el => el.onclick = () => { location.hash = el.dataset.h; });

    let items = [];
    let filter = "all";
    const list = $("#momentList");

    const draw = () => {
      const shown = items.filter(it => filter === "all" || it.kind === filter);
      if (!shown.length) {
        if (items.length) {
          list.innerHTML = stateHtml("", "🫧", "这一栏今天很安静，<br>换个筛选看看别的潮水。", "看全部", "tideAll");
          bindStateAct("tideAll", () => {
            filter = "all";
            $("#tideFilters").querySelectorAll(".chip")
              .forEach(x => x.classList.toggle("active", x.dataset.f === "all"));
            draw();
          });
        } else {
          list.innerHTML = stateHtml("", "🌊", "还没有动态<br>发起一场圆桌生成小结，或去写两句日记", "写日记", "tideDiary");
          bindStateAct("tideDiary", () => { location.hash = "#/diary"; });
        }
        return;
      }
      // 长列表只铺最近 60 条，剩下的去对应页面看
      const LIMIT = 60;
      const cut = shown.slice(0, LIMIT);
      const note = shown.length > LIMIT
        ? `<div class="list-note">先铺最近 ${LIMIT} 条，更多来信可以去「明信片墙」</div>`
        : "";
      list.innerHTML = note + cut.map(it => {
        if (it.kind === "postcard") {
          return `<div class="tide-postcard" data-pc="${esc(it.id)}">
            <div class="tp-head"><div class="avatar" style="background:${colorOf(it.who)};position:relative">${esc(avatarOf(it.who))}${it.avatar ? `<img style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover" src="${esc(it.avatar)}" alt="" loading="lazy" onerror="${AV_FAIL}">` : ""}</div>
              <div style="min-width:0"><div style="font-weight:600">${esc(it.who)}</div><div class="hint">${esc(it.t || "")}</div></div></div>
            ${it.image ? `<img class="tp-img" src="${esc(it.image)}" alt="" loading="lazy" onerror="${IMG_FAIL}">` : ""}
            <div class="tp-msg">${esc(it.body)}</div>
            <div class="tp-foot"><span>📍 ${esc(it.loc || "小岛")}</span><span class="diary-tag">明信片</span></div>
          </div>`;
        }
        return `<div class="moment"><div class="head"><div class="avatar" style="background:${colorOf(it.who)}">${esc(avatarOf(it.who))}</div>
         <div style="min-width:0"><div style="font-weight:600">${esc(it.who)}</div><div class="hint">${esc(it.t || "")}</div></div></div>
         <div class="body">${esc(it.body)}</div>
         <div style="margin-top:8px"><span class="diary-tag">${esc(it.tag)}</span></div></div>`;
      }).join("");
      list.querySelectorAll(".tide-postcard").forEach(el => el.onclick = () => {
        const rawList = items.filter(x => x.kind === "postcard").map(x => x.raw).filter(Boolean);
        openPostcardLightbox(el.dataset.pc, rawList);
      });
    };

    const load = async () => {
      const btn = $("#tideRefresh");
      if (btn) btn.classList.add("busy");
      list.innerHTML = `<div class="empty">正在听潮…</div>`;
      items = [];
      let diaryCount = 0;
      let outerOk = true;
      try {
        const data = await api.get("/api/chats");
        // 只翻最近 12 场圆桌，避免一次性打几百个请求
        for (const c of (data.chats || []).slice(0, 12)) {
          try {
            const md = await api.get(`/api/chats/${c.id}/messages`);
            (md.messages || []).filter(m => m.kind === "summary").forEach(m => {
              items.push({ kind: "summary", t: timeLabel(m.createdAt), who: c.title, body: m.content, tag: "圆桌小结" });
            });
          } catch (_) {}
        }
        try {
          const mem = await api.get("/api/memories?scopeId=diary&q=");
          (mem.memories || []).forEach(x => {
            items.push({ kind: "diary", t: timeLabel(x.created_at || x.createdAt), who: "我的日记", body: x.content, tag: "日记" });
            diaryCount++;
          });
        } catch (_) {}
        try {
          const pcs = await api.get("/api/postcards?limit=8");
          (pcs.postcards || []).forEach(p => {
            items.push({ kind: "postcard", id: p.id, t: timeLabel(p.ts), who: p.modelName, body: p.message, tag: "明信片", loc: p.locationName, image: p.image, avatar: p.avatar, raw: p });
          });
        } catch (_) {}
        await loadIslandStates();
      } catch (e) { outerOk = false; }
      if (btn) btn.classList.remove("busy");
      if (!outerOk) {
        list.innerHTML = stateHtml("err", "🌧", "潮水这一会儿没送来信，<br>稍后再听一次吧。", "重新听潮", "tideRetry");
        bindStateAct("tideRetry", () => load());
        return;
      }
      items.sort((a, b) => (b.t || "").localeCompare(a.t || ""));
      const sm = $("#statMoments"); if (sm) sm.textContent = items.length;
      const sd = $("#statDiary"); if (sd) sd.textContent = diaryCount;
      const chip = topbar().querySelector(".world-clock");
      if (chip && state.islandClock) chip.outerHTML = worldClockChip(state.islandClock);
      draw();
    };

    $("#tideFilters").querySelectorAll(".chip").forEach(c => c.onclick = () => {
      filter = c.dataset.f;
      $("#tideFilters").querySelectorAll(".chip").forEach(x => x.classList.toggle("active", x === c));
      draw();
    });
    $("#tideRefresh").onclick = load;
    load();
  }

  function closeModal() {
    const m = $("#modal");
    m.hidden = true; m.classList.add("hidden"); m.innerHTML = ""; m.onclick = null;
  }

  // ---------- 视频 ----------
  // 播放器调度：同一时刻只允许一处在播，滚出视口就卸载，避免多路同时出声
  let videoIO = null;                 // 可见性观察器
  let videoCards = [];                // 当前列表里可内嵌的卡片
  let videoActive = -1;               // 正在播的卡片下标
  let videoDwell = null;              // 起播防抖句柄
  let videoItemsRef = [];             // 原始条目，供历史上报
  const videoPlayedOnce = new Set();  // 本轮已自动起播过的视频
  const videoHistorySent = new Set(); // 本轮已记过历史的视频

  function stopVideoFeeds() {
    if (videoIO) { videoIO.disconnect(); videoIO = null; }
    clearTimeout(videoDwell); videoDwell = null;
    videoCards.forEach(c => {
      clearTimeout(c._hTimer);
      const f = c.querySelector("iframe.vframe");
      if (f && f.getAttribute("src")) f.src = "about:blank";
    });
    videoCards = []; videoActive = -1;
  }

  // 把 autoplay 参数写进内嵌地址（用 URL 解析，不依赖字符串替换）
  function embedUrlWith(url, autoplay) {
    try {
      const u = new URL(url, location.href);
      u.searchParams.set("autoplay", autoplay ? "1" : "0");
      return u.toString();
    } catch (e) { return url; }
  }

  // 切「自动播放」总开关时，把当前在播的那条就地按新设置处理
  function refreshVideoAutoplay() {
    if (!(state.appearance && state.appearance.autoplay === false)) return;
    const card = videoCards[videoActive];
    if (!card) return;
    const f = card.querySelector("iframe.vframe");
    if (f) f.src = embedUrlWith(card.dataset.embed, false);
  }

  function initVideoFeed(items) {
    stopVideoFeeds();
    videoItemsRef = items || [];
    const feed = $("#vfeed");
    if (!feed) return;
    videoCards = Array.from(feed.querySelectorAll(".video-card")).filter(c => c.dataset.embed);
    if (!videoCards.length) return;
    const frameOf = (card) => card.querySelector("iframe.vframe");

    const pauseCard = (card) => {
      const f = frameOf(card);
      if (!f) return;
      clearTimeout(card._hTimer);
      const src = f.getAttribute("src");
      if (src && src !== "about:blank") f.src = "about:blank";
    };
    const playCard = (card) => {
      const f = frameOf(card);
      if (!f) return;
      const key = card.dataset.key || "";
      // 总开关关掉时永不自动播；开着时每个视频本轮只在第一次露面自动起播
      const autoOn = !(state.appearance && state.appearance.autoplay === false);
      const auto = autoOn && !videoPlayedOnce.has(key);
      const url = embedUrlWith(card.dataset.embed, auto);
      if (f.getAttribute("src") !== url) f.src = url;
      if (auto) videoPlayedOnce.add(key);
      // 停留 2 秒才算看过，快速划过不写历史
      if (!videoHistorySent.has(key)) {
        clearTimeout(card._hTimer);
        card._hTimer = setTimeout(() => {
          videoHistorySent.add(key);
          const it = videoItemsRef[Number(card.dataset.idx)];
          if (!it || !it.title) return;
          api.post("/api/video/history", {
            platform: it.platform || "", title: it.title, cover: it.cover || "",
            url: it.url || "", author: it.author || "",
          }).catch(() => {});
        }, 2000);
      }
    };

    // 老浏览器没有 IntersectionObserver：退化成「全部加载、都不自动播」
    if (typeof IntersectionObserver !== "function") {
      videoCards.forEach(c => { const f = frameOf(c); if (f) f.src = embedUrlWith(c.dataset.embed, false); });
      return;
    }

    const ratios = new Map();
    videoIO = new IntersectionObserver((entries) => {
      entries.forEach(en => ratios.set(en.target, en.intersectionRatio));
      clearTimeout(videoDwell);
      videoDwell = setTimeout(() => {
        let best = -1, bestRatio = 0;
        videoCards.forEach((c, i) => {
          const r = ratios.get(c) || 0;
          if (r > bestRatio) { bestRatio = r; best = i; }
        });
        if (bestRatio < 0.6) {          // 没有卡片占住大半屏：全部停掉
          videoCards.forEach(pauseCard);
          videoActive = -1;
          return;
        }
        if (best === videoActive) return;
        videoCards.forEach((c, i) => { if (i !== best) pauseCard(c); });
        videoActive = best;
        playCard(videoCards[best]);
      }, 400);
    }, { threshold: [0, 0.25, 0.5, 0.6, 0.75, 1] });
    videoCards.forEach(c => videoIO.observe(c));
  }

  async function renderVideo() {
    renderTop("视频", { back: true });
    hideTabbar();
    view().innerHTML = `<div class="video-page">
      <div class="video-search">
        <input id="vq" placeholder="搜索视频，留空看热门…" value="推荐">
        <select id="vplat"><option value="bilibili">B站</option><option value="douyin">抖音</option><option value="qq">QQ视频</option></select>
        <button class="btn" id="vgo" style="padding:8px 14px">搜</button>
      </div>
      <div id="vtip"></div>
      <div class="video-feed" id="vfeed"><div class="empty" style="color:#fff">加载中…</div></div>
    </div>`;
    $("#vgo").onclick = doVideoSearch;
    $("#vq").addEventListener("keydown", e => { if (e.key === "Enter") doVideoSearch(); });
    doVideoSearch();
  }
  async function doVideoSearch() {
    const q = $("#vq").value.trim() || "推荐";
    const plat = $("#vplat").value;
    const go = $("#vgo");
    if (go) { go.disabled = true; go.textContent = "…"; }
    $("#vfeed").innerHTML = `<div class="empty" style="color:#fff">搜索中…</div>`;
    $("#vtip").innerHTML = "";
    try {
      const r = await api.get(`/api/video/search?platform=${encodeURIComponent(plat)}&q=${encodeURIComponent(q)}`);
      if (r.degraded) {
        $("#vtip").innerHTML = `<div class="degraded-tip">当前平台暂未获取到公开列表，已降级为官方搜索直达，点右下角「官方页」去搜。</div>`;
      }
      // 每条补上平台信息，供站内播放与浏览记录使用
      state.videoItems = (r.items || []).map(it => Object.assign({}, it, {
        platform: r.platform, platformName: r.platformName,
      }));
      // 能内嵌的（B站官方播放器）直接把画面铺在列表里，不再需要点开二级页
      const canEmbed = (it) => !!(it.embedUrl && /player\.bilibili\.com/.test(it.embedUrl));
      // 播放器不预加载 src：由可见性决定谁加载、谁起播，保证同时只有一个在响
      $("#vfeed").innerHTML = state.videoItems.map((it, i) => {
        const play = canEmbed(it);
        const key = it.bvid || it.url || String(i);
        return `<div class="video-card" data-idx="${i}"${play
          ? ` data-embed="${esc(it.embedUrl)}" data-key="${esc(key)}"` : ""}>
          <div class="cover-wrap${play ? " has-frame" : ""}">
            ${play
              ? `${it.cover ? `<img class="cover" src="${esc(it.cover)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.display='none'">` : ""}
                 <iframe class="vframe" title="${esc(it.title)}" allowfullscreen scrolling="no"
                   frameborder="0" allow="autoplay; fullscreen; picture-in-picture"></iframe>`
              : (it.cover
                ? `<img class="cover" src="${esc(it.cover)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.display='none'">`
                : `<div class="frame-empty">${esc(it.source || "该来源")}暂不支持站内播放<br>点右下角「官方页」观看</div>`)}
          </div>
          <div class="info">
            <div class="vtitle">${esc(it.title)}</div>
            <div class="vmeta">${it.author ? esc(it.author) : ""}${it.plays ? " · " + it.plays + "播放" : ""}${it.duration ? " · " + esc(it.duration) : ""}</div>
            <div class="vfoot"><span class="source-tag">来源：${esc(it.source)}</span>
              <a class="vout" href="${esc(it.url)}" target="_blank" rel="noopener">官方页 ↗</a></div>
          </div>
        </div>`;
      }).join("") || `<div class="empty" style="color:#fff">这个关键词没有结果，换个词试试</div>`;
      initVideoFeed(state.videoItems);
    } catch (e) {
      if ($("#vfeed")) {
        $("#vfeed").innerHTML = stateHtml("err", "🌧", "视频这一会儿没搜到，<br>换个关键词或稍后再试。", "重试", "videoRetry");
        bindStateAct("videoRetry", () => doVideoSearch());
      }
    }
    if (go && document.body.contains(go)) { go.disabled = false; go.textContent = "搜"; }
  }

  // ---------- 站内播放页（不跳应用） ----------
  function openVideo(item) {
    if (!item) return;
    const p = $("#player");
    const canEmbed = !!(item.embedUrl && /player\.bilibili\.com/.test(item.embedUrl));
    p.hidden = false;
    p.innerHTML = `<div class="player-head">
        <button class="pl-back" id="plBack" aria-label="返回">‹</button>
        <div class="pl-title">${esc(item.title || "视频")}</div>
        <a class="pl-out" href="${esc(item.url)}" target="_blank" rel="noopener">官方页 ↗</a>
      </div>
      <div class="player-body">
        ${canEmbed
          ? `<div class="pl-frame"><iframe src="${esc(item.embedUrl)}" allowfullscreen scrolling="no" frameborder="0" referrerpolicy="no-referrer"></iframe></div>
             <div class="pl-note">站内内嵌官方播放器；若无法加载，可点右上角「官方页」。</div>`
          : `<div class="pl-cover">${item.cover ? `<img src="${esc(item.cover)}" referrerpolicy="no-referrer" alt="">` : ""}
               <div class="pl-cover-mask">该来源未提供内嵌播放</div></div>
             <div class="pl-note">已在站内保留封面与信息预览；完整内容可点右上角「官方页」。</div>`}
        <div class="pl-meta">
          <div class="pl-mt">${esc(item.title || "")}</div>
          <div class="hint">${esc(item.author || "")}${item.plays ? " · " + item.plays + "播放" : ""}${item.duration ? " · " + esc(item.duration) : ""}</div>
          <div><span class="source-tag">来源：${esc(item.source || item.platformName || "")}</span></div>
        </div>
      </div>`;
    $("#plBack").onclick = closeVideo;
    // 记录浏览历史（失败不打扰）
    api.post("/api/video/history", {
      platform: item.platform || "",
      title: item.title || "",
      cover: item.cover || "",
      url: item.url || "",
      author: item.author || "",
    }).catch(() => {});
  }
  function closeVideo() { const p = $("#player"); p.hidden = true; p.innerHTML = ""; }

  // 明信片墙刷新句柄（寄信成功后调用，避免重复加轮询）
  let pcRefresh = null;

  // ---------- 岛民详情：状态卡 / 行迹时间线 / 关于你的记忆 ----------
  async function renderIslander(mid) {
    clearPolls();
    if (!state.models.length) await loadModels();
    const m = modelById(mid);
    renderTop(m ? m.name : "岛民", { back: true, right: topRight(worldClockChip(state.islandClock)) });
    hideTabbar();
    if (!m) {
      view().innerHTML = stateHtml("", "🐚", "没有找到这位岛民<br>TA 可能已经离开小岛了", "回岛民名册", "idBack");
      bindStateAct("idBack", () => { location.hash = "#/contacts"; });
      return;
    }
    view().innerHTML = `<div class="id-page">
        <div class="id-state-card" id="idState"><div class="empty">正在打听 TA 此刻在哪…</div></div>
        <div class="id-section-title">🕰 行迹</div>
        <div class="whereabouts-timeline" id="whereaboutsList"><div class="empty">正在翻找行迹…</div></div>
        <div class="id-section-title">💭 关于你的记忆</div>
        <div id="aboutMem"><div class="empty">正在翻记忆…</div></div>
      </div>`;
    const drawState = (s) => {
      const box = $("#idState"); if (!box) return;
      if (!s) { box.innerHTML = `<div class="empty">还没有状态数据，小岛才刚刚醒过来。</div>`; return; }
      box.innerHTML = `<div class="id-head">
          <span class="id-avatar" style="background:${colorOf(s.modelId)}">${esc(avatarOf(s.modelName || m.name))}${s.avatar ? `<img src="${esc(s.avatar)}" alt="" loading="lazy" onerror="${AV_FAIL}">` : ""}</span>
          <div class="id-meta">
            <div class="id-name">${esc(s.modelName || m.name)}</div>
            <div class="id-persona">${esc(s.persona || m.persona || "暖屿岛民")}</div>
          </div>
        </div>
        <div class="id-loc">📍 <b>${esc(s.locationName || "小岛某处")}</b> · ${esc(s.activity || "正在安顿…")}</div>
        <div class="id-stats">
          ${statBarHtml("心情", s.mood)}
          ${statBarHtml("体力", s.stamina)}
          ${statBarHtml("饱腹", s.satiety)}
          ${statBarHtml("清洁", s.cleanliness)}
        </div>
        <div class="coins-row"><span>鲸币</span><span class="coins">🐚 ${Number(s.coins || 0)}</span></div>
        <div class="id-actions">
          <button class="btn ghost" id="idChat">💬 聊聊</button>
          <button class="btn" id="idPostcard">✉️ 寄明信片</button>
        </div>`;
      $("#idChat").onclick = () => openDirect(mid);
      $("#idPostcard").onclick = () => openSendPostcard(mid);
    };
    const drawWhereabouts = (acts) => {
      const box = $("#whereaboutsList"); if (!box) return;
      if (!acts || !acts.length) { box.innerHTML = `<div class="empty">还没有行迹，小岛才刚刚醒过来。</div>`; return; }
      box.innerHTML = acts.map(a => `<div class="tl-item">
        <div class="tl-time">${esc(clockLabel(a.ts))}</div>
        <div class="tl-text">${esc(a.text || "")}</div>
        <div class="tl-loc">📍 ${esc(a.locationName || "")}</div>
        ${a.delta && Object.keys(a.delta).length ? `<div class="tl-delta">${deltaChipsHtml(a.delta)}</div>` : ""}
      </div>`).join("");
    };
    const drawMemories = (mems, engine) => {
      const box = $("#aboutMem"); if (!box) return;
      const badge = engine === "ccms"
        ? `<div class="mem-engine">CCMS 认知记忆 · ${mems ? mems.length : 0} 条在册</div>` : "";
      if (!mems || !mems.length) { box.innerHTML = badge + `<div class="about-empty">TA 还不太记得你，<br>去聊聊天或寄张明信片，让 TA 慢慢认识你吧。</div>`; return; }
      box.innerHTML = badge + `<div class="about-list">` + mems.slice(0, 6).map(x =>
        `<div class="about-item"><span class="about-kind">${esc(x.kind || "记忆")}</span><div>${esc(x.content || "")}</div></div>`
      ).join("") + `</div>`;
    };
    const refresh = async () => {
      try {
        const [w, mem] = await Promise.all([
          api.get(`/api/islanders/${mid}/whereabouts?limit=40`),
          api.get(`/api/islanders/${mid}/memories?limit=6`),
        ]);
        state.islandClock = w.clock || state.islandClock;
        drawState(w.state || stateOf(mid));
        drawWhereabouts(w.activities);
        drawMemories(mem.memories, mem.engine);
        const chip = topbar().querySelector(".world-clock");
        if (chip && state.islandClock) chip.outerHTML = worldClockChip(state.islandClock);
      } catch (e) {
        const box = $("#idState");
        if (box) {
          box.innerHTML = stateHtml("err", "🌧", "没读到 TA 此刻的状态，<br>信号大概被海风吹散了。", "再试一次", "idRetry");
          bindStateAct("idRetry", () => refresh());
        }
        const wl = $("#whereaboutsList");
        if (wl) wl.innerHTML = `<div class="empty">行迹也暂时读不到，晚点再来看看。</div>`;
        const am = $("#aboutMem");
        if (am) am.innerHTML = `<div class="empty">记忆也暂时读不到。</div>`;
      }
    };
    drawState(stateOf(mid));   // 先用缓存画一版
    await refresh();
    addPoll(refresh, 45000);
  }

  // ---------- 寄明信片（墙 / 详情页共用） ----------
  function openSendPostcard(prefillMid) {
    if (!state.models.length) { toast("还没有岛民"); return; }
    const modal = $("#modal");
    modal.hidden = false; modal.classList.remove("hidden");
    modal.innerHTML = `<div class="sheet">
      <h3>寄一张明信片</h3>
      <p class="send-pc-tip">写给岛上的 TA，留言会被 TA 记住，TA 也可能回寄一张。</p>
      <label class="fld">寄给谁
        <select id="pcModel" class="input">
          ${state.models.map(mm => `<option value="${esc(mm.id)}" ${mm.id === prefillMid ? "selected" : ""}>${esc(mm.name)}</option>`).join("")}
        </select>
      </label>
      <label class="fld">留言
        <textarea id="pcMsg" class="input" rows="4" maxlength="500" placeholder="写点什么寄给 TA…"></textarea>
      </label>
      <div class="row" style="justify-content:space-between;margin-top:12px">
        <button class="btn ghost" id="pcCancel">取消</button>
        <button class="btn" id="pcSend">寄出</button>
      </div>
    </div>`;
    $("#pcCancel").onclick = closeModal;
    const doSend = async () => {
      const mid = $("#pcModel").value;
      const message = $("#pcMsg").value.trim();
      if (!message) { toast("写点什么再寄吧"); return; }
      const btn = $("#pcSend"); btn.disabled = true; btn.textContent = "寄出中…";
      try {
        const r = await api.post("/api/postcards", { modelId: mid, message });
        closeModal();
        toast(r && r.reply ? "已寄出，TA 回了一张～" : "已寄出，明天记得来看回信");
        const path = (location.hash || "#/").slice(2).split("/")[0];
        if (path === "postcards" && pcRefresh) pcRefresh();
      } catch (e) { /* req 已提示 */ } finally { btn.disabled = false; btn.textContent = "寄出"; }
    };
    $("#pcSend").onclick = doSend;
    $("#pcMsg").addEventListener("keydown", e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) doSend(); });
  }

  function openPostcardLightbox(id, list) {
    const p = (list || []).find(x => x.id === id);
    if (!p) return;
    const modal = $("#modal");
    modal.hidden = false; modal.classList.remove("hidden");
    const img = p.image
      ? `<img src="${esc(p.image)}" alt="明信片" loading="lazy">`
      : `<div style="aspect-ratio:3/4;background:linear-gradient(135deg,var(--sea-foam),var(--accent),var(--sea-foam));background-size:200% 200%;animation:pcShimmer 6s ease infinite;"></div>`;
    modal.innerHTML = `<div class="postcard-lightbox">
        ${img}
        <div class="plb-body">
          <div class="postcard-loc">📍 ${esc(p.locationName || "小岛")} · ${esc(p.modelName || "")}</div>
          <div class="plb-msg">${esc(p.message || "")}</div>
          <div class="plb-meta"><span class="serial">No.${String(Number(p.serial) || 0).padStart(4, "0")}</span><span>${esc(timeLabel(p.ts))}</span></div>
        </div>
      </div>`;
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    // 标记已读（静默）
    api.get(`/api/postcards/${id}`).catch(() => {});
  }

  // ---------- 明信片墙 ----------
  async function renderPostcards() {
    clearPolls();
    renderTop("明信片墙", { back: true, right: topRight(worldClockChip(state.islandClock)
      + `<span id="pcNew" class="tb-link" title="寄一张">✉️ 寄一张</span>`) });
    hideTabbar();
    if (!state.models.length) await loadModels();
    view().innerHTML = `<div class="postcards-page">
        <div class="info-block" style="margin:12px">岛民会把小岛的日常写成明信片寄给你；你也可以回寄一张，TA 会把你的话记在心里。</div>
        <div id="imgCfg"></div>
        <div class="postcard-wall" id="pcWall"><div class="empty">正在整理邮袋…</div></div>
      </div>`;
    const pcNew = $("#pcNew"); if (pcNew) pcNew.onclick = () => openSendPostcard();
    const serialPad = n => "No." + String(Number(n) || 0).padStart(4, "0");
    const cardHtml = (p) => {
      const img = p.image
        ? `<img class="postcard-img" src="${esc(p.image)}" alt="" loading="lazy" onerror="${IMG_FAIL}">`
        : `<div class="postcard-img placeholder" aria-hidden="true"></div>`;
      const dir = p.direction === "inbound" ? "寄出" : "收到";
      return `<div class="postcard" data-id="${esc(p.id)}">
        <span class="dir-badge ${p.direction === "inbound" ? "inbound" : "outbound"}">${dir}</span>
        <span class="stamp">${esc(p.stamp || "暖屿·星港")}</span>
        ${img}
        <div class="postcard-body">
          <div class="postcard-loc">📍 ${esc(p.locationName || "小岛")} · ${esc(p.modelName || "")}</div>
          <div class="postcard-message">${esc(p.message || "")}</div>
          <div class="postcard-meta"><span class="serial">${serialPad(p.serial)}</span><span>${esc(timeLabel(p.ts))}</span></div>
        </div>
      </div>`;
    };
    let lastList = [];
    const draw = (list) => {
      const wall = $("#pcWall"); if (!wall) return;
      if (!list || !list.length) {
        wall.innerHTML = stateHtml("", "✉️", "邮袋还是空的<br>去和岛民聊聊天，或者先寄一张给 TA", "✉️ 寄一张", "pcEmptySend");
        bindStateAct("pcEmptySend", () => openSendPostcard());
        return;
      }
      // 一次最多铺 48 张，避免几百张卡片同时解码
      const cut = list.slice(0, 48);
      wall.innerHTML = cut.map(cardHtml).join("");
      wall.querySelectorAll(".postcard").forEach(el => el.onclick = () => openPostcardLightbox(el.dataset.id, lastList));
    };
    const refresh = async () => {
      const btn = $("#pcNew");
      if (btn) btn.classList.add("busy");
      try {
        const r = await api.get("/api/postcards?limit=60");
        lastList = r.postcards || [];
        draw(lastList);
      } catch (e) {
        const wall = $("#pcWall");
        if (wall) {
          wall.innerHTML = stateHtml("err", "🌧", "邮袋被海风吹散了，<br>这一会儿没能取到信。", "重新取信", "pcRetry");
          bindStateAct("pcRetry", () => refresh());
        }
      }
      if (btn) btn.classList.remove("busy");
    };
    pcRefresh = refresh;
    await refresh();
    mountImageConfigHint();
    addPoll(refresh, 45000);
  }

  // ---------- 文生图配置引导（扮演线独立配置，未配置时在明信片墙提示） ----------
  async function mountImageConfigHint() {
    const box = $("#imgCfg"); if (!box) return;
    if (sessionStorage.getItem("wh_imgcfg_hide") === "1") { box.remove(); return; }
    let cfg = null;
    try { cfg = await api.get("/api/islands/config"); } catch (e) { box.remove(); return; }
    if (!cfg || !cfg.image || cfg.image.configured) { box.remove(); return; }
    const cmd = 'setx WARMHARBOR_IMAGE_API_KEY "你的火山方舟APIKey"';
    box.innerHTML = `<div class="image-config-hint">
      <div class="ich-title">🎨 现在是占位渐变图，接入豆包 Seedream 就能生成真实插画</div>
      <ol class="ich-steps">
        <li>打开 <code>config/config.json</code> 的 <code>image</code> 块：
          <code>baseUrl</code> 填 <code>https://ark.cn-beijing.volces.com/api/v3</code>，
          <code>model</code> 填你的 Seedream 接入点 <code>ep-xxxx</code>（与小岛聊天模型互不影响）</li>
        <li>密钥只走环境变量，不写进配置文件：<br><code class="ich-cmd">${cmd}</code></li>
        <li>重启服务，再寄一张明信片，照片就会变成 AI 真图</li>
      </ol>
      <div class="ich-actions">
        <button type="button" class="ich-btn" id="ichCopy">复制密钥命令</button>
        <button type="button" class="ich-btn ghost" id="ichHide">知道了</button>
      </div>
    </div>`;
    const copyBtn = $("#ichCopy");
    if (copyBtn) copyBtn.onclick = async () => {
      try { await navigator.clipboard.writeText(cmd); toast("已复制，在终端执行后重启服务"); }
      catch (e) { toast("复制失败，请长按命令手动复制"); }
    };
    const hideBtn = $("#ichHide");
    if (hideBtn) hideBtn.onclick = () => { sessionStorage.setItem("wh_imgcfg_hide", "1"); box.remove(); };
  }

  // ---------- 导览地图（手绘风小岛全景） ----------
  async function renderAtlas() {
    clearPolls();
    renderTop("小岛导览", { back: true, right: topRight(worldClockChip(state.islandClock)
      + `<span id="atlasRefresh" class="tb-link" title="刷新">↻</span>`) });
    hideTabbar();
    view().innerHTML = `<div class="atlas-page">
        <div class="atlas-map" id="atlasMap">
          <div class="atlas-layers" id="atlasLayers"></div>
          <div class="atlas-locs" id="atlasLocs"></div>
          <div class="atlas-people" id="atlasPeople"></div>
          <div class="atlas-popover" id="atlasPopover" hidden></div>
          <div class="atlas-legend" id="atlasLegend"></div>
        </div>
        <div class="info-block" style="margin:0 12px">点击地点看看此刻谁在那里；点击岛民头像进入 TA 的详情。小岛的钟在走，位置会慢慢变化。</div>
      </div>`;

    let data = null;
    const locById = {};
    let built = false;

    const renderStatic = () => {
      const locs = (data && data.locations) || [];
      const pts = locs.map(l => `${l.x},${l.y}`).join(" ");
      const roads = locs.length > 1
        ? `<polyline points="${pts}" fill="none" stroke="#d8b88a" stroke-width="1.2" stroke-dasharray="2 1.4" stroke-linecap="round" opacity="0.9"/>`
        : "";
      const compass = `<g class="compass" transform="translate(88,12)">
        <circle r="6.5" fill="rgba(255,253,247,0.92)" stroke="#a84a07" stroke-width="0.6"/>
        <polygon points="0,-5.2 1.7,0 0,1.1 -1.7,0" fill="#ff9a3c"/>
        <polygon points="0,5.2 1.7,0 0,-1.1 -1.7,0" fill="#6cb6e0"/>
        <text y="-7.8" text-anchor="middle" font-size="3.4" fill="#a84a07" font-weight="700">N</text>
      </g>`;
      $("#atlasLayers").innerHTML = `<svg class="atlas-svg" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <defs>
          <linearGradient id="atlasSea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#bfe3f7"/><stop offset="1" stop-color="#8ec5e0"/></linearGradient>
          <linearGradient id="atlasLand" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#cfe8b8"/><stop offset="1" stop-color="#a8d49a"/></linearGradient>
          <pattern id="atlasWave" width="14" height="6" patternUnits="userSpaceOnUse"><path d="M0 3 q3.5 -3 7 0 t7 0" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="0.6"/></pattern>
        </defs>
        <rect width="100" height="100" fill="url(#atlasSea)"/>
        <rect width="100" height="100" fill="url(#atlasWave)" opacity="0.55"/>
        <path d="M28,22 Q52,12 74,26 Q90,40 82,60 Q70,82 46,80 Q22,76 18,54 Q16,36 28,22 Z" fill="url(#atlasLand)" stroke="#85b79d" stroke-width="0.6" stroke-dasharray="1 0.8"/>
        <path d="M28,22 Q52,12 74,26 Q90,40 82,60 Q70,82 46,80 Q22,76 18,54 Q16,36 28,22 Z" fill="none" stroke="rgba(255,255,255,0.5)" stroke-width="0.3" transform="translate(0.4,0.4)"/>
        ${roads}
        ${compass}
      </svg>`;
      $("#atlasLegend").innerHTML = `<b>🗺 图例</b><br>📍 地点 · 👤 岛民<br>虚线 = 小路`;
      $("#atlasLocs").innerHTML = locs.map(l =>
        `<div class="map-location" data-loc="${esc(l.id)}" style="left:${l.x}%;top:${l.y}%">
           <span class="map-loc-icon">${esc(l.icon || "📍")}</span>
           <span class="map-loc-name">${esc(l.name)}</span>
         </div>`).join("");
      $("#atlasLocs").querySelectorAll(".map-location").forEach(el => el.onclick = (e) => showPopover(e, el.dataset.loc));
    };
    const drawPeople = () => {
      const box = $("#atlasPeople"); if (!box || !data) return;
      const groups = {};
      (data.positions || []).forEach(p => { (groups[p.location] = groups[p.location] || []).push(p); });
      box.innerHTML = (data.positions || []).map(p => {
        const loc = locById[p.location];
        const bx = loc ? loc.x : 50, by = loc ? loc.y : 50;
        const grp = groups[p.location] || [];
        const idx = grp.indexOf(p);
        const n = grp.length;
        const angle = n > 1 ? (idx / n) * Math.PI * 2 : 0;
        const r = n > 1 ? 3.4 : 0;
        const x = Math.max(3, Math.min(97, bx + Math.cos(angle) * r));
        const y = Math.max(3, Math.min(97, by + Math.sin(angle) * r));
        const av = p.avatar ? `<img src="${esc(p.avatar)}" alt="" loading="lazy" onerror="${AV_FAIL}">` : esc(avatarOf(p.modelName));
        return `<div class="islander-marker" data-id="${esc(p.modelId)}" style="left:${x}%;top:${y}%;background:${colorOf(p.modelId)}" title="${esc(p.modelName || "")} · ${esc((locById[p.location] || {}).name || "")}">${av}</div>`;
      }).join("");
      box.querySelectorAll(".islander-marker").forEach(el => el.onclick = () => { location.hash = "#/islander/" + el.dataset.id; });
    };
    const showPopover = (e, locId) => {
      e.stopPropagation();
      const pop = $("#atlasPopover"); if (!pop || !data) return;
      const loc = locById[locId];
      const people = (data.positions || []).filter(p => p.location === locId);
      pop.innerHTML = `<h4>${esc((loc && loc.name) || locId)}</h4>` +
        (people.length ? people.map(p =>
          `<div class="ap-row" data-id="${esc(p.modelId)}"><i style="background:${colorOf(p.modelId)}">${esc(avatarOf(p.modelName))}${p.avatar ? `<img style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%" src="${esc(p.avatar)}" alt="" loading="lazy" onerror="${AV_FAIL}">` : ""}</i><span style="min-width:0">${esc(p.modelName)}<br><small style="color:var(--text-soft)">${esc(p.activity || "")}</small></span></div>`
        ).join("") : `<div class="hint">此刻这里没有人</div>`);
      pop.hidden = false;
      const rect = e.currentTarget.getBoundingClientRect();
      const mapRect = $("#atlasMap").getBoundingClientRect();
      let left = rect.left - mapRect.left + rect.width / 2 - 78;
      let top = rect.bottom - mapRect.top + 6;
      left = Math.max(6, Math.min(mapRect.width - 165, left));
      pop.style.left = left + "px"; pop.style.top = top + "px";
      pop.querySelectorAll(".ap-row").forEach(r => r.onclick = () => { location.hash = "#/islander/" + r.dataset.id; });
    };
    const refresh = async () => {
      const rfBtn = $("#atlasRefresh");
      if (rfBtn) rfBtn.classList.add("busy");
      try {
        data = await api.get("/api/atlas");
        state.atlasData = data;
        state.islandClock = data.clock || state.islandClock;
        (data.locations || []).forEach(l => { locById[l.id] = l; });
        if (!built) { renderStatic(); built = true; }
        drawPeople();
        const old = $("#atlasErr"); if (old) old.remove();
        const chip = topbar().querySelector(".world-clock");
        if (chip && state.islandClock) chip.outerHTML = worldClockChip(state.islandClock);
      } catch (e) {
        const map = $("#atlasMap");
        if (map && !$("#atlasErr")) {
          const box = document.createElement("div");
          box.id = "atlasErr";
          box.className = "atlas-err";
          box.innerHTML = stateHtml("err", "🌧", "海雾太浓，地图这一会儿没画出来。", "重画一次", "atlasRetry");
          map.parentNode.insertBefore(box, map.nextSibling);
          bindStateAct("atlasRetry", () => refresh());
        }
      }
      if (rfBtn) rfBtn.classList.remove("busy");
    };
    const rf = $("#atlasRefresh"); if (rf) rf.onclick = refresh;
    await refresh();
    addPoll(refresh, 45000);
  }

  // ---------- 我的小屋 ----------
  function renderMe() {
    renderTop("我的小屋"); renderTabbar("#/me");
    view().innerHTML = `
      <div class="me-head"><div class="avatar">我</div>
        <div class="me-info"><div class="me-name">岛民</div>
        <div class="me-sub">${state.anyReal ? "已接入真实模型" : "演示模式 · 未配置真实模型"}</div></div></div>
      <div class="section-title">圆桌工作台</div>
      <div class="workbench-entries">
        <button class="wb-entry" id="mePersona">
          <span class="we-ic">🎭</span>
          <span class="we-main"><b>私聊人格</b><span class="hint">只影响一对一聊天，不动圆桌工作身份</span></span>
          <span class="we-go">›</span>
        </button>
        <button class="wb-entry" id="meMemory">
          <span class="we-ic">🧠</span>
          <span class="we-main"><b>记忆库</b><span class="hint">个人 / 日记 / 心情，随时回看</span></span>
          <span class="we-go">›</span>
        </button>
      </div>
      <div class="section-title">小屋抽屉</div>
      <div class="room-grid">
        <button class="room-tile" data-h="#/diary"><span class="rt-ic">📔</span><span>日记</span><span class="rt-sub">写下今天</span></button>
        <button class="room-tile" data-h="#/mood"><span class="rt-ic">🫧</span><span>心情</span><span class="rt-sub">记录情绪</span></button>
        <button class="room-tile" data-h="#/atlas"><span class="rt-ic">🗺️</span><span>导览地图</span><span class="rt-sub">小岛全景</span></button>
        <button class="room-tile" data-h="#/postcards"><span class="rt-ic">✉️</span><span>明信片</span><span class="rt-sub">小岛来信</span></button>
        <button class="room-tile ch-entry ch-entry-qq" data-h="#/channels"><span class="rt-ic">💬</span><span>QQ 接入</span><span class="rt-sub">群与私聊</span></button>
        <button class="room-tile ch-entry ch-entry-bili" data-h="#/channels"><span class="rt-ic">📺</span><span>B 站同步</span><span class="rt-sub">最近在看</span></button>
        <button class="room-tile" data-h="#/memory"><span class="rt-ic">🧠</span><span>记忆</span><span class="rt-sub">碎片收藏</span></button>
        <button class="room-tile" data-h="#/video"><span class="rt-ic">🎬</span><span>视频</span><span class="rt-sub">潮汐广场</span></button>
        <button class="room-tile" data-h="#/settings"><span class="rt-ic">⚙️</span><span>设置</span><span class="rt-sub">模型与令牌</span></button>
        <button class="room-tile" id="meAdmin"><span class="rt-ic">🛠</span><span>管理台</span><span class="rt-sub">总览 · 日志</span></button>
      </div>
      <div class="info-block">
        暖屿 · 一个能陪你聊天、看视频、记录生活的温暖小岛。<br>
        所有对话与记录仅保存在本机网关，不会上传到第三方。
      </div>`;
    view().querySelectorAll(".room-tile[data-h]").forEach(r => r.onclick = () => location.hash = r.dataset.h);
    $("#meAdmin").onclick = () => { location.href = "/admin/"; };
    $("#mePersona").onclick = () => openDrawer("persona");
    $("#meMemory").onclick = () => openDrawer("memory");
  }

  // ---------- 外部通道：QQ 接入 / B 站同步 ----------
  let qqStatus = null;      // /api/qq/status 最近一次快照
  let qqMessages = [];      // /api/qq/messages 最近一次快照
  let biliStatus = null;    // /api/bilibili/status 最近一次快照
  const QQ_WEBHOOK = "/api/qq/onebot";

  function chBadgeOf(st) {
    if (!st || !st.enabled) return `<span class="ch-badge off">未启用</span>`;
    if (st.configured) return `<span class="ch-badge ok">已连接</span>`;
    return `<span class="ch-badge warn">已启用未配置</span>`;
  }
  function chStatHtml(n, label) {
    return `<div class="ch-stat"><b>${Number(n) || 0}</b><span>${esc(label)}</span></div>`;
  }
  // 通道读不到时：行内失败卡 + 重试，而不是只弹 toast
  function chErrorCard(sel, icon, name, text, retry) {
    const box = $(sel); if (!box) return;
    const actId = "retry" + (box.id || "ch");
    box.innerHTML = `<div class="ch-head"><span class="ch-name"><span class="ch-ic">${icon}</span>${esc(name)}</span>`
      + `<span class="ch-badge off">未读到</span></div>`
      + stateHtml("err", "🌧", text, "重新读取", actId);
    const b = box.querySelector("#" + actId);
    if (b) b.onclick = retry;
  }

  async function renderChannels() {
    clearPolls();
    renderTop("外部通道", { back: true, right: topRight(`<span id="chRefresh" class="tb-link" title="刷新">↻</span>`) });
    hideTabbar();
    const loading = `<div class="ch-head"><span class="skeleton sk-line" style="width:38%;margin:0"></span>`
      + `<span class="skeleton sk-line" style="width:56px;margin:0"></span></div>`
      + `<div class="skeleton sk-line"></div><div class="skeleton sk-line w60"></div>`;
    view().innerHTML = `<div class="channels-page">
        <div class="info-block">把小岛接出去：QQ 的群与私聊经 OneBot 通道（LuckyLillia）转发进来，B 站账号同步最近在看与收藏。通道都只在本机网关运行，不经第三方。</div>
        <div class="channel-card" id="chQQ">${loading}</div>
        <div class="channel-card" id="chBili">${loading}</div>
      </div>`;
    const refreshAll = async () => {
      const btn = $("#chRefresh");
      if (btn) btn.classList.add("busy");
      await Promise.all([loadQQ(), loadBili()]);
      const el = $("#chRefresh");
      if (el) el.classList.remove("busy");
    };
    const rf = $("#chRefresh");
    if (rf) rf.onclick = refreshAll;
    await refreshAll();
  }

  // ---------- QQ ----------
  async function loadQQ() {
    qqStatus = null;
    qqMessages = [];
    let failed = false;
    try { qqStatus = await api.get("/api/qq/status"); } catch (e) { failed = true; }
    try {
      const r = await api.get("/api/qq/messages?limit=20");
      qqMessages = r.messages || [];
    } catch (e) { qqMessages = []; }
    if (!$("#chQQ")) return;
    if (failed) {
      chErrorCard("#chQQ", "💬", "QQ 接入", "没读到 QQ 通道的状态，<br>确认网关在跑再试一次。", () => loadQQ());
    } else {
      drawQQCard();
    }
  }

  function drawQQCard() {
    const box = $("#chQQ"); if (!box) return;
    const st = qqStatus || {};
    const webhook = location.origin + QQ_WEBHOOK;
    const steps = st.configured ? "" : `<ol class="ch-steps">
        <li class="ch-step">本机已装好 <code>LuckyLillia</code>（OneBot v11），双击 <code>LuckyLillia.cmd</code> 启动</li>
        <li class="ch-step">把 HTTP 上报地址填成 <code>${esc(webhook)}</code></li>
        <li class="ch-step">在 <code>config/config.json</code> 的 <code>channels.qq</code> 里填 <code>enabled:true</code> / <code>onebotUrl</code> / <code>selfId</code> / <code>webhookSecret</code></li>
        <li class="ch-step">重启网关</li>
      </ol>
      <button class="ch-copy" id="qqCopy" type="button">复制上报地址</button>`;
    box.innerHTML = `<div class="ch-head"><span class="ch-name"><span class="ch-ic">💬</span>QQ 接入</span>${chBadgeOf(st)}</div>
      <div class="ch-meta">${st.configured
        ? `OneBot ${esc(st.transport || "http")} · 机器人 ${esc(st.selfId || "未填")}${st.ownerQQ ? " · 主人 " + esc(st.ownerQQ) : ""}`
        : "还没接通。接上以后，群里被 @ 或私聊小岛号，都会由岛民来回复。"}</div>
      ${steps}
      <div class="ch-row" id="qqStats"></div>
      <div class="section-title" style="padding:6px 0">模拟一条消息</div>
      <div class="ch-form">
        <label class="ch-label">场景
          <select id="qqScene" class="input"><option value="group">群聊</option><option value="private">私聊</option></select>
        </label>
        <label class="ch-label">会话 ID
          <input id="qqConv" class="input" value="3001" inputmode="numeric" placeholder="群号 / QQ 号">
          <span class="ch-field-err" id="qqConvErr">先填会话 ID（群号或 QQ 号）</span>
        </label>
        <label class="ch-label">内容
          <textarea id="qqText" class="input" rows="3" placeholder="以对方的身份说一句话…"></textarea>
          <span class="ch-field-err" id="qqTextErr">写一句话再发出去</span>
        </label>
        <button class="btn" id="qqSend" type="button">发送</button>
      </div>
      <div class="section-title" style="padding:10px 0 4px">最近消息</div>
      <div class="ch-msgs" id="qqMsgs"></div>`;
    const copyBtn = $("#qqCopy");
    if (copyBtn) copyBtn.onclick = async () => {
      try { await navigator.clipboard.writeText(webhook); toast("已复制上报地址"); }
      catch (e) { toast("复制失败，请手动复制：" + webhook, 3200); }
    };
    const sendBtn = $("#qqSend");
    if (sendBtn) sendBtn.onclick = submitQQ;
    // 输入后立刻收掉字段错误
    ["#qqConv", "#qqText"].forEach(sel => {
      const el = $(sel);
      if (!el) return;
      el.oninput = () => {
        const err = sel === "#qqConv" ? $("#qqConvErr") : $("#qqTextErr");
        if (err) err.classList.remove("on");
      };
    });
    drawQQStats();
    drawQQMessages();
  }

  function drawQQStats() {
    const box = $("#qqStats"); if (!box) return;
    const stats = (qqStatus && qqStatus.stats) || {};
    box.innerHTML = chStatHtml(stats.total, "总消息")
      + chStatHtml(stats.groupConversations, "群会话")
      + chStatHtml(stats.privateConversations, "私聊会话");
  }

  function drawQQMessages() {
    const box = $("#qqMsgs"); if (!box) return;
    if (!qqMessages.length) {
      box.innerHTML = stateHtml("", "🌙", "这里还很安静<br>接上 LuckyLillia 并登录 QQ 后会实时记下进出，也可以先用上面的表单试一条");
      return;
    }
    box.innerHTML = qqMessages.slice(0, 20).map(m => {
      const dirIn = m.direction === "in";
      const scene = (m.scene === "group" ? "群 " : "私聊 ") + (m.conversation_id || "");
      return `<div class="ch-msg">
        <span class="ch-dir ${dirIn ? "in" : "out"}">${dirIn ? "入" : "出"}</span>
        <div class="ch-msg-main">
          <div class="ch-msg-top">
            <span class="ch-scene">${esc(scene)}</span>
            <span class="ch-who">${esc(m.speaker_name || (dirIn ? "对方" : "岛民"))}</span>
            <span class="ch-time">${esc(timeLabel(m.ts))}</span>
          </div>
          <div class="ch-msg-body">${esc(m.content || "")}</div>
        </div>
      </div>`;
    }).join("");
  }

  async function submitQQ() {
    const scene = ($("#qqScene") || {}).value || "group";
    const conv = (($("#qqConv") || {}).value || "").trim();
    const text = (($("#qqText") || {}).value || "").trim();
    const convErr = $("#qqConvErr"), textErr = $("#qqTextErr");
    if (convErr) convErr.classList.toggle("on", !conv);
    if (textErr) textErr.classList.toggle("on", !text);
    if (!conv || !text) return;   // 字段下方的行内提示已经说清楚了
    const btn = $("#qqSend");
    if (btn) { btn.disabled = true; btn.textContent = "发送中…"; }
    try {
      const r = await api.post("/api/qq/simulate", { scene, conversationId: conv, text });
      toast(r && r.replied
        ? (r.delivered ? "岛民已回复，并已投递到 QQ" : "岛民已回复（未真实投递，见下方出站消息）")
        : "消息已收下，这次岛民没有回复", 2600);
      const ta = $("#qqText"); if (ta) ta.value = "";
      try { qqStatus = await api.get("/api/qq/status"); } catch (e) {}
      try {
        const list = await api.get("/api/qq/messages?limit=20");
        qqMessages = list.messages || [];
      } catch (e) {}
      drawQQStats();
      drawQQMessages();
    } catch (e) { /* req 已提示 */ }
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = "发送"; }
  }

  // ---------- B 站 ----------
  async function loadBili() {
    biliStatus = null;
    let failed = false;
    try { biliStatus = await api.get("/api/bilibili/status"); } catch (e) { failed = true; }
    if (!$("#chBili")) return;
    if (failed) {
      chErrorCard("#chBili", "📺", "B 站同步", "没读到 B 站通道的状态，<br>确认网关在跑再试一次。", () => loadBili());
    } else {
      drawBiliCard();
    }
  }

  function biliCookieForm(idPrefix) {
    return `<div class="ch-form">
        <textarea class="input ch-cookie" id="${idPrefix}Cookie" rows="4" placeholder="粘贴浏览器里 www.bilibili.com 的 Cookie（至少含 SESSDATA）"></textarea>
        <span class="ch-field-err" id="${idPrefix}Err">先粘贴 Cookie（至少含 SESSDATA）</span>
        <button class="btn" id="${idPrefix}Save" type="button">保存并验证</button>
      </div>`;
  }

  function drawBiliCard() {
    const box = $("#chBili"); if (!box) return;
    const st = biliStatus || {};
    const last = st.last || {};
    const errs = (last.errors || []).filter(Boolean);
    const syncedCount = Number(st.syncedCount) || 0;
    const body = st.hasCookie
      ? `<div class="ch-meta">账号：<b>${esc(st.uname || "未知")}</b>${st.mid ? " · UID " + esc(st.mid) : ""}${st.cookieSavedAt ? " · Cookie 保存于 " + esc(timeLabel(st.cookieSavedAt)) : ""}</div>
        <div class="ch-row">
          ${chStatHtml(syncedCount, "已同步")}
          ${chStatHtml(Math.round((Number(st.syncIntervalSec) || 0) / 60), "分钟一轮")}
        </div>
        <div class="ch-meta">上次同步：${esc(timeLabel(last.at) || "还没同步过")} · ${last.ok
          ? `新增 ${Number(last.added) || 0} / 共 ${Number(last.seen) || 0} 条`
          : esc(last.reason || "还没有同步过")}</div>
        ${errs.length ? `<div class="ch-errs">${errs.map(e => esc(e)).join("<br>")}</div>` : ""}
        <button class="btn" id="biliSync" type="button">立即同步</button>
        <details class="ch-fold"><summary>更换 Cookie</summary>${biliCookieForm("biliAlt")}</details>`
      : `<div class="ch-meta">从浏览器 Cookie 读「最近在看」和收藏，同步到「视频」页的历史里。</div>
        ${biliCookieForm("bili")}
        <div class="hint" style="margin-top:8px">Cookie 只保存在本机，不会写进 config.json。</div>`;
    box.innerHTML = `<div class="ch-head"><span class="ch-name"><span class="ch-ic">📺</span>B 站同步</span>${chBadgeOf(st)}</div>${body}`;
    const syncBtn = $("#biliSync");
    if (syncBtn) syncBtn.onclick = syncBili;
    bindBiliCookieSave("bili");
    bindBiliCookieSave("biliAlt");
  }

  function bindBiliCookieSave(idPrefix) {
    const btn = $("#" + idPrefix + "Save"); if (!btn) return;
    const ta = $("#" + idPrefix + "Cookie");
    const err = $("#" + idPrefix + "Err");
    if (ta && err) ta.oninput = () => err.classList.remove("on");
    btn.onclick = async () => {
      const cookie = ((ta && ta.value) || "").trim();
      if (!cookie) { if (err) err.classList.add("on"); return; }
      if (err) err.classList.remove("on");
      btn.disabled = true; btn.textContent = "保存中…";
      try {
        const r = await api.post("/api/bilibili/cookie", { cookie });
        if (r && r.status) biliStatus = r.status;
        drawBiliCard();
        if (r && r.account && r.account.uname) toast("已连接：" + r.account.uname, 2600);
        else if (r && r.warning) toast("已保存，但验证未通过：" + r.warning, 3200);
        else toast("Cookie 已保存");
      } catch (e) {
        if (document.body.contains(btn)) { btn.disabled = false; btn.textContent = "保存并验证"; }
      }
    };
  }

  async function syncBili() {
    const btn = $("#biliSync");
    if (btn) { btn.disabled = true; btn.innerHTML = `<span class="ch-spin"></span>同步中…`; }
    try {
      const r = await api.post("/api/bilibili/sync", {});
      if (r && r.status) biliStatus = r.status;
      drawBiliCard();
      if (r && r.ok) toast(`同步完成：新增 ${Number(r.added) || 0} / 共 ${Number(r.seen) || 0} 条`, 2400);
      else toast("同步未完成：" + ((r && r.reason) || "未知原因"), 2800);
    } catch (e) {
      if (document.body.contains(btn)) { btn.disabled = false; btn.textContent = "立即同步"; }
    }
  }

  // ---------- 设置 ----------
  async function renderSettings() {
    renderTop("设置", { back: true }); hideTabbar();
    if (!state.models.length) await loadModels();
    let providers = [];
    let providerErr = false;
    try {
      const pr = await api.get("/api/providers");
      providers = pr.providers || [];
    } catch (e) { providerErr = true; }
    view().innerHTML = `<div class="card">
      <div class="section-title" style="padding:0 0 8px">圆桌工作成员</div>
      ${state.models.map(m => `<div class="row"><span class="avatar" style="width:28px;height:28px;font-size:12px;background:${colorOf(m.id)}">${esc(avatarOf(workNameOf(m)))}${faceOf(m, true)}</span>
        <span style="flex:1">${esc(workNameOf(m))}<em class="work-role">${esc(workRoleOf(m))}</em>
          <small class="hint" style="display:block;margin-top:2px">私聊人格：${esc(m.name)}</small></span>
        <span class="hint">${m.isConfigured ? esc(m.provider || "真实") : "演示"}</span></div>`).join("")}
    </div>
    <div class="card" id="appearanceCard">
      <h3 style="margin:0 0 8px">外观</h3>
      <label class="pc-label">主题</label>
      <div class="seg" id="apTheme">
        <button data-v="system">跟随系统</button><button data-v="light">浅色</button><button data-v="dark">深色</button>
      </div>
      <label class="pc-label">配色</label>
      <div class="accent-row" id="apAccent"></div>
      <label class="pc-label">圆角 <b id="apRadiusVal"></b></label>
      <input id="apRadius" class="ap-range" type="range" min="0.6" max="1.4" step="0.05">
      <label class="pc-label">字号 <b id="apFontVal"></b></label>
      <input id="apFont" class="ap-range" type="range" min="0.85" max="1.2" step="0.05">
      <label class="row"><input type="checkbox" id="apCompact"> 紧凑密度（信息更密）</label>
      <label class="row"><input type="checkbox" id="apMotion"> 减少动画</label>
      <label class="row"><input type="checkbox" id="apAutoplay"> 视频自动播放（关掉后点一下才播）</label>
    </div>
    <div class="card">
      <h3 style="margin:0 0 8px">远程访问</h3>
      <p class="hint" id="netHint">读取中…</p>
      <p class="hint mono" id="netPublic" style="word-break:break-all"></p>
      <button class="btn ghost" id="copyNet" hidden style="margin-top:8px">复制公网地址</button>
    </div>
    <div class="card">
      <h3 style="margin:0 0 8px">管理台</h3>
      <p class="hint">总览、任务、日志、运行参数与外观配置。与手机端共用同一套数据。</p>
      <button class="btn ghost" id="openAdmin" style="margin-top:8px">打开管理台 →</button>
    </div>
    <div class="card">
      <h3 style="margin:0 0 8px">支持的模型接口</h3>
      <div class="provider-list">
        ${providers.length ? providers.map(p => `<div class="provider-row">
          <span class="pv-name">${esc(p.label)}</span>
          <span class="pv-meta">${esc(p.adapter)}${p.default_model ? " · " + esc(p.default_model) : ""}</span>
          <span class="hint">${esc(p.base_url || p.note || "")}</span>
        </div>`).join("")
          : (providerErr
            ? stateHtml("err", "🌧", "接口清单没读到，<br>网关可能在忙。", "重新读取", "provRetry")
            : stateHtml("", "🍵", "暂时没有可用的模型接口。"))}
      </div>
    </div>
    <div class="card">
      <h3 style="margin:0 0 8px">接入真实模型</h3>
      <p class="hint" style="line-height:1.7">
        1. 在项目根目录创建 <code>config/config.json</code>（参考 <code>config.example.json</code>）。<br>
        2. 为成员设置 <code>provider</code>（gpt / claude / gemini / grok / meta / muse / compatible），填入 <code>api_key</code>；<code>base_url</code> 与默认模型会自动按预设补齐，也可手动覆盖。<br>
        3. 重启网关（重新运行 <code>python start.py</code>）。<br>
        密钥只保存在服务端，不会下发到页面。未配置时所有回复均标注「演示」。
      </p>
    </div>
    <div class="card">
      <h3 style="margin:0 0 8px">访问令牌</h3>
      <p class="hint">${state.token ? "当前已设置令牌：只保存在本标签页，刷新无需重输，关闭标签页即清除。" : "当前未设置令牌。令牌不会写入长期存储。"}</p>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button class="btn ghost" id="setToken">设置 / 更换令牌</button>
        ${state.token ? '<button class="btn ghost" id="clearToken">清除令牌</button>' : ""}
      </div>
    </div>
    <div class="page-tail" aria-hidden="true"></div>`;
    $("#setToken").onclick = () => promptToken("");
    bindStateAct("provRetry", () => renderSettings());
    const ct = $("#clearToken");
    if (ct) ct.onclick = () => { forgetToken(); toast("已清除令牌"); renderSettings(); };
    $("#openAdmin").onclick = () => { location.href = "/admin/"; };
    api.get("/api/net").then(n => {
      const hint = $("#netHint");
      if (!hint) return;
      hint.textContent = n.running
        ? "公网访问已开启，手机在任意网络可用（需访问令牌）。"
        : (n.available ? "未开启公网访问，可在管理台「设置 → 公网访问」启动。"
          : "未安装 cloudflared，可在管理台一键下载后开启公网访问。");
      $("#netPublic").textContent = n.public || (n.lan ? "局域网：" + n.lan : "");
      const btn = $("#copyNet");
      btn.hidden = !n.public;
      if (n.public) btn.onclick = () => copyText(n.public);
    }).catch(() => {});
    bindAppearanceCard();
  }

  // ---------- 外观设置 ----------
  function bindAppearanceCard() {
    const ap = state.appearance || APPEARANCE.defaults;
    const accents = (state.appearanceMeta && state.appearanceMeta.accents) || [
      { id: "sunset", label: "落日", color: "#ff9a3c" },
      { id: "ocean", label: "海盐", color: "#6cb6e0" },
      { id: "forest", label: "青屿", color: "#7fc08a" },
      { id: "lavender", label: "暮紫", color: "#b9a2e8" },
      { id: "rose", label: "晚樱", color: "#f2a0b4" },
    ];
    const accentBox = $("#apAccent");
    if (accentBox) {
      accentBox.innerHTML = accents.map(a =>
        `<button class="accent-chip ${a.id === ap.accent ? "on" : ""}" data-v="${esc(a.id)}" title="${esc(a.label)}">
           <i style="background:${esc(a.color)}"></i>${esc(a.label)}</button>`).join("");
      accentBox.querySelectorAll("button").forEach(b => b.onclick = () => {
        accentBox.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
        saveAppearance({ accent: b.dataset.v });
      });
    }
    const themeBox = $("#apTheme");
    if (themeBox) {
      const mark = (v) => themeBox.querySelectorAll("button").forEach(x => x.classList.toggle("on", x.dataset.v === v));
      mark(ap.theme);
      themeBox.querySelectorAll("button").forEach(b => b.onclick = () => {
        mark(b.dataset.v);
        saveAppearance({ theme: b.dataset.v });
      });
    }
    const radius = $("#apRadius"), radiusVal = $("#apRadiusVal");
    if (radius) {
      radius.value = ap.radius;
      if (radiusVal) radiusVal.textContent = Number(ap.radius).toFixed(2) + "×";
      radius.oninput = () => { if (radiusVal) radiusVal.textContent = Number(radius.value).toFixed(2) + "×"; };
      radius.onchange = () => saveAppearance({ radius: Number(radius.value) });
    }
    const font = $("#apFont"), fontVal = $("#apFontVal");
    if (font) {
      font.value = ap.fontScale;
      if (fontVal) fontVal.textContent = Number(ap.fontScale).toFixed(2) + "×";
      font.oninput = () => { if (fontVal) fontVal.textContent = Number(font.value).toFixed(2) + "×"; };
      font.onchange = () => saveAppearance({ fontScale: Number(font.value) });
    }
    const compact = $("#apCompact");
    if (compact) {
      compact.checked = ap.density === "compact";
      compact.onchange = () => saveAppearance({ density: compact.checked ? "compact" : "cozy" });
    }
    const motion = $("#apMotion");
    if (motion) {
      motion.checked = !!ap.reduceMotion;
      motion.onchange = () => saveAppearance({ reduceMotion: motion.checked });
    }
    const autoplay = $("#apAutoplay");
    if (autoplay) {
      autoplay.checked = ap.autoplay !== false;
      autoplay.onchange = () => {
        saveAppearance({ autoplay: autoplay.checked });
        refreshVideoAutoplay();   // 当下正在播的那条立即按新设置处理
      };
    }
  }

  // ---------- 日记 / 心情 / 记忆 ----------
  async function renderDiary() {
    renderTop("日记", { back: true }); hideTabbar();
    view().innerHTML = `<div class="card">
      <textarea id="diaryIn" class="input" rows="4" placeholder="今天发生了什么…"></textarea>
      <button class="btn" id="diarySave" style="margin-top:10px;width:100%">记下</button>
    </div><div id="diaryList"><div class="empty">正在翻开今天这一页…</div></div>
    <div class="page-tail" aria-hidden="true"></div>`;
    $("#diarySave").onclick = async () => {
      const c = $("#diaryIn").value.trim();
      if (!c) { toast("先写两句再记下"); return; }
      await withBusy($("#diarySave"), "正在记下…", async () => {
        try {
          await api.post("/api/memories", { scopeId: "diary", content: c });
          $("#diaryIn").value = "";
          toast("已记下");
          loadDiary();
        } catch (e) {}
      });
    };
    loadDiary();
  }
  async function loadDiary() {
    try {
      const r = await api.get("/api/memories?scopeId=diary&q=");
      const list = r.memories || [];
      $("#diaryList").innerHTML = list.length ? list.slice(0, 40).map(m =>
        `<div class="moment"><div class="hint">${timeLabel(m.created_at || m.createdAt)}</div><div class="body">${esc(m.content)}</div></div>`).join("")
        : stateHtml("", "📔", "这一页还是空的<br>写下今天的一点小事，明天就能回看", null);
    } catch (e) {
      const box = $("#diaryList");
      if (box) {
        box.innerHTML = stateHtml("err", "🌧", "日记本暂时翻不开，<br>稍后再试一次。", "重试", "diaryRetry");
        bindStateAct("diaryRetry", () => loadDiary());
      }
    }
  }
  async function renderMood() {
    renderTop("心情", { back: true }); hideTabbar();
    const moods = ["😊","😌","🥰","😐","😔","😢","😡"];
    view().innerHTML = `<div class="card" style="text-align:center">
      <div class="section-title" style="padding-top:0">现在的心情</div>
      <div class="mood-picker" id="mp">${moods.map(e=>`<span data-e="${e}">${e}</span>`).join("")}</div>
      <input id="moodIn" class="input" placeholder="一句话（可选）">
      <button class="btn" id="moodSave" style="margin-top:12px;width:100%">记录</button>
    </div>
    <div class="page-tail" aria-hidden="true"></div>`;
    let sel = null;
    view().querySelectorAll("#mp span").forEach(s => s.onclick = () => {
      view().querySelectorAll("#mp span").forEach(x=>x.classList.remove("sel")); s.classList.add("sel"); sel = s.dataset.e; });
    $("#moodSave").onclick = async () => {
      if (!sel) { toast("选一个心情"); return; }
      const note = $("#moodIn").value.trim();
      await withBusy($("#moodSave"), "记录中…", async () => {
        try {
          await api.post("/api/memories", { scopeId: "mood", content: sel + (note ? " " + note : "") });
          toast("已记录");
        } catch (e) {}
      });
    };
  }
  async function renderMemory() {
    renderTop("记忆碎片", { back: true }); hideTabbar();
    view().innerHTML = `<div class="card"><input id="mq" class="input" placeholder="搜索记忆关键词…"></div><div id="mList"><div class="empty">正在翻找记忆…</div></div><div class="page-tail" aria-hidden="true"></div>`;
    $("#mq").addEventListener("input", () => { clearTimeout(view()._t); view()._t = setTimeout(loadMemory, 300); });
    loadMemory();
  }
  async function loadMemory() {
    const q = ($("#mq") || {}).value || "";
    try {
      const r = await api.get(`/api/memories?scopeId=personal&q=${encodeURIComponent(q)}`);
      const list = r.memories || [];
      $("#mList").innerHTML = list.length ? list.slice(0, 60).map(m =>
        `<div class="moment"><div class="hint">${esc(m.scope_id || m.scopeId || "")} · ${timeLabel(m.created_at || m.createdAt)} · score ${(m.score||0).toFixed(2)}</div><div class="body">${esc(m.content)}</div></div>`).join("")
        : stateHtml("", "🧠", q ? "没有找到相关记忆" : "记忆盒还空着<br>去聊聊天，或在小屋里写点什么", null);
    } catch (e) {
      const box = $("#mList");
      if (box) {
        box.innerHTML = stateHtml("err", "🌧", "记忆盒暂时打不开，<br>稍后再翻一次。", "重试", "memRetry");
        bindStateAct("memRetry", () => loadMemory());
      }
    }
  }

  // ---------- 上划工作台（私聊人格 / 记忆 / 浏览记录） ----------
  const DRAWER_TABS = [
    { id: "persona", label: "私聊人格" },
    { id: "memory", label: "记忆" },
    { id: "history", label: "浏览记录" },
  ];
  let drawerTab = "persona";
  let drawerFocus = null;

  function openDrawer(tab, focusModelId) {
    drawerTab = tab || drawerTab || "persona";
    drawerFocus = focusModelId || null;
    const d = $("#drawer");
    d.hidden = false;
    clearTimeout(d._tm);
    d.innerHTML = `<div class="drawer-panel">
      <div class="drawer-grip"></div>
      <div class="drawer-head"><b>暖屿工作台</b><button class="drawer-x" id="dwClose" aria-label="关闭">✕</button></div>
      <div class="drawer-tabs">${DRAWER_TABS.map(t =>
        `<button data-tab="${t.id}" class="${t.id === drawerTab ? "active" : ""}">${t.label}</button>`).join("")}</div>
      <div class="drawer-body" id="dwBody"></div>
    </div>`;
    d.onclick = (e) => { if (e.target === d) closeDrawer(); };
    $("#dwClose").onclick = closeDrawer;
    d.querySelectorAll(".drawer-tabs button").forEach(b => b.onclick = () => {
      drawerTab = b.dataset.tab;

      d.querySelectorAll(".drawer-tabs button").forEach(x => x.classList.toggle("active", x === b));
      renderDrawerTab();
    });
    requestAnimationFrame(() => d.classList.add("open"));
    renderDrawerTab();
  }

  function closeDrawer() {
    const d = $("#drawer");
    if (!d || d.hidden) return;
    d.classList.remove("open");
    clearTimeout(d._tm);
    d._tm = setTimeout(() => { d.hidden = true; d.innerHTML = ""; }, 230);
  }

  function renderDrawerTab() {
    if (drawerTab === "persona") return renderPersonaTab();
    if (drawerTab === "memory") return renderMemoryTab();
    return renderHistoryTab();
  }

  async function renderPersonaTab() {
    const body = $("#dwBody");
    if (!body) return;
    body.innerHTML = `<div class="empty">加载成员人格…</div>`;
    try {
      const r = await api.get("/api/personas");
      const list = r.personas || [];
      body.innerHTML = `<div class="persona-note">
          这里的姓名与人格只用于一对一私聊。圆桌项目协作按下面的真实模型身份与职责工作，不受这里影响。
        </div>` + (list.map(p => `
        <div class="persona-card">
          <div class="pc-head">
            <span class="avatar" style="background:${colorOf(p.id)}">${esc(avatarOf(p.name))}${faceOf(p, false)}</span>
            <div><div class="pc-name">${esc(p.name)} ${p.isMock ? '<span class="demo-badge">演示</span>' : ""}</div>
            <div class="pc-work">工作身份：${esc(p.workName || p.model || "演示模型")} · ${esc(p.role || "协作")}</div>
            <div class="hint">${p.isMock ? "本地演示成员" : esc(p.provider || "真实接入")}${p.model ? " · " + esc(p.model) : ""}</div></div>
          </div>
          <label class="pc-label">私聊姓名</label>
          <input class="input pc-name-input" data-mid="${esc(p.id)}" maxlength="20"
            value="${esc(p.name)}" placeholder="一对一聊天时的称呼">
          <label class="pc-label">私聊人格提示词</label>
          <textarea class="input pc-input" data-mid="${esc(p.id)}" rows="3">${esc(p.persona)}</textarea>
          <div class="pc-foot"><span class="hint">仅影响一对一私聊，不改变圆桌里的模型身份与职责</span>
            <button class="btn pc-save" data-mid="${esc(p.id)}">保存私聊人格</button></div>
        </div>`).join("") || `<div class="empty">名册还是空的<br>先去「岛民」页添一位吧</div>`);
      body.querySelectorAll(".pc-save").forEach(btn => btn.onclick = async () => {
        const mid = btn.dataset.mid;
        const ta = body.querySelector(`.pc-input[data-mid="${mid}"]`);
        const ni = body.querySelector(`.pc-name-input[data-mid="${mid}"]`);
        if (!ta) return;
        await withBusy(btn, "保存中…", async () => {
          try {
            await api.post("/api/personas", {
              modelId: mid,
              name: ni ? ni.value : "",
              persona: ta.value,
            });
            toast("已保存私聊人格");
            await loadModels();
            renderPersonaTab();
          } catch (e) {}
        });
      });
      // 从聊天成员条进入时，定位到对应成员并高亮
      if (drawerFocus) {
        const card = body.querySelector(`.pc-input[data-mid="${drawerFocus}"]`);
        if (card) {
          const wrap = card.closest(".persona-card");
          if (wrap) {
            wrap.classList.add("focus");
            setTimeout(() => wrap.scrollIntoView({ block: "center", behavior: "smooth" }), 60);
          }
        }
        drawerFocus = null;
      }
    } catch (e) {
      body.innerHTML = `<div class="empty">加载失败，请稍后重试</div>`;
    }
  }

  async function renderMemoryTab(scope) {
    scope = scope || "personal";
    const body = $("#dwBody");
    if (!body) return;
    const scopeName = { personal: "个人", diary: "日记", mood: "心情" };
    body.innerHTML = `<div class="seg" id="memSeg">
        ${Object.keys(scopeName).map(s => `<button data-scope="${s}" class="${s === scope ? "on" : ""}">${scopeName[s]}</button>`).join("")}
      </div>
      <div class="mem-add"><input id="memNew" class="input" placeholder="写一条记忆…"><button class="btn" id="memAddBtn">记下</button></div>
      <div class="mem-search"><input id="memSearch" class="input" placeholder="搜索这类记忆…"></div>
      <div id="memList"><div class="empty">正在翻找记忆…</div></div>`;
    body.querySelectorAll("#memSeg button").forEach(b => b.onclick = () => renderMemoryTab(b.dataset.scope));
    $("#memAddBtn").onclick = async () => {
      const input = $("#memNew");
      const content = input.value.trim();
      if (!content) { toast("写一句话再记下"); return; }
      await withBusy($("#memAddBtn"), "记下中…", async () => {
        try {
          const r = await api.post("/api/memories", { scopeId: scope, content: content });
          input.value = "";
          toast(r.duplicate ? "这条记忆已经记下过啦" : "已记下");
          loadMemList(scope);
        } catch (e) {}
      });
    };
    const search = $("#memSearch");
    search.addEventListener("input", () => {
      clearTimeout(search._tm);
      search._tm = setTimeout(() => loadMemList(scope, search.value.trim()), 300);
    });
    loadMemList(scope);
  }

  async function loadMemList(scope, q) {
    const box = $("#memList");
    if (!box) return;
    try {
      const query = `/api/memories?scopeId=${encodeURIComponent(scope)}&limit=50&q=${encodeURIComponent(q || "")}`;
      const r = await api.get(query);
      const list = r.memories || [];
      box.innerHTML = list.length ? list.map(m => {
        const important = Number(m.importance || 0) >= 0.75;
        return `<div class="mem-item">
          <div class="mi-head"><span class="scope-chip">${esc(m.kind || scope)}</span>
            <span>${timeLabel(m.created_at || m.createdAt)}</span></div>
          <div class="mi-body">${esc(m.content)}</div>
          <div class="mi-actions">
            <button class="mi-btn star ${important ? "on" : ""}" data-id="${esc(m.id)}" data-imp="${important ? 0.5 : 0.9}">${important ? "★ 重要" : "☆ 标为重要"}</button>
            <button class="mi-btn danger" data-del="${esc(m.id)}">删除</button>
          </div>
        </div>`;
      }).join("") : stateHtml("", "🫧", q ? "没有匹配的记忆" : "这个分类还没有记忆<br>在上面写一条，TA 会记住的", null);
      box.querySelectorAll(".mi-btn.star").forEach(btn => btn.onclick = async () => {
        try {
          await api.post("/api/memories/update", {
            id: btn.dataset.id, scopeId: scope, importance: Number(btn.dataset.imp),
          });
          loadMemList(scope, q);
        } catch (e) {}
      });
      box.querySelectorAll(".mi-btn.danger").forEach(btn => btn.onclick = async () => {
        if (btn.dataset.armed !== "1") {
          btn.dataset.armed = "1";
          btn.textContent = "确认删除？";
          setTimeout(() => { if (btn.dataset.armed === "1") { btn.dataset.armed = ""; btn.textContent = "删除"; } }, 2500);
          return;
        }
        try {
          await api.post("/api/memories/delete", { id: btn.dataset.del, scopeId: scope });
          toast("已删除这条记忆");
          loadMemList(scope, q);
        } catch (e) {}
      });
    } catch (e) {
      box.innerHTML = stateHtml("err", "🌧", "记忆没读出来，<br>稍后再翻一次。", "重试", "dwMemRetry");
      bindStateAct("dwMemRetry", () => loadMemList(scope, q));
    }
  }

  async function renderHistoryTab() {
    const body = $("#dwBody");
    if (!body) return;
    body.innerHTML = `<div class="hist-head"><span class="hint">B站 / 抖音等浏览记录，仅存本机</span>
        <button class="btn ghost" id="histClear">清空</button></div>
      <div id="histList"><div class="empty">正在翻浏览记录…</div></div>`;
    $("#histClear").onclick = async () => {
      try {
        await api.post("/api/video/history/clear", {});
        toast("已清空浏览记录");
        loadHistoryList();
      } catch (e) {}
    };
    loadHistoryList();
  }

  async function loadHistoryList() {
    const box = $("#histList");
    if (!box) return;
    try {
      const r = await api.get("/api/video/history");
      const list = r.items || [];
      box.innerHTML = list.length ? list.map((it, i) => `
        <div class="hist-item" data-idx="${i}">
          ${it.cover ? `<img class="hist-cover" src="${esc(it.cover)}" referrerpolicy="no-referrer" alt="" loading="lazy" onerror="${IMG_FAIL}">` : `<div class="hist-cover"></div>`}
          <div class="hist-main">
            <div class="hist-title">${esc(it.title)}</div>
            <div class="hist-sub"><span>${esc(it.author || "")}</span><span>${esc(it.platform || "")}</span>
              <span>${it.played_at ? new Date(it.played_at).toLocaleString("zh-CN", { hour12: false }).slice(0, 16) : ""}</span></div>
          </div>
        </div>`).join("") : stateHtml("", "🎬", "还没有浏览记录<br>去「视频广场」看看今天的潮汐吧", "去视频页", "histGoVideo");
      bindStateAct("histGoVideo", () => { closeDrawer(); location.hash = "#/video"; });
      box.querySelectorAll(".hist-item").forEach(el => el.onclick = () => {
        const it = list[Number(el.dataset.idx)];
        closeDrawer();
        openVideo({ platform: it.platform, title: it.title, cover: it.cover,
          url: it.url, author: it.author, source: it.platform || "浏览记录" });
      });
    } catch (e) {
      box.innerHTML = stateHtml("err", "🌧", "浏览记录没读出来，<br>稍后再看一次。", "重试", "histRetry");
      bindStateAct("histRetry", () => loadHistoryList());
    }
  }

  // 上划手势：主视图内向上滑动打开工作台（视频流 / 聊天 / 输入框 / 弹层内不触发）
  let _swipe = null;
  function bindSwipe() {
    document.addEventListener("touchstart", e => {
      if (e.touches.length !== 1) { _swipe = null; return; }
      if (e.target.closest(".drawer, .player, .messages, .video-feed, .chat-page, .composer, input, textarea, select")) {
        _swipe = null; return;
      }
      _swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, top: view().scrollTop };
    }, { passive: true });
    document.addEventListener("touchend", e => {
      if (!_swipe) return;
      const t = e.changedTouches[0];
      const dy = _swipe.y - t.clientY;
      const dx = Math.abs(t.clientX - _swipe.x);
      const scrolled = Math.abs(view().scrollTop - _swipe.top);
      _swipe = null;
      // 只在「没有滚动列表」的干净上划时唤出，避免翻页时误触
      if (dy > 90 && dx < 70 && scrolled < 30) openDrawer();
    }, { passive: true });
  }

  // ---------- 初始化 ----------
  async function loadModels() {
    try {
      const r = await api.get("/api/models");
      state.models = r.models || [];
      state.anyReal = !!r.anyRealConfigured;
    } catch (e) {}
  }

  async function boot() {
    intakeToken();
    await loadModels();
    await loadAppearance();
    watchTheme();
    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => {
        if (state.appearance && state.appearance.theme === "system") applyAppearance(state.appearance);
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
    if (!location.hash || location.hash === "#/home") location.hash = "#/";
    window.addEventListener("hashchange", route);
    document.addEventListener("visibilitychange", refreshIfLive);
    window.addEventListener("focus", refreshIfLive);
    // 点击地图空白处收起地点浮层（全局单次注册，不随路由累积）
    document.addEventListener("click", (e) => {
      const pop = document.querySelector(".atlas-popover");
      if (!pop || pop.hidden) return;
      if (e.target.closest(".map-location") || e.target.closest(".atlas-popover")) return;
      pop.hidden = true;
    });
    const pill = $("#wbPill");
    if (pill) pill.onclick = () => openDrawer();
    bindSwipe();
    route();
  }

  // 暴露给测试
  window.WH = {
    state, api, route, esc, bubbleHtml, loadModels,
    openDrawer, closeDrawer, openVideo, closeVideo,
    renderMemoryTab,
    applyAppearance, loadAppearance, saveAppearance, openChatMenu,
    toggleVoice, speechFactory,
  };

  document.addEventListener("DOMContentLoaded", boot);
})();
