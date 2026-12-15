/**
 * CCMS ⇄ 暖屿 桥接进程（NDJSON over stdio）
 *
 * 子进程只做一件事：把 Python 侧的 JSON 行翻译成 CCMS 引擎调用。
 * stdin 每行一个请求：{"id":1,"method":"write","params":{...}}
 * stdout 每行一个响应：{"id":1,"ok":true,"result":{...}} / {"id":1,"ok":false,"error":{...}}
 *
 * 注意：stdout 只允许出现协议行，任何日志都必须走 stderr，否则会污染 Python 侧解析。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';

const dataDir = process.argv[2];

// 把 console 全部改道到 stderr，避免污染协议通道
for (const k of ['log', 'info', 'warn', 'debug']) {
  console[k] = (...args) => process.stderr.write(args.map(String).join(' ') + '\n');
}
console.error = (...args) => process.stderr.write(args.map(String).join(' ') + '\n');

const { createCcmsModule, PLUGIN_VERSION, CORE_MODULE_COUNT } = await import(
  new URL('./module/index.mjs', import.meta.url).href
);

if (!dataDir || !path.isAbsolute(dataDir)) {
  process.stderr.write('bridge: 需要绝对路径的 dataDir\n');
  process.exit(2);
}

let engine;
try {
  engine = createCcmsModule({ dataDir });
} catch (err) {
  process.stderr.write(`bridge: 引擎启动失败 ${err?.code ?? ''} ${err?.message ?? err}\n`);
  process.exit(3);
}

// ── 作用域映射：「islander:<模型 id>」→ CCMS roleId + private ──
const SAFE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function safeId(raw, fallback = 'default') {
  const s = String(raw ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64);
  return SAFE.test(s) ? s : fallback;
}

function roleOfScope(scope) {
  const s = String(scope ?? '').trim();
  if (s.startsWith('islander:')) return safeId(s.slice('islander:'.length));
  if (s === 'personal' || s === '' ) return 'owner';
  return safeId(s);
}

const kindSep = '.';

// semanticKey 由「类别 + 归一化内容哈希」决定：
// 同一作用域内完全相同的记忆会命中 CCMS_DUPLICATE，天然等价于暖屿原有的去重语义。
function normalizeSpace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function semanticKeyFor(kind, content) {
  const k = safeId(kind, 'note');
  const digest = crypto.createHash('sha1').update(normalizeSpace(content)).digest('hex').slice(0, 24);
  return `wb${kindSep}${k}${kindSep}${digest}`;
}

function kindOfKey(key) {
  if (typeof key !== 'string') return 'note';
  const parts = key.split(kindSep);
  return parts.length >= 2 ? parts[1] : 'note';
}

function toMs(value) {
  if (!value) return Date.now();
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : Date.now();
}

// ── 记录 → 暖屿记忆条目 ──
function toItem(record, scope, similarity = 0) {
  const key = record?.semanticKey ?? null;
  return {
    id: String(record?.id ?? ''),
    revisionId: String(record?.id ?? ''),
    scope_id: scope,
    kind: kindOfKey(key),
    semantic_key: key,
    content: String(record?.text ?? ''),
    type: record?.type ?? 'Fact',
    source_kind: record?.sourceKind ?? 'unknown',
    // CCMS 不接收来自 propose 的 importance，这里给中性默认值，由 Python 侧本地元数据覆盖
    importance: 0.5,
    retention: 1,
    created_at: toMs(record?.updatedAt ?? record?.createdAt),
    similarity,
    semantic: false,
    engine: 'ccms',
  };
}

// ── 关键词打分：中文按 2-gram，西文按词 ──
// CCMS 内核的关键词过滤对中文过于严格（要求整词命中），这里自己做一层宽召回，
// 保证「居民记得你」不会因为分词差异而召不回来。
function tokensOf(text) {
  const s = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const word of s.match(/[a-z0-9]+/g) ?? []) out.add(word);
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, '');
  if (cjk.length === 1) out.add(cjk);
  for (let i = 0; i < cjk.length - 1; i++) out.add(cjk.slice(i, i + 2));
  return out;
}

function scoreAgainst(queryTokens, text) {
  if (!queryTokens.size) return 0;
  const hay = String(text ?? '').toLowerCase();
  let hit = 0;
  for (const t of queryTokens) if (hay.includes(t)) hit += 1;
  return hit / queryTokens.size;
}

function rank(items, query) {
  const q = tokensOf(query);
  if (!q.size) return byRecency(items);
  const scored = items
    .map((it) => ({ it, s: scoreAgainst(q, it.content) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || (b.it.created_at || 0) - (a.it.created_at || 0));
  return scored.map(({ it, s }) => ({ ...it, similarity: Math.round(s * 1000) / 1000 }));
}

function byRecency(items) {
  return items.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
}

// ── 方法表 ──
const methods = {
  ping() {
    return { ok: true, version: PLUGIN_VERSION, coreModules: CORE_MODULE_COUNT, dataDir };
  },

  status({ scope = 'private' } = {}) {
    const roleId = roleOfScope(scope);
    const s = engine.getStatus({ roleId, scope: 'private' });
    return {
      engine: 'ccms',
      version: s.pluginVersion,
      coreModules: s.coreModules,
      roleId: s.roleId,
      roleExists: s.roleExists,
      writesEnabled: s.writesEnabled,
      policyHealth: s.policyHealth,
      counts: s.counts,
      tierCounts: s.tierCounts,
      capacity: s.capacity,
      hygiene: s.hygiene,
      erasureBarrier: s.erasureBarrier,
      growth: s.growth,
    };
  },

  write({ scope = 'personal', kind = 'note', content = '' } = {}) {
    const text = String(content ?? '').trim();
    if (!text) throw Object.assign(new Error('空内容'), { code: 'CCMS_EMPTY' });
    const roleId = roleOfScope(scope);
    const semanticKey = semanticKeyFor(kind, text);
    let res;
    try {
      res = engine.proposeMemory({
        roleId,
        scope: 'private',
        semanticKey,
        text: text.slice(0, 600),
        type: 'Fact',
        sourceKind: 'owner_chat',
        sourceText: text.slice(0, 4000),
        commitNow: true,
        caller: 'app', // 主人本人在暖屿里说的/记的 → 直接写入核心层
      });
    } catch (err) {
      if (err?.code === 'CCMS_DUPLICATE') {
        return {
          status: 'duplicate',
          duplicate: true,
          scope_id: scope,
          role_id: roleId,
          revision_id: err?.details?.existingRevisionId ?? null,
          engine: 'ccms',
        };
      }
      throw err;
    }
    return {
      status: res.status,
      scope_id: scope,
      role_id: roleId,
      revision_id: res.revisionId ?? null,
      candidate_id: res.candidateId ?? null,
      committed: res.status === 'committed',
      engine: 'ccms',
    };
  },

  search({ scope = 'personal', query = '', limit = 20 } = {}) {
    const roleId = roleOfScope(scope);
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    // 先取全量（CCMS 关键词过滤对中文不可靠），再由桥接层打分排序
    const out = engine.searchMemory({
      roleId,
      scope: 'private',
      query: '',
      limit: 100,
      detailLevel: 'full',
      includeTiers: false,
    });
    const items = rank((out.records ?? []).map((r) => toItem(r, scope)), String(query ?? ''));
    return { scope_id: scope, count: Math.min(items.length, cap), memories: items.slice(0, cap) };
  },

  recall({ scopes = [], query = '', limit = 3 } = {}) {
    const wanted = Array.isArray(scopes) && scopes.length ? scopes : ['personal'];
    const cap = Math.max(1, Math.min(20, Number(limit) || 3));
    const seen = new Set();
    const texts = [];
    for (const scope of wanted) {
      let out;
      try {
        out = engine.searchMemory({
          roleId: roleOfScope(scope),
          scope: 'private',
          query: '',
          limit: 100,
          detailLevel: 'full',
          includeTiers: false,
        });
      } catch {
        continue;
      }
      for (const rec of rank((out.records ?? []).map((r) => toItem(r, scope)), String(query ?? ''))) {
        const t = String(rec.content ?? '').trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        texts.push(t);
        if (texts.length >= cap) return { texts, engine: 'ccms' };
      }
    }
    return { texts, engine: 'ccms' };
  },

  recent({ scope = 'personal', limit = 1 } = {}) {
    const roleId = roleOfScope(scope);
    const out = engine.searchMemory({
      roleId, scope: 'private', query: '', limit: Math.max(1, Math.min(100, Number(limit) || 1)),
      detailLevel: 'full', includeTiers: false,
    });
    return { memories: byRecency((out.records ?? []).map((r) => toItem(r, scope))) };
  },

  get({ scope = 'personal', id } = {}) {
    const out = engine.searchMemory({
      roleId: roleOfScope(scope),
      scope: 'private',
      query: '',
      limit: 100,
      detailLevel: 'full',
      includeTiers: false,
    });
    const hit = (out.records ?? []).find((r) => String(r.id) === String(id));
    return { memory: hit ? toItem(hit, scope) : null };
  },

  correct({ scope = 'personal', id, content = '' } = {}) {
    const res = engine.correctMemory({
      roleId: roleOfScope(scope),
      scope: 'private',
      targetRevisionId: String(id),
      text: String(content).slice(0, 600),
      meaning: 'correct_error',
      reasonText: '暖屿记忆簿：主人修订了这条记忆',
      caller: 'app',
    });
    return {
      status: res.status,
      revision_id: res.newRevisionId ?? res.revisionId ?? null,
      superseded_revision_id: res.supersededRevisionId ?? null,
      meaning: res.meaning ?? null,
      engine: 'ccms',
    };
  },

  retract({ scope = 'personal', id } = {}) {
    const res = engine.retractMemory({
      roleId: roleOfScope(scope),
      scope: 'private',
      targetRevisionId: String(id),
      reasonText: '暖屿记忆簿：主人删除（保留审计链）',
      caller: 'app',
    });
    return { status: res.status, engine: 'ccms' };
  },

  hygiene({ text = '', scope = 'personal' } = {}) {
    const check = engine.hygiene.check(String(text ?? ''), {
      scopeKey: 'private',
      sourceKind: 'owner_chat',
      filterPrivate: false,
      force: false,
      recordStats: false,
    });
    return { allowed: check.allowed, category: check.category ?? null, label: check.label ?? null };
  },
};

function handle(req) {
  const fn = methods[req?.method];
  if (!fn) {
    return { ok: false, error: { code: 'BRIDGE_NO_METHOD', message: `未知方法 ${req?.method}` } };
  }
  try {
    return { ok: true, result: fn(req.params ?? {}) };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: err?.code ?? 'CCMS_ERROR',
        message: String(err?.message ?? err),
        details: err?.details ?? null,
      },
    };
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const raw = line.trim();
  if (!raw) return;
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ id: null, ok: false, error: { code: 'BRIDGE_BAD_JSON', message: '请求不是合法 JSON' } }) + '\n');
    return;
  }
  if (req?.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id ?? null, ok: true, result: { bye: true } }) + '\n');
    setTimeout(() => process.exit(0), 10);
    return;
  }
  const res = handle(req);
  process.stdout.write(JSON.stringify({ id: req?.id ?? null, ...res }) + '\n');
});

rl.on('close', () => process.exit(0));
process.on('uncaughtException', (err) => {
  process.stderr.write(`bridge: 未捕获异常 ${err?.stack ?? err}\n`);
});
