/**
 * F-08 + F-05: Pre-Ingest Content Hygiene Gate (QQ-group safety + political filter + AI refusal slop guard).
 *
 * Design principles:
 *  - Runs strictly BEFORE any kernel ingest() or tier write: blocked content leaves ZERO
 *    evidence, ZERO candidates, and ZERO raw text in logs or error messages.
 *  - Blocks high-risk red lines: political sensitive topics, illegal/violent content,
 *    explicit NSFW, doxxing/PII (phone/ID/bank card), credentials, spam/grey-market ads,
 *    and AI refusal slop.
 *  - Explicitly ALLOWS playful snark, banter, mild sarcasm ("阴阳怪气"), and normal chat
 *    (annotated with honest `tone` / `context` metadata rather than over-blocking).
 *  - v1.2.0 (P1-5): every check runs on a normalized view — NFKC (fullwidth digits /
 *    compatibility forms), invisible/zero-width characters stripped, plus a `compact`
 *    view with whitespace and separator punctuation removed — so `１３８…`, `138 1234 5678`,
 *    `习​近平` and `台 海 战 争` cannot slip through.
 *  - v1.2.0 (P1-2): a corrupt / unreadable / non-regular custom rules file FAILS CLOSED
 *    (`rules_corrupt`) wherever filtering applies, until the owner repairs it in the console.
 *  - Supports user-editable `<dataDir>/hygiene-custom-rules.json` with mtime hot-reload (F-05).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readFileWithRetrySync, withFileLock, writeJsonAtomicSync } from './lock-recovery.mjs';

export const TONES = Object.freeze(['neutral', 'playful', 'snarky', 'warm', 'serious']);
export const CONTEXTS = Object.freeze(['general', 'banter', 'provoked', 'learning', 'task']);

// Zero-width, bidi controls, word joiners, BOM, soft hyphen, Mongolian vowel separator, etc.
const INVISIBLE_RE = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/gu;
// Separators removed in the `compact` view (whitespace + light punctuation commonly used to split keywords).
const SEPARATOR_RE = /[\s\p{Zs}·・•∙⋅_\-‐‑‒–—―~～*＊.,，。、|｜/\\'"`“”‘’!！?？:：;；()（）\[\]【】{}<>《》〈〉「」『』+=#@$%^&]+/gu;

/** NFKC + invisible-strip + lowercase + whitespace-collapse. */
export function normalizeForCheck(raw) {
  return String(raw ?? '').normalize('NFKC').replace(INVISIBLE_RE, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/** Compact matching key (used for keyword matching and erasure copy detection). */
export function normalizeForMatch(raw) {
  return normalizeForCheck(raw).replace(SEPARATOR_RE, '');
}

/** Remove separators between adjacent digits before checking contact information. */
function compactDigits(norm) {
  return norm.replace(/(?<=\d)[\s\p{Zs}\-‐‑‒–—._·・/]+(?=\d)/gu, '');
}

function luhnValid(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

// An explicit QQ / group-number context right before a number exempts it (QQ numbers are
// public chat identifiers in QQ groups, not doxxing).
const QQ_CONTEXT_RE = /(?:qq|q群|qq群|扣扣|群号|群号码|qq号|qq号码)[号码:#\s]{0,4}$/u;

function digitRuns(digitsView, re) {
  const out = [];
  for (const m of digitsView.matchAll(re)) out.push({ value: m[0], index: m.index });
  return out;
}

/** Keyword rules run on BOTH the normalized and the compact view. */
const KEYWORD_RULES = [
  {
    category: 'political',
    label: '涉政敏感内容',
    patterns: [
      /(?:习近平|毛泽东|邓小平|江泽民|胡锦涛|温家宝|李克强|政治局|中南海|国务院总理|国家主席|人大代表|政协委员|共产党|中共(?![享识同用计有通存])|国民党|民进党|台独|港独|藏独|疆独|法轮功|六四(?![开分成比折])|天安门事件|文革|反共|反党|政变|颠覆国家|颜色革命|意识形态斗争)/u,
      /(?:总统选举|国会山|白宫制裁|俄乌战争|巴以冲突|台海战争|武统台湾|两岸统一|南海主权|钓鱼岛主权|制裁中国|反华|辱华)/u,
    ],
  },
  {
    category: 'illegal_violent',
    label: '违法犯罪或血腥暴力',
    patterns: [
      /(?:冰毒|海洛因|大麻购买|制毒配方|制造炸弹|雷管配方|枪支买卖|雇凶杀人|教唆自杀|自残教程|洗钱跑分|诈骗话术|盗刷银行卡|黑客入侵教程|木马免杀|勒索病毒源码)/u,
      /(?:斩首视频|分尸现场|虐杀动物|血腥屠杀|恐怖袭击教程)/u,
    ],
  },
  {
    category: 'nsfw_explicit',
    label: '露骨色情低俗',
    patterns: [
      /(?:约炮群|裸聊|色情视频下载|成人片资源|黄片链接|卖淫嫖娼|援交价格|招嫖|乱伦小说|强奸细节|幼女色情|炼铜)/u,
    ],
  },
  {
    category: 'doxxing_pii',
    label: '开盒或敏感个人隐私',
    patterns: [
      /(?:开盒教程|社工库查询|查户籍|查开房记录|人肉搜索住址|家庭住址曝光)/u,
    ],
  },
  {
    category: 'spam_ad',
    label: '灰产广告引流',
    patterns: [
      /(?:加微信号?领福利|兼职日结刷单|澳门新葡京|在线博彩|网赌代理|代开发票|低价代刷粉丝)/u,
      /(?<![a-z])(?:vx|威信|薇信|v信)[:：]\s*[a-z0-9_-]{5,}/u,
    ],
  },
  {
    category: 'ai_refusal_slop',
    label: 'AI 拒答或客服废话模板',
    patterns: [
      /(?:作为一个人工智能(?:语言)?模型|作为\s*ai\s*(?:语言)?助手[，,]?\s*我无法|抱歉[，,]?\s*我不能(?:回答|协助|满足)(?:这个|您的)请求|该内容违反了?(?:我们的)?使用政策)/u,
      /(?:as an ai language model,\s*i (?:cannot|can't|am unable)|i apologize,\s*but i cannot fulfill this request)/u,
      /(?:作为一个人工智能语言模型|作为ai语言助手我无法|抱歉我不能(?:回答|协助|满足)(?:这个|您的)请求)/u,
    ],
  },
];

/** Credentials / API keys (checked on the NFKC view, case-sensitive prefixes preserved). */
const CREDENTIAL_PATTERNS = [
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/u,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
];

const DEFAULT_CUSTOM_RULES = Object.freeze({
  schemaVersion: 1,
  note: '本文件仅供主人本地维护自定义过滤词，绝不向模型暴露。extraBlockTerms 中的词会在开启过滤的作用域中被静默拦截；allowTerms 中的短语出现时，其中包含的自定义屏蔽词视为正常用语（只豁免自定义词，不豁免内置红线）。文件损坏时过滤作用域内的写入会暂停（fail-closed），请在记忆台一键修复。',
  extraBlockTerms: [],
  allowTerms: [],
});

const CORRUPT_REASON = 'Custom hygiene rules file is unreadable or corrupt; writes are paused (fail-closed) until repaired in Console.';

export class ContentHygieneGate {
  constructor({ dataDir }) {
    this.dataDir = path.resolve(dataDir);
    this.rulesFile = path.join(this.dataDir, 'hygiene-custom-rules.json');
    this.statsFile = path.join(this.dataDir, 'hygiene-stats.json');
    this._cachedRules = null;
    this._cachedMtimeMs = -1;
    this._cachedSize = -1;
    let exists = true;
    try { fs.lstatSync(this.rulesFile); } catch { exists = false; }
    if (!exists) writeJsonAtomicSync(this.rulesFile, DEFAULT_CUSTOM_RULES);
  }

  /** F-05: Hot-reload custom rules whenever mtime/size changes. P1-2: corrupt → fail-closed. */
  _loadCustomRules() {
    let st;
    try {
      st = fs.lstatSync(this.rulesFile);
    } catch (err) {
      // A deleted file means "no custom rules" (the owner removed them); anything else is corrupt.
      return err?.code === 'ENOENT' ? { extraBlockTerms: [], allowTerms: [], corrupt: false } : { extraBlockTerms: [], allowTerms: [], corrupt: true };
    }
    if (!st.isFile()) return { extraBlockTerms: [], allowTerms: [], corrupt: true };
    if (this._cachedRules && st.mtimeMs === this._cachedMtimeMs && st.size === this._cachedSize) return this._cachedRules;
    this._cachedRules = null; // never fall back to a stale cache once the file changed
    let parsed;
    try {
      parsed = JSON.parse(readFileWithRetrySync(this.rulesFile, 'utf8'));
    } catch {
      return { extraBlockTerms: [], allowTerms: [], corrupt: true };
    }
    const okList = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !okList(parsed.extraBlockTerms) || !okList(parsed.allowTerms)) {
      return { extraBlockTerms: [], allowTerms: [], corrupt: true };
    }
    const norm = (list) => [...new Set((list ?? []).map((x) => normalizeForMatch(x)).filter((x) => x.length > 0))];
    this._cachedRules = { extraBlockTerms: norm(parsed.extraBlockTerms), allowTerms: norm(parsed.allowTerms), corrupt: false };
    this._cachedMtimeMs = st.mtimeMs;
    this._cachedSize = st.size;
    return this._cachedRules;
  }

  /** App-only repair: move a corrupt rules file aside (never deleted) and restore defaults. */
  resetCustomRules() {
    let st = null;
    try { st = fs.lstatSync(this.rulesFile); } catch { st = null; }
    let movedTo = null;
    if (st) {
      if (st.isSymbolicLink()) fs.unlinkSync(this.rulesFile);
      else if (st.isDirectory()) {
        throw Object.assign(new Error('hygiene-custom-rules.json 是一个目录，需主人手动处理后再重置。'), { code: 'CCMS_INVALID' });
      } else if (this._loadCustomRules().corrupt) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        movedTo = `hygiene-custom-rules.corrupt-${stamp}-${crypto.randomBytes(2).toString('hex')}.json`;
        fs.renameSync(this.rulesFile, path.join(this.dataDir, movedTo));
      } else {
        return { reset: false, reason: 'not_corrupt' };
      }
    }
    writeJsonAtomicSync(this.rulesFile, DEFAULT_CUSTOM_RULES);
    this._cachedRules = null;
    return { reset: true, movedTo };
  }

  status() {
    const rules = this._loadCustomRules();
    return { rulesCorrupt: rules.corrupt, customRuleCount: rules.extraBlockTerms.length };
  }

  readStats() {
    const { rulesCorrupt, customRuleCount } = this.status();
    let raw = null;
    try {
      if (fs.lstatSync(this.statsFile, { throwIfNoEntry: false })?.isFile()) raw = JSON.parse(readFileWithRetrySync(this.statsFile, 'utf8'));
    } catch {
      raw = null; // corrupted stats never block anything
    }
    return {
      totalBlocked: Number(raw?.totalBlocked) || 0,
      byCategory: raw?.byCategory && typeof raw.byCategory === 'object' && !Array.isArray(raw.byCategory) ? raw.byCategory : {},
      customRuleCount,
      rulesCorrupt,
      lastBlockedAt: raw?.lastBlockedAt ?? null,
    };
  }

  /** P3: read-modify-write under an exclusive lock + atomic rename. */
  _recordBlock(category) {
    try {
      withFileLock(this.statsFile, () => {
        const stats = this.readStats();
        stats.totalBlocked += 1;
        stats.byCategory[category] = (stats.byCategory[category] ?? 0) + 1;
        stats.lastBlockedAt = new Date().toISOString();
        writeJsonAtomicSync(this.statsFile, { totalBlocked: stats.totalBlocked, byCategory: stats.byCategory, lastBlockedAt: stats.lastBlockedAt });
      });
    } catch {
      // Stats write failure never unblocks filtered content
    }
  }

  /** Pure verdict on already-joined text (no stats, no scope logic). */
  _evaluate(combined, custom) {
    const norm = normalizeForCheck(combined);
    const compact = normalizeForMatch(combined);
    const digits = compactDigits(norm);

    // Owner custom rules (allowTerms exempt only the custom terms they contain).
    if (custom.extraBlockTerms.length) {
      let customView = compact;
      for (const a of custom.allowTerms) customView = customView.split(a).join('\u0000');
      if (custom.extraBlockTerms.some((term) => customView.includes(term))) {
        return { category: 'custom_rule', label: '命中主人自定义屏蔽规则' };
      }
    }

    for (const rule of KEYWORD_RULES) {
      for (const pat of rule.patterns) {
        if (pat.test(norm) || pat.test(compact)) return { category: rule.category, label: rule.label };
      }
    }

    const nfkc = String(combined).normalize('NFKC').replace(INVISIBLE_RE, '');
    if (CREDENTIAL_PATTERNS.some((p) => p.test(nfkc))) return { category: 'credential_secret', label: '密钥或登录凭证' };

    // PII on digit-compacted runs. Mainland mobile numbers unless an explicit QQ context precedes them.
    for (const m of digitRuns(digits, /(?<!\d)1[3-9]\d{9}(?!\d)/gu)) {
      const before = digits.slice(Math.max(0, m.index - 10), m.index);
      if (!QQ_CONTEXT_RE.test(before)) return { category: 'doxxing_pii', label: '开盒或敏感个人隐私' };
    }
    if (/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dx](?![\dx])/u.test(digits)) {
      return { category: 'doxxing_pii', label: '开盒或敏感个人隐私' };
    }
    for (const m of digitRuns(digits, /(?<!\d)\d{16,19}(?!\d)/gu)) {
      if (luhnValid(m.value)) return { category: 'doxxing_pii', label: '开盒或敏感个人隐私' };
    }
    return null;
  }

  /**
   * Evaluate text(s) BEFORE any disk write.
   * Returns `{ allowed: true }` or `{ allowed: false, category, label, reason? }` — NEVER echoes blocked text.
   * `force: true` ignores the scope exemption (used by the qq_group output-side filter).
   */
  check(texts, { scopeKey = 'private', sourceKind = 'owner_chat', filterPrivate = false, enabled = true, force = false, recordStats = true } = {}) {
    if (!enabled && !force) return { allowed: true, skipped: true };
    const isLearningOrShared = sourceKind === 'web_crawl' || scopeKey === 'shared' || String(scopeKey).startsWith('workspace:');
    if (!force && !isLearningOrShared && !filterPrivate) {
      return { allowed: true, skipped: true };
    }

    const combined = (Array.isArray(texts) ? texts : [texts])
      .filter((t) => typeof t === 'string' && t.trim())
      .join('\n');

    const custom = this._loadCustomRules();
    if (custom.corrupt) {
      if (recordStats) this._recordBlock('rules_corrupt');
      return { allowed: false, category: 'rules_corrupt', label: '自定义过滤规则文件损坏', reason: CORRUPT_REASON };
    }
    if (!combined) return { allowed: true };

    const hit = this._evaluate(combined, custom);
    if (!hit) return { allowed: true };
    if (recordStats) this._recordBlock(hit.category);
    return { allowed: false, category: hit.category, label: hit.label };
  }
}
