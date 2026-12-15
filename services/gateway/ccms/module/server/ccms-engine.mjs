/**
 * Host-agnostic CCMS Engine Adapter for Antigravity and SurfCore.
 * Wraps the frozen V2.2 zero-dependency core in ../core/ WITHOUT modifying it.
 *
 * Trust model (three tiers):
 *   1. Red line  — irreversible erasure executes only from the app-only UI button.
 *   2. Core      — `private` / `shared` writes from the model are staged for review
 *                  unless the owner enabled `ccms.allowChatDirectCommit` in the UI,
 *                  and even then only `owner_chat` sources may commit directly.
 *   3. Sandbox   — `workspace:<name>` (e.g. `workspace:web-learn`) is an isolated
 *                  learning area. Web content starts here. The owner can stage a
 *                  reported copy in shared for review. Private rejects web content.
 *
 * Every method takes `caller: 'model' | 'app'`. The default is the least-trusted
 * `'model'`; only the app-only MCP tool passes `'app'`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { MEMORY_TYPES } from '../core/ccms-contract.js';
import { createCcmsHost } from '../core/ccms-host.js';
import { GROWTH_FIELDS, GROWTH_LIMITS } from '../core/ccms-growth.js';
import { dryRunLegacyMigration } from '../core/ccms-migration.js';
import { readCcmsModulePolicy } from '../core/ccms-module-policy.js';
import { createErasureInventory, ERASURE_EXTERNAL_KINDS } from '../core/ccms-erasure-inventory.js';
import { createMemoryErasureCoordinator } from '../core/memory-erasure.js';
import { readMemoryRevocations, assertMemoryObjectAllowed } from '../core/memory-revocation.js';
import { resolveMemoryCardPaths, loadMemoryCard } from '../core/memory-card.js';
import { withMemoryLock } from '../core/memory-storage.js';
import { readFileWithRetrySync, withFileLock, withLockRetry, writeJsonAtomicSync } from './lock-recovery.mjs';
import { ContentHygieneGate, TONES, CONTEXTS } from './content-hygiene.mjs';
import { TierStore, SHORT_TERM_DEFAULT_MS, SHORT_TERM_GRACE_MS, TEMPORARY_DEFAULT_MS, TIER_KINDS, MENTAL_DECISIONS, TIER_QUOTAS } from './tier-store.mjs';
import { extractTokens, scoreMatch, stripDisplayControls, toL0Summary, InhibitionTracker } from './recall-index.mjs';
import { HybridRecall, HYBRID_WINDOW } from './hybrid-recall.mjs';
import { assertSafeId, isSafeId, assertStoragePath } from './storage-paths.mjs';
import { exportLogicalBackup, findAffectedBackups, purgeBackups, BARRIER_POLICY } from './backup-export.mjs';

export const PLUGIN_VERSION = '1.3.0';
export const CORE_MODULE_COUNT = 34;
export { MEMORY_TYPES, TONES, CONTEXTS, TIER_KINDS, MENTAL_DECISIONS, TIER_QUOTAS, SHORT_TERM_GRACE_MS };
/** P1-1: model-initiated tier writes are capped to the default lifetimes. */
export const MODEL_TIER_TTL_CAP = Object.freeze({ shortTermDays: SHORT_TERM_DEFAULT_MS / 86_400_000, temporaryHours: TEMPORARY_DEFAULT_MS / 3_600_000 });
/** Tier actions the model may call (P0-1: no physical delete for the model). */
export const MODEL_TIER_ACTIONS = Object.freeze(['add', 'list', 'renew', 'promote']);
export const SCENES = Object.freeze(['antigravity_chat', 'qq_group', 'qq_private', 'other']);
const SCENE_LABELS = Object.freeze({
  antigravity_chat: '【当前场景｜SceneState】Antigravity 文本对话界面（非物理房间）',
  qq_group: '【当前场景｜SceneState】QQ 群聊频道（公开多人群聊，非物理房间，严守群聊合规边界）',
  qq_private: '【当前场景｜SceneState】QQ 私聊窗口（一对一文字聊天，非物理房间）',
  other: '【当前场景｜SceneState】线上文字对话频道（非物理房间）',
});
const CAPACITY_LIMITS = Object.freeze({ evidence: 4000, candidates: 4000, operations: 12000 });

/** Types the plugin can honestly propose from chat. The kernel requires real
 * task/tool receipts for Episode/Procedure and a live session boundary for
 * Working, which a chat tool call cannot provide (front-loaded per P2-3). */
export const PROPOSABLE_TYPES = Object.freeze(['Fact', 'Relation', 'SelfModel']);
export const SOURCE_KINDS = Object.freeze(['owner_chat', 'model_inferred', 'web_crawl']);
export const GROWTH_MODES = Object.freeze(['reviewed', 'shadow']);
export const ERASE_PLAN_TTL_MS = 15 * 60_000;
export const LEGACY_MAX_BYTES = 20 * 1024 * 1024;
export const ERASURE_COVERAGE_NOTE =
  '清除 CCMS 记忆存储（主卡、修订历史、全量归档、候选与证据账本、派生提示词）、短期/临时层中的副本，' +
  '并一并清除 <dataDir>/backups/ 下含有被删内容的该角色逻辑备份，最后写入独立防复活屏障（屏障本身从不进入备份）；' +
  '不覆盖 Antigravity 自身的对话日志 / 工具调用记录，也不擦除物理磁盘介质（physicalMediaWipe=false）。';

export const DEFAULT_POLICY = Object.freeze({
  ccms: Object.freeze({ enabled: true, autoCommit: false, allowChatDirectCommit: false }),
  memoryCard: Object.freeze({ enabled: true }),
  growth: Object.freeze({ enabled: true, mode: 'reviewed' }),
  hygiene: Object.freeze({ enabled: true, filterPrivate: false }),
});
export const FAIL_CLOSED_POLICY = Object.freeze({
  ccms: Object.freeze({ enabled: false, autoCommit: false, allowChatDirectCommit: false }),
  memoryCard: Object.freeze({ enabled: false }),
  growth: Object.freeze({ enabled: false, mode: 'shadow' }),
  hygiene: Object.freeze({ enabled: true, filterPrivate: true }),
});
const POLICY_KEYS = {
  ccms: { enabled: 'boolean', autoCommit: 'boolean', allowChatDirectCommit: 'boolean' },
  memoryCard: { enabled: 'boolean' },
  growth: { enabled: 'boolean', mode: 'mode' },
  hygiene: { enabled: 'boolean', filterPrivate: 'boolean' },
};

const SUBJECT_ID = 'agy:owner';
const DOMAIN = 'reality';
const SPEAKERS = Object.freeze({
  owner_chat: { speakerId: 'agy:owner', isOwner: true },
  model_inferred: { speakerId: 'agy:model', isOwner: false },
  web_crawl: { speakerId: 'crawler:web', isOwner: false },
});

export function ccmsError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function cloneJson(v) { return JSON.parse(JSON.stringify(v)); }

export function assertRoleId(raw = 'default') {
  return assertSafeId(raw === undefined ? 'default' : raw, 'roleId');
}

/** Strict scope parsing (P3): only `private`, `shared`, `workspace:<valid-id>`. */
export function parseScope(raw = 'private') {
  const s = raw === undefined ? 'private' : raw;
  if (s === 'private') {
    return { key: 'private', scopeId: 'agy:private', isPrivate: true, isWorkspace: false, readScopes: ['agy:private', 'agy:shared'] };
  }
  if (s === 'shared') {
    return { key: 'shared', scopeId: 'agy:shared', isPrivate: false, isWorkspace: false, readScopes: ['agy:shared'] };
  }
  if (typeof s === 'string' && s.startsWith('workspace:')) {
    const name = assertSafeId(s.slice('workspace:'.length), 'workspace 名称');
    const scopeId = `agy:workspace:${name}`;
    return { key: `workspace:${name}`, scopeId, isPrivate: false, isWorkspace: true, readScopes: [scopeId, 'agy:shared'] };
  }
  throw ccmsError('CCMS_INVALID', `scope 不合法："${String(s)}"。只接受 private、shared 或 workspace:<name>`);
}

function scopeKeyOf(scopeId) {
  if (scopeId === 'agy:private') return 'private';
  if (scopeId === 'agy:shared') return 'shared';
  if (typeof scopeId === 'string' && scopeId.startsWith('agy:workspace:')) return scopeId.slice(4);
  throw ccmsError('CCMS_CORRUPT', `Unknown stored scope: ${scopeId}`);
}

function discoveredScope(scopeId) {
  if (typeof scopeId !== 'string' || !scopeId.startsWith('agy:')) return null;
  try { return parseScope(scopeId.slice(4)).key; }
  catch { return null; } // Hand-edited or legacy values never become switcher options.
}

const DEFAULT_SCOPES = ['private', 'shared', 'workspace:web-learn'];
const DIGEST_HOURS = 48;

function expiresBy(item, deadline) {
  return typeof item.expiresAt === 'string' && Date.parse(item.expiresAt) <= deadline;
}

function expiringDigest(tiers, scope, now, withinHours) {
  const deadline = now + withinHours * 3_600_000;
  const items = [];
  let graceCount = 0;
  for (const item of [...tiers.shortTermExpired, ...tiers.shortTerm]) {
    const key = discoveredScope(item.scopeId);
    if (!key || (scope !== null && key !== scope)) continue;
    const grace = item.status === 'expired';
    if (!expiresBy(item, grace ? now : deadline)) continue;
    if (grace) graceCount++;
    items.push({ id: item.id, scope: key, sourceKind: item.sourceKind, expiresAt: item.expiresAt,
      purgeAt: item.purgeAt ?? null, status: grace ? 'grace' : 'expiring' });
  }
  items.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  return { withinHours, expiringSoonCount: items.length - graceCount, graceCount, total: items.length, items };
}

function scopeCounts(card, tiers, now) {
  const counts = new Map();
  const deadline = now + DIGEST_HOURS * 3_600_000;
  function row(scope) {
    if (!counts.has(scope)) counts.set(scope, { scope, verifiedCount: 0, pendingCount: 0,
      shortTermActive: 0, shortTermGrace: 0, temporaryActive: 0, expiringSoonCount: 0 });
    return counts.get(scope);
  }
  for (const scope of DEFAULT_SCOPES) row(scope);
  for (const r of card?.records ?? []) {
    const key = discoveredScope(r.ccms?.scopeId);
    if (key) row(key).verifiedCount += Number(r.ccms.epistemicStatus === 'supported');
  }
  for (const c of Object.values(card?.ccms?.candidates ?? {})) {
    const key = discoveredScope(c.scopeId);
    if (key) row(key).pendingCount += Number(['pending', 'deferred', 'eligible'].includes(c.status));
  }
  for (const [items, field] of [[tiers.shortTerm, 'shortTermActive'], [tiers.shortTermExpired, 'shortTermGrace'], [tiers.temporary, 'temporaryActive']]) {
    for (const item of items) {
      const key = discoveredScope(item.scopeId);
      if (!key) continue;
      const scope = row(key);
      scope[field]++;
      if (field === 'shortTermActive' && expiresBy(item, deadline)) scope.expiringSoonCount++;
    }
  }
  return [...counts.values()].sort((a, b) => a.scope.localeCompare(b.scope));
}

/** Only explicit shared/workspace reads include owner-curated external material. */
function lanesFor(sc) { return sc.isPrivate ? ['real'] : ['real', 'reported']; }

function promptScope(scope, scene) {
  const sc = parseScope(scope);
  if (scene != null && !SCENES.includes(scene)) throw ccmsError('CCMS_INVALID', `scene 必须是 ${SCENES.join(' | ')}`);
  if (scene === 'qq_group' && sc.isPrivate) {
    throw ccmsError('CCMS_SCOPE_VIOLATION', 'qq_group scene forbids private scope to prevent private memory leakage into group chat; use shared or workspace:<groupId>（群聊场景禁止读取 private 作用域）。');
  }
  return sc;
}

function sourceKindOf(speakerId) {
  if (speakerId === 'agy:owner') return 'owner_chat';
  if (speakerId === 'agy:model') return 'model_inferred';
  if (speakerId === 'crawler:web') return 'web_crawl';
  return 'unknown';
}

function boundedText(value, label, max, { required = true } = {}) {
  if (value === undefined || value === null) {
    if (required) throw ccmsError('CCMS_INVALID', `${label} is required`);
    return null;
  }
  if (typeof value !== 'string') throw ccmsError('CCMS_INVALID', `${label} must be a string`);
  const t = value.trim();
  if (required && !t) throw ccmsError('CCMS_INVALID', `${label} is required`);
  if (value.length > max) throw ccmsError('CCMS_INVALID', `${label} 超过 ${max} 字符上限`);
  return t;
}

function isoInstant(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw ccmsError('CCMS_INVALID', `${label} 必须是 ISO-8601 时间`);
  return new Date(Date.parse(value)).toISOString();
}

function webCitation(sourceKind, sourceUrl, sourceTitle) {
  if (sourceUrl == null && sourceTitle == null) return {};
  if (sourceKind !== 'web_crawl') throw ccmsError('CCMS_INVALID', 'Page metadata requires sourceKind=web_crawl');
  let url;
  if (sourceUrl != null) {
    const raw = boundedText(sourceUrl, 'sourceUrl', 900);
    if (!/^https?:\/\//i.test(raw) || /[\\\s\u0000-\u001f\u007f-\u009f]/u.test(sourceUrl) || stripDisplayControls(raw) !== raw) throw ccmsError('CCMS_INVALID', 'Expected an HTTP(S) page URL');
    try { url = new URL(raw); } catch { throw ccmsError('CCMS_INVALID', 'Invalid page URL'); }
    if (!url.hostname || url.username || url.password) throw ccmsError('CCMS_INVALID', 'Page URL must have a host and no credentials');
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.*|fbclid|gclid|access_token|refresh_token|token|api[_-]?key|password|signature|sig|x-amz-.*)$/i.test(key)) url.searchParams.delete(key);
    }
    if (url.href.length > 900) throw ccmsError('CCMS_INVALID', 'Canonical page URL exceeds 900 characters');
  }
  const title = sourceTitle == null ? '' : stripDisplayControls(boundedText(sourceTitle, 'sourceTitle', 240, { required: false }))
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return { ...(url ? { sourceUrl: url.href } : {}), ...(title ? { sourceTitle: title } : {}) };
}

// The frozen evidence contract has one locator (1,000 characters). URL-only rows
// retain their original format. A title is stored alongside its URL in the same ledger.
function citationLocator({ sourceUrl, sourceTitle }) {
  if (!sourceTitle) return sourceUrl ? `web:${sourceUrl}` : null;
  return boundedText('web-meta:' + JSON.stringify([sourceUrl ?? null, sourceTitle]), 'page citation', 1000);
}

function evidenceCitation(ev) {
  if (ev?.origin !== 'reported' || typeof ev.locator !== 'string') return {};
  try {
    if (ev.locator.startsWith('web:')) return webCitation('web_crawl', ev.locator.slice(4));
    if (ev.locator.startsWith('web-meta:')) {
      const [url, title] = JSON.parse(ev.locator.slice(9));
      return webCitation('web_crawl', url, title);
    }
  } catch { /* An old or malformed locator carries no displayable citation. */ }
  return {};
}

/** Console-only excerpt. Ordinary search leaves verbatim evidence to the L2 read. */
function consoleCitation(card, ids, text) {
  const evidence = (ids ?? []).map((id) => card.ccms?.evidence?.[id]).find((ev) => ev?.speakerId === 'crawler:web');
  return { ...evidenceCitation(evidence), ...(evidence && evidence.text !== text ? { sourceExcerpt: evidence.text } : {}) };
}

/** P2-6: flatten + de-fang free text before it is concatenated into a prompt block, so a
 * stored entry cannot forge `【…｜SceneState】` headers, `---` boundaries or extra lines. */
export function promptSafe(value, max = 600) {
  return stripDisplayControls(String(value ?? ''))
    .replace(/[\r\n\u2028\u2029\u0085\t\v\f]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[【〖〘]/g, '〔')
    .replace(/[】〗〙]/g, '〕')
    .replace(/-{3,}|—{2,}|={3,}|_{3,}|#{2,}|#(?=\s|$)|`{3,}|~{3,}|\*{3,}/g, '—')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, max);
}

export class CcmsEngine {
  constructor({ dataDir, now = () => Date.now() } = {}) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw ccmsError('CCMS_INVALID_DATA_DIR', 'CcmsEngine requires an absolute dataDir');
    this.dataDir = path.resolve(dataDir);
    this.storeDir = path.join(this.dataDir, 'store');
    this.charsDir = path.join(this.storeDir, 'characters');
    this.now = now;
    assertStoragePath(this.dataDir, this.storeDir);
    fs.mkdirSync(this.storeDir, { recursive: true });
    this.policyFile = path.join(this.dataDir, 'ccms-policy.json');
    this.roles = new Map();
    this.pendingErasurePlans = new Map();
    this.lockRecoveries = [];
    this.hygiene = new ContentHygieneGate({ dataDir: this.dataDir });
    this.tierStore = new TierStore({ dataDir: this.dataDir, now: this.now });
    this.inhibition = new InhibitionTracker({ now: this.now });
    this.hybrid = new HybridRecall();
    if (!fs.existsSync(this.policyFile)) withFileLock(this.policyFile, () => {
      if (!fs.existsSync(this.policyFile)) this._writePolicyFile(DEFAULT_POLICY);
    });
  }

  // ───────────────────────────── Policy ─────────────────────────────

  /** Strict, fail-closed policy read. Missing keys fall back to the safe defaults;
   * unreadable JSON, wrong types or unknown keys degrade EVERY switch to false. */
  readPolicyInfo() {
    let raw;
    try {
      assertStoragePath(this.dataDir, this.policyFile);
      raw = JSON.parse(readFileWithRetrySync(this.policyFile, 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT') return { policy: cloneJson(DEFAULT_POLICY), health: 'default' };
      return { policy: cloneJson(FAIL_CLOSED_POLICY), health: 'corrupt', problem: 'ccms-policy.json 无法解析' };
    }
    const problem = this._policyProblem(raw);
    if (problem) return { policy: cloneJson(FAIL_CLOSED_POLICY), health: 'corrupt', problem };
    const policy = cloneJson(DEFAULT_POLICY);
    for (const section of Object.keys(POLICY_KEYS)) Object.assign(policy[section], raw[section] ?? {});
    policy.ccms.autoCommit = false; // the plugin has no automatic extraction pipeline
    return { policy, health: 'ok' };
  }

  readPolicy() { return this.readPolicyInfo().policy; }

  /** Adapter to the frozen host's config shape: core/ccms-growth-host.js reads the
   * growth policy from `ccms.growth`, while ccms-policy.json keeps it top-level. */
  _hostConfig() {
    const p = this.readPolicy();
    return {
      ccms: { enabled: p.ccms.enabled, autoCommit: false, growth: { enabled: p.growth.enabled, mode: p.growth.mode } },
      memoryCard: { enabled: p.memoryCard.enabled },
    };
  }

  _policyProblem(raw) {
    const isObj = (v) => v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));
    if (!isObj(raw)) return '顶层不是对象';
    for (const key of Object.keys(raw)) if (!Object.hasOwn(POLICY_KEYS, key)) return `未知字段 ${key}`;
    for (const [section, spec] of Object.entries(POLICY_KEYS)) {
      if (!Object.hasOwn(raw, section)) continue;
      if (!isObj(raw[section])) return `${section} 不是对象`;
      for (const [k, v] of Object.entries(raw[section])) {
        if (!Object.hasOwn(spec, k)) return `未知字段 ${section}.${k}`;
        if (spec[k] === 'boolean' && typeof v !== 'boolean') return `${section}.${k} 必须是布尔值`;
        if (spec[k] === 'mode' && !GROWTH_MODES.includes(v)) return `${section}.${k} 必须是 ${GROWTH_MODES.join('/')}`;
      }
    }
    return null;
  }

  _writePolicyFile(policy) {
    writeJsonAtomicSync(this.policyFile, policy);
  }

  /** App-only. A corrupt file is repaired from the fail-closed baseline, so the
   * owner sees every switch off and re-enables only what they choose. */
  writePolicy(patch = {}) {
    const problem = this._policyProblem(patch);
    if (problem) throw ccmsError('CCMS_INVALID', `策略补丁不合法：${problem}`);
    const sections = Object.values(patch);
    if (!sections.length || sections.some((section) => !Object.keys(section).length)) throw ccmsError('CCMS_INVALID', 'Each policy update must specify a setting');
    if (patch.ccms && 'autoCommit' in patch.ccms) throw ccmsError('CCMS_INVALID', 'ccms.autoCommit 不可修改（插件无自动提取管线）');
    return withFileLock(this.policyFile, () => {
      const { policy } = this.readPolicyInfo();
      for (const section of Object.keys(patch)) Object.assign(policy[section], patch[section]);
      this._writePolicyFile(policy);
      return policy;
    });
  }

  resetPolicy() {
    withFileLock(this.policyFile, () => this._writePolicyFile(DEFAULT_POLICY));
    return cloneJson(DEFAULT_POLICY);
  }

  _gates(policyInfo = this.readPolicyInfo()) {
    const p = policyInfo.policy;
    const modules = readCcmsModulePolicy(p);
    return {
      policy: p,
      health: policyInfo.health,
      modules,
      memoryCardDisabled: p.memoryCard.enabled !== true,
      // Kernel semantics: automatic = ccms.enabled && memoryCard.enabled.
      writesEnabled: modules.automatic === true,
    };
  }

  _assertWritable(gates = this._gates()) {
    if (gates.writesEnabled) return;
    const why = gates.health === 'corrupt'
      ? 'ccms-policy.json 损坏，已失败即关闭（fail-closed）'
      : !gates.policy.ccms.enabled ? 'ccms.enabled=false' : 'memoryCard.enabled=false';
    throw ccmsError('CCMS_AUTOMATION_DISABLED', `CCMS 写入已被策略关闭（${why}）。请主人在「CCMS 记忆台 → 策略」中重新开启。`);
  }

  /** F-08: Pre-ingest content hygiene gate — blocks red-line content with ZERO disk write or text echo. */
  _assertHygiene(texts, { sc, sourceKind, gates = this._gates() }) {
    const h = gates.policy.hygiene ?? DEFAULT_POLICY.hygiene;
    const verdict = this.hygiene.check(texts, {
      scopeKey: sc.key,
      sourceKind,
      enabled: h.enabled !== false,
      filterPrivate: h.filterPrivate === true,
    });
    if (!verdict.allowed) {
      if (verdict.category === 'rules_corrupt') {
        throw ccmsError(
          'CCMS_HYGIENE_RULES_CORRUPT',
          '自定义合规规则文件（hygiene-custom-rules.json）损坏或不可读：在开启过滤的作用域内写入已暂停（fail-closed）。请主人在「CCMS 记忆台 → 策略与桥接」一键修复。',
          { category: 'rules_corrupt' },
        );
      }
      throw ccmsError(
        'CCMS_CONTENT_FILTERED',
        `内容命中前置合规过滤（类别：${verdict.label} / ${verdict.category}），已静默忽略且未写入任何证据或日志。`,
        { category: verdict.category },
      );
    }
  }

  _groupAllows(scene, sc, row) {
    if (scene !== 'qq_group') return true;
    return this.hygiene.check([row.text, row.semanticKey, row.sourceTitle, row.sourceUrl,
      row.mental?.thought, row.mental?.mood, row.mental?.expectedReaction, ...(row.tags ?? []), ...(row.keywords ?? [])],
    { scopeKey: sc.key, force: true, recordStats: false }).allowed;
  }

  /** F-12: Ledger capacity watermark computation (80% warn, 90% critical). */
  _capacity(card) {
    const meter = (used, limit) => {
      const ratio = used / limit;
      const pct = Math.round(ratio * 1000) / 10;
      // Level from the exact ratio (79.975% must not round up into the 80% warning band).
      const level = ratio >= 0.9 ? 'critical_90' : ratio >= 0.8 ? 'warn_80' : 'ok';
      return { used, limit, pct, level };
    };
    const ev = card ? Object.keys(card.ccms?.evidence ?? {}).length : 0;
    const cand = card ? Object.keys(card.ccms?.candidates ?? {}).length : 0;
    const ops = card ? Object.keys(card.ccms?.operations ?? {}).length : 0;
    return {
      evidence: meter(ev, CAPACITY_LIMITS.evidence),
      candidates: meter(cand, CAPACITY_LIMITS.candidates),
      operations: meter(ops, CAPACITY_LIMITS.operations),
    };
  }

  // ───────────────────────────── Roles ─────────────────────────────

  listRoles() {
    assertStoragePath(this.dataDir, this.charsDir);
    if (!fs.existsSync(this.charsDir)) return [];
    return fs.readdirSync(this.charsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && isSafeId(d.name))
      .map((d) => d.name)
      .sort();
  }

  _roleDir(roleId) { return path.join(this.charsDir, roleId); }

  /** Read-only callers pass create:false and get null for unknown roles, so a
   * mistyped roleId never leaves a directory behind (P1-3 / P3). */
  _role(rawRoleId, { create = false } = {}) {
    const roleId = assertRoleId(rawRoleId);
    const roleDir = this._roleDir(roleId);
    const memDir = path.join(roleDir, 'memory');
    assertStoragePath(this.dataDir, memDir);
    for (const name of ['character.json', 'persona.md']) assertStoragePath(roleDir, path.join(roleDir, name));
    if (fs.existsSync(memDir) && fs.readdirSync(memDir, { withFileTypes: true }).some((entry) => entry.isSymbolicLink())) {
      throw ccmsError('CCMS_FORBIDDEN', 'Linked memory files are forbidden');
    }
    if (this.roles.has(roleId) && fs.existsSync(memDir)) return this.roles.get(roleId);
    this.roles.delete(roleId);
    if (!fs.existsSync(roleDir)) {
      if (!create) return null;
      fs.mkdirSync(memDir, { recursive: true });
    }
    const st = fs.lstatSync(roleDir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw ccmsError('CCMS_INVALID', `Role directory is not a plain directory: ${roleId}`);
    fs.mkdirSync(memDir, { recursive: true });
    const charJson = path.join(roleDir, 'character.json');
    if (!fs.existsSync(charJson)) {
      fs.writeFileSync(charJson, JSON.stringify({ id: roleId, host: 'antigravity-ccms', createdAt: new Date(this.now()).toISOString() }, null, 2) + '\n', 'utf8');
    }
    const personaMd = path.join(roleDir, 'persona.md');
    if (!fs.existsSync(personaMd)) {
      fs.writeFileSync(personaMd, `# ${roleId}\n\nCCMS managed persona boundary (immutable by automatic memory writes).\n`, 'utf8');
    }

    const paths = resolveMemoryCardPaths(memDir);
    const handles = new WeakMap();
    const epoch = 1;
    const host = createCcmsHost({
      resolveTrustedContext: (h) => handles.get(h),
      assertCurrentContext: (c) => c.epoch === epoch,
      getConfig: () => this._hostConfig(),
      now: this.now,
    });

    const makeContext = (sc, {
      lane = 'real',
      sourceKind = 'owner_chat',
      source = null,
      approvedCandidates = [],
      manualTargets = [],
    } = {}) => {
      const speaker = Object.hasOwn(SPEAKERS, sourceKind) ? SPEAKERS[sourceKind] : null;
      if (!speaker) throw ccmsError('CCMS_INVALID', `Unknown sourceKind ${sourceKind}`);
      const tNow = this.now();
      const sources = source
        ? [{
            sourceId: source.id,
            messageId: source.id,
            text: source.text,
            receivedAt: source.receivedAt ?? new Date(tNow).toISOString(),
            eventTime: source.eventTime ?? { value: new Date(tNow).toISOString(), precision: 'instant', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' },
            lineageIds: [],
            locator: source.locator ?? `antigravity:${roleId}:${source.id}`,
            kind: 'message',
            taskId: null,
            result: 'not_applicable',
            participants: [SUBJECT_ID],
          }]
        : [];
      const ctxVal = {
        roleId,
        roleDir,
        epoch,
        scopeId: sc.scopeId,
        platform: 'shared',
        conversationId: sc.scopeId,
        subjectId: SUBJECT_ID,
        speakerId: speaker.speakerId,
        domain: DOMAIN,
        origin: lane,
        private: sc.isPrivate,
        isOwner: speaker.isOwner,
        direct: speaker.isOwner && lane === 'real',
        readScopes: sc.readScopes,
        permissions: ['read', 'ingest', 'propose', 'commit', 'manualCorrect'],
        approvedCandidates,
        manualTargets,
        sources,
      };
      const handle = {};
      handles.set(handle, ctxVal);
      return { handle, scope: sc, lane, sourceKind, speakerId: speaker.speakerId };
    };

    const entry = { roleId, roleDir, memDir, paths, host, makeContext };
    this.roles.set(roleId, entry);
    return entry;
  }

  _io(role, fn) {
    return withLockRetry(role?.paths?.json ?? null, fn, {
      onRecovered: (rec) => {
        this.lockRecoveries.push({ roleId: role.roleId, pid: rec.pid ?? null, at: new Date(this.now()).toISOString(), quarantined: path.basename(rec.quarantinedTo) });
        if (this.lockRecoveries.length > 20) this.lockRecoveries.shift();
      },
    });
  }

  _card(role) {
    return this._io(role, () => loadMemoryCard(role.paths)) ?? { records: [], history: [], ccms: { candidates: {}, evidence: {} } };
  }

  _open(role, sc, opts) {
    const ctx = role.makeContext(sc, opts);
    return { ctx, ch: role.host.open(ctx.handle) };
  }

  _opId(prefix) { return `${prefix}-${crypto.randomUUID()}`; }

  _provenance(card, evidenceIds = []) {
    const ev = card.ccms?.evidence ?? {};
    const speakers = [...new Set(evidenceIds.filter((id) => Object.hasOwn(ev, id)).map((id) => ev[id].speakerId).filter(Boolean))];
    const kinds = [...new Set(speakers.map(sourceKindOf))];
    return { sourceKind: kinds.length === 1 ? kinds[0] : kinds.length ? 'mixed' : 'unknown', speakers };
  }

  _inScope(sc, scopeId) { return typeof scopeId === 'string' && sc.readScopes.includes(scopeId); }

  /** Decide whether a write may commit directly or must go to the review queue. */
  _directCommitDecision({ caller, sourceKind, sc, gates }) {
    if (caller === 'app') return { commit: true };
    if (!gates.policy.ccms.allowChatDirectCommit) {
      return {
        commit: false,
        reason: 'allowChatDirectCommit=false：对话内直接写入已关闭，已转入待审阅队列。请主人在「CCMS 记忆台」批准，或由主人在记忆台策略页手动开启“允许对话直存”。',
      };
    }
    if (sc.isWorkspace) return { commit: true };
    if (sourceKind === 'owner_chat') return { commit: true };
    return {
      commit: false,
      reason: `sourceKind=${sourceKind} 永远不允许直接写入核心层 ${sc.key}，已转入待审阅队列等待主人在 UI 批准。`,
    };
  }

  // ───────────────────────────── Reads ─────────────────────────────

  _counts(role, sc, card) {
    const visible = (row) => row && this._inScope(sc, row.scopeId) && lanesFor(sc).includes(row.origin);
    const recs = (card.records ?? []).filter((r) => visible(r.ccms));
    const hist = (card.history ?? []).filter((h) => visible(h.ccms));
    const cands = Object.values(card.ccms?.candidates ?? {}).filter(visible);
    return {
      // Bug B: the kernel marks verified revisions with ccms.epistemicStatus === 'supported'.
      verifiedRecords: recs.filter((r) => r.ccms.epistemicStatus === 'supported').length,
      currentRecords: recs.length,
      legacyUnverifiedRecords: sc.isPrivate ? (card.records ?? []).filter((r) => !r.ccms).length : 0,
      historyRecords: hist.length,
      pendingCandidates: cands.filter((c) => c.status === 'pending' || c.status === 'eligible').length,
      deferredCandidates: cands.filter((c) => c.status === 'deferred').length,
      rejectedCandidates: cands.filter((c) => c.status === 'rejected').length,
      evidenceEntries: Object.values(card.ccms?.evidence ?? {}).filter(visible).length,
    };
  }

  _emptyCounts() {
    return { verifiedRecords: 0, currentRecords: 0, legacyUnverifiedRecords: 0, historyRecords: 0, pendingCandidates: 0, deferredCandidates: 0, rejectedCandidates: 0, evidenceEntries: 0 };
  }

  _growthView(role) {
    try {
      const { ch } = this._open(role, parseScope('private'));
      const v = this._io(role, () => ch.growthRead());
      return { status: v.status, habits: v.habits ?? [], advice: v.advice ?? [] };
    } catch (err) {
      return { status: 'unavailable', habits: [], advice: [], error: err?.code ?? 'CCMS_ERROR' };
    }
  }

  /** P2-4: corrupt-tolerant tier read. A corrupt tier file never bricks status / UI / prompts. */
  _tierSnapshot(roleId, sc = null) {
    try {
      return { snap: this.tierStore.snapshot(roleId, { allowedScopeIds: sc?.readScopes, includeReported: !sc?.isPrivate }), corrupt: false };
    } catch (err) {
      if (err?.code !== 'CCMS_TIER_CORRUPT') throw err;
      return { snap: { shortTerm: [], shortTermExpired: [], temporary: [], mentalLogs: [] }, corrupt: true };
    }
  }

  /** Owner dashboard. Count by owning scope, independent of shared read inheritance. */
  listScopes({ roleId = 'default' } = {}) {
    const id = assertRoleId(roleId);
    const role = this._role(id);
    return scopeCounts(role && this._card(role), this._tierSnapshot(id).snap, this.now());
  }

  getExpiringDigest({ roleId = 'default', scope = null, withinHours = DIGEST_HOURS } = {}) {
    const id = assertRoleId(roleId);
    const sc = scope === null ? null : parseScope(scope);
    if (!Number.isFinite(withinHours) || withinHours < 0) throw ccmsError('CCMS_INVALID', 'withinHours must be a non-negative finite number');
    return expiringDigest(this._tierSnapshot(id, sc).snap, sc?.key ?? null, this.now(), withinHours);
  }

  /** Model-safe status: counts only, scope-filtered, no absolute paths. */
  getStatus({ roleId = 'default', scope = 'private' } = {}) {
    const sc = parseScope(scope);
    const id = assertRoleId(roleId);
    const gates = this._gates();
    const role = this._role(id);
    const card = role ? this._card(role) : null;
    const barrier = role ? this._recallBarrier(role) : { epoch: 0, memoryIds: [], evidenceIds: [] };
    const growth = role && sc.isPrivate ? this._growthView(role) : { status: role ? 'hidden_outside_private' : 'baseline', habits: [], advice: [] };
    const { snap: tierSnap, corrupt: tierStoreCorrupt } = this._tierSnapshot(id, sc);
    const hygieneStats = this.hygiene.readStats();
    return {
      pluginVersion: PLUGIN_VERSION,
      coreBaseline: 'CCMS V2.2 Frozen Zero-Dependency Core',
      coreModules: CORE_MODULE_COUNT,
      roleId: id,
      roleExists: Boolean(role),
      roles: this.listRoles(),
      scope: sc.key,
      readScopes: sc.readScopes,
      policy: gates.policy,
      policyHealth: gates.health,
      memoryCardDisabled: gates.memoryCardDisabled,
      writesEnabled: gates.writesEnabled,
      effectiveModulePolicy: gates.modules,
      counts: card ? this._counts(role, sc, card) : this._emptyCounts(),
      // P3: with memoryCard.enabled=false no tier information is exposed at all.
      tiersDisabled: gates.memoryCardDisabled,
      tierStoreCorrupt,
      tierCounts: gates.memoryCardDisabled
        ? { shortTermActive: 0, shortTermExpired: 0, temporaryActive: 0, mentalLogActive: 0 }
        : {
            shortTermActive: tierSnap.shortTerm.length,
            shortTermExpired: tierSnap.shortTermExpired.length,
            temporaryActive: tierSnap.temporary.length,
            mentalLogActive: tierSnap.mentalLogs.length,
          },
      capacity: this._capacity(card),
      hygiene: hygieneStats,
      hygieneRulesCorrupt: hygieneStats.rulesCorrupt,
      erasureBarrier: {
        epoch: barrier.epoch ?? 0,
        revokedMemoryCount: (barrier.memoryIds ?? []).length,
        revokedEvidenceCount: (barrier.evidenceIds ?? []).length,
      },
      growth: { status: growth.status, mode: gates.policy.growth.mode, habitsCount: growth.habits.length, adviceCount: growth.advice.length },
      surfcoreBridge: { ready: true, mode: 'standalone-antigravity-plugin', packId: 'geminichan/ccms-memory', version: PLUGIN_VERSION },
    };
  }

  _readLanes(role, sc, options) {
    const out = [];
    for (const lane of lanesFor(sc)) {
      const { ch } = this._open(role, sc, { lane });
      const res = this._io(role, () => ch.read(options));
      out.push({ lane, res });
    }
    return out;
  }

  _recordView(r, evidenceById) {
    const evIds = r.ccms?.evidenceIds ?? [];
    const evidence = evIds.map((id) => evidenceById.get(id)).filter(Boolean);
    const speakers = [...new Set(evidence.map((ev) => ev.speakerId))];
    const kinds = [...new Set(speakers.map(sourceKindOf))];
    return {
      id: r.id,
      rootId: r.rootId ?? r.id,
      text: r.text,
      type: r.ccms?.type ?? 'Fact',
      semanticKey: r.ccms?.semanticKey ?? null,
      scopeId: r.ccms?.scopeId ?? null,
      origin: r.ccms?.origin ?? null,
      sourceKind: r.ccms?.origin === 'reported' ? 'web_crawl' : kinds.length === 1 ? kinds[0] : kinds.length ? 'mixed' : 'unknown',
      ...evidenceCitation(evidence.find((ev) => ev.locator?.startsWith('web'))),
      confidenceBasis: r.ccms?.confidenceBasis ?? null,
      revision: r.revision ?? 1,
      supersedes: r.supersedes || null,
      historicalMeaning: r.ccms?.historicalMeaning ?? null,
      validFrom: r.ccms?.validFrom ?? null,
      validTo: r.ccms?.validTo ?? null,
      evidenceIds: evIds,
      importance: r.importance ?? 50,
      pinned: Boolean(r.pinned),
      updatedAt: r.updatedAt ?? r.createdAt ?? null,
    };
  }

  _collectRecords(role, sc, { query, asOf, revisionIds, limit = 100 } = {}) {
    const opts = { limit: Math.max(1, Math.min(100, Number(limit) || 20)), maxChars: 20000 };
    if (revisionIds) opts.revisionIds = revisionIds;
    if (query !== undefined && query !== null && String(query).trim()) opts.query = boundedText(String(query), 'query', 400);
    if (asOf) opts.asOf = isoInstant(asOf, 'asOf');
    const lanes = this._readLanes(role, sc, opts);
    const evidence = new Map();
    for (const { res } of lanes) for (const e of res.evidence_refs ?? []) evidence.set(e.id, e);
    const seen = new Set();
    const records = [];
    for (const { res } of lanes) {
      for (const r of res.records ?? []) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        records.push(this._recordView(r, evidence));
      }
    }
    return records.slice(0, opts.limit);
  }

  searchMemory(args = {}) { return this._searchMemory(args, null); }

  _searchMemory({ roleId = 'default', query = '', scope = 'private', scene = null, asOf = null, limit = 20, detailLevel = 'full', includeTiers = false }, rankedIds) {
    const sc = promptScope(scope, scene);
    const id = assertRoleId(roleId);
    const gates = this._gates();
    if (!['full', 'summary'].includes(detailLevel)) throw ccmsError('CCMS_INVALID', "detailLevel must be 'full' or 'summary'");
    const base = { roleId: id, scope: sc.key, readScopes: sc.readScopes, asOf: asOf ?? null, detailLevel };
    if (gates.memoryCardDisabled) {
      return { ...base, memoryCardDisabled: true, count: 0, records: [], ...(includeTiers ? { tierRecords: [] } : {}), message: 'memoryCard.enabled=false：记忆读取已关闭，未向模型提供任何记忆。' };
    }
    const role = this._role(id);
    let rawRecords = role ? this._collectRecords(role, sc, { query, asOf, limit }) : [];
    if (role && rankedIds?.length) {
      const current = this._collectRecords(role, sc, { revisionIds: rankedIds });
      const byId = new Map(current.map((r) => [r.id, r]));
      const ranked = rankedIds.map((rid) => byId.get(rid)).filter(Boolean);
      rawRecords = [...ranked, ...rawRecords.filter((r) => !byId.has(r.id))].slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
    }
    rawRecords = rawRecords.filter((row) => this._groupAllows(scene, sc, row));
    const records = detailLevel === 'summary' ? rawRecords.map((r) => toL0Summary(r)) : rawRecords;
    const out = { ...base, memoryCardDisabled: false, count: records.length, records };
    if (includeTiers && !asOf) {
      const { snap, corrupt } = this._tierSnapshot(id, sc);
      if (corrupt) out.tierStoreCorrupt = true;
      const combined = [...snap.shortTerm, ...snap.temporary].filter((row) => this._groupAllows(scene, sc, row));
      const ranked = combined
        .map((item) => ({ item, score: scoreMatch(item, query) }))
        .filter((x) => !query || x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(1, Math.min(50, Number(limit) || 20)))
        .map((x) => (detailLevel === 'summary' ? toL0Summary(x.item) : x.item));
      out.tierRecords = ranked;
      out.tierCount = ranked.length;
    }
    return out;
  }

  async _hybridIds(args, sc, forPrompt) {
    const role = this._role(assertRoleId(args.roleId));
    if (!role) { this.hybrid.invalidate(); return null; }
    const barrier = this._recallBarrier(role);
    if (barrier.pendingJobId || args.asOf || !args.query?.trim()) return null;
    const gates = this._gates();
    if (gates.memoryCardDisabled || !this.hybrid.available()) return null;
    const query = boundedText(args.query, 'query', 400);
    // Both pools come from kernel reads, including validity, lane, evidence and barrier checks.
    const exact = this._collectRecords(role, sc, { query, limit: HYBRID_WINDOW });
    const pool = this._collectRecords(role, sc, { limit: HYBRID_WINDOW });
    const unique = new Map([...exact, ...pool].map((r) => [r.id, r]));
    const items = [...unique.values()].filter((r) => {
      if (!this._groupAllows(args.scene, sc, r)) return false;
      if (!forPrompt) return true;
      if (r.type === 'SelfModel' && r.semanticKey?.startsWith('growth:v1:')) return false;
      if (r.type === 'Episode' && !(gates.modules.behavior && gates.modules.episodes)) return false;
      return true;
    });
    const isCurrent = () => {
      const b = this._recallBarrier(role);
      return b.token === barrier.token && b.epoch === barrier.epoch && b.pendingJobId === null && !this._gates().memoryCardDisabled;
    };
    if (!isCurrent()) return null;
    const ranked = await this.hybrid.rerank({ roleId: role.roleId, query, items, barrierEpoch: barrier.epoch, fallback: null, isCurrent });
    // Only IDs cross the await into the final scoped kernel read. Never render cached text.
    return ranked?.map((r) => r.id) ?? null;
  }

  _recallBarrier(role) {
    try {
      assertStoragePath(this.dataDir, path.join(role.memDir, 'memory-erasure-barrier.json'));
      const barrier = readMemoryRevocations(role.paths);
      this.hybrid.observeBarrier(role.roleId, barrier);
      return barrier;
    } catch (err) {
      this.hybrid.invalidate();
      throw err;
    }
  }

  async searchMemoryHybrid(args = {}) {
    const ids = await this._hybridIds(args, promptScope(args.scope, args.scene), false);
    return this._searchMemory(args, ids);
  }

  async preparePromptHybrid(args = {}) {
    const ids = await this._hybridIds(args, promptScope(args.scope, args.scene), true);
    return this._preparePrompt(args, ids);
  }

  _promptLane(role, ch, options, rankedIds) {
    // The host authorizes the rows. Only the display copy is normalized.
    const bundle = this._io(role, () => ch.preparePrompt(rankedIds ? { revisionIds: rankedIds, maxChars: 20000, limit: 100 } : options));
    if (!bundle.records.length) return bundle;
    const json = JSON.stringify(bundle.records);
    if (!bundle.text.endsWith(json)) throw ccmsError('CCMS_INVALID', 'Unexpected kernel prompt format');
    const header = bundle.text.slice(0, -json.length);
    const byId = new Map(bundle.records.map((r) => [r.id, r]));
    const records = [];
    const excluded = [...bundle.excluded];
    let used = header.length + 2; // JSON array brackets
    for (const id of rankedIds ?? byId.keys()) {
      const row = byId.get(id);
      if (!row) continue;
      const r = { ...row, text: promptSafe(row.text) };
      const cost = JSON.stringify(r).length + Number(records.length > 0);
      if (used + cost > options.maxChars) { excluded.push({ id, reason: 'budget' }); continue; }
      records.push(r);
      used += cost;
    }
    return { ...bundle, records, excluded, text: records.length ? header + JSON.stringify(records) : '' };
  }

  /** F-06: L2 on-demand verbatim evidence reader.
   * P2-1: only evidence attached to ACTIVE records (current `supported` revisions, or
   * `past_valid` history that asOf search can legitimately show) inside the caller's
   * readScopes / lanes is readable. Evidence of retracted records, rejected candidates or
   * corrections that never committed is indistinguishable from unknown IDs
   * (`CCMS_NOT_FOUND`, no existence oracle). Barrier-revoked IDs are refused (`MEMORY_REVOKED`). */
  readEvidence({ roleId = 'default', scope = 'private', scene = null, evidenceIds = [] } = {}) {
    const sc = promptScope(scope, scene);
    const id = assertRoleId(roleId);
    if (!Array.isArray(evidenceIds) || !evidenceIds.length || evidenceIds.length > 40) {
      throw ccmsError('CCMS_INVALID', 'evidenceIds must be a non-empty array (≤40)');
    }
    const wanted = [...new Set(evidenceIds.map((e) => boundedText(e, 'evidenceId', 256)))];
    const gates = this._gates();
    if (gates.memoryCardDisabled) {
      return { roleId: id, scope: sc.key, memoryCardDisabled: true, count: 0, evidence: [] };
    }
    const notFound = () => ccmsError('CCMS_NOT_FOUND', `No readable evidence for the requested IDs in scope ${sc.key} (unknown, outside scope, or not attached to an active record).`);
    const role = this._role(id);
    if (!role) throw notFound();
    const barrier = this._recallBarrier(role);
    if (barrier.pendingJobId) throw ccmsError('MEMORY_ERASING', 'Erasure is in progress');
    const revokedEvidence = new Set(barrier.evidenceIds ?? []);
    if (wanted.some((e) => revokedEvidence.has(e))) {
      throw ccmsError('MEMORY_REVOKED', '请求的证据已被主人执行不可逆真删（防复活屏障封禁），拒绝读取。');
    }
    const revokedMemory = new Set(barrier.memoryIds ?? []);
    const card = this._card(role);
    const lanes = new Set(lanesFor(sc));
    const readable = new Set();
    const rows = [
      ...(card.records ?? []).filter((r) => r.ccms?.epistemicStatus === 'supported'),
      ...(card.history ?? []).filter((h) => h.ccms?.historicalMeaning === 'past_valid'),
    ];
    for (const r of rows) {
      const m = r.ccms;
      if (!m || !this._inScope(sc, m.scopeId) || !lanes.has(m.origin)) continue;
      if (revokedMemory.has(r.id) || revokedMemory.has(r.rootId ?? r.id)) continue;
      for (const e of m.evidenceIds ?? []) readable.add(e);
    }
    const evMap = card.ccms?.evidence ?? {};
    const items = [];
    for (const evId of wanted) {
      const ev = evMap[evId];
      if (!ev || !readable.has(evId) || !this._inScope(sc, ev.scopeId) || !lanes.has(ev.origin)) continue;
      const citation = evidenceCitation(ev);
      if (!this._groupAllows(scene, sc, { text: ev.text, ...citation })) continue;
      items.push({
        id: ev.id,
        scopeId: ev.scopeId,
        speakerId: ev.speakerId,
        sourceKind: sourceKindOf(ev.speakerId),
        origin: ev.origin,
        locator: ev.locator?.startsWith('web') ? citationLocator(citation) : ev.locator ?? null,
        ...citation,
        receivedAt: ev.receivedAt ?? null,
        text: ev.text,
      });
    }
    if (!items.length) throw notFound();
    return { roleId: id, scope: sc.key, memoryCardDisabled: false, count: items.length, evidence: items, unavailableCount: wanted.length - items.length };
  }

  /** Current, in-scope, kernel-visible candidates for one prompt lane, computed from the card
   * directly so cooldown / group filtering never misses records beyond a preview window (P2-5). */
  _promptPool(card, sc, lane, { hasQuery }) {
    const t = this.now();
    return (card.records ?? []).filter((r) => {
      const m = r.ccms;
      if (!m || !this._inScope(sc, m.scopeId) || m.origin !== lane) return false;
      if (m.epistemicStatus !== 'supported') return false;
      if (!hasQuery && r.clarity === 'forgotten') return false; // keep the kernel's decay semantics
      if (m.validFrom && t < Date.parse(m.validFrom)) return false;
      if (m.validTo && t >= Date.parse(m.validTo)) return false;
      return true;
    });
  }

  preparePrompt(args = {}) { return this._preparePrompt(args, null); }

  _preparePrompt({ roleId = 'default', scope = 'private', query = '', maxChars = 1800, scene = null, includeTiers = true, bypassInhibition = false }, rankedIds) {
    const sc = promptScope(scope, scene);
    const id = assertRoleId(roleId);
    const gates = this._gates();
    const budget = Math.max(300, Math.min(16000, Math.floor(Number(maxChars) || 1800)));
    const empty = { roleId: id, scope: sc.key, scene: scene ?? null, availability: 'available', text: '', recordCount: 0, records: [], tierRecords: [], inhibitedIds: [], inhibitionFallback: false, hygieneFilteredOut: 0, excluded: [], continuityStamp: null };
    if (gates.memoryCardDisabled) return { ...empty, availability: 'disabled', memoryCardDisabled: true };
    const role = this._role(id);
    const opts = {};
    const hasQuery = Boolean(query && String(query).trim());
    if (hasQuery) opts.query = boundedText(String(query), 'query', 400);
    const useInhibition = !hasQuery && !bypassInhibition;
    // P1-6 defence in depth: output-side hygiene on every recalled snippet in group chat
    // (forced regardless of scope exemptions; never counted as an ingest block).
    const groupFilter = scene === 'qq_group';
    const unsafeForGroup = (texts) => groupFilter && !this.hygiene.check(texts, { scopeKey: sc.key, force: true, recordStats: false }).allowed;

    const parts = [];
    let used = 0;
    const excluded = [];
    const records = [];
    const tierRecords = [];
    const inhibitedIds = [];
    let inhibitionFallback = false;
    let hygieneFilteredOut = 0;
    let tierStoreCorrupt = false;
    let continuityStamp = null;
    let availability = 'available';

    // F-10: Explicit SceneState anchor header
    if (scene && SCENE_LABELS[scene]) {
      parts.push(SCENE_LABELS[scene]);
      used += SCENE_LABELS[scene].length;
    }

    const reportedLabel = '【外部来源学习区数据（web_crawl / reported，未经主人核验，仅作参考）】\n';
    if (role) {
      const card = this._card(role);
      for (const lane of lanesFor(sc)) {
        const label = lane === 'reported' ? reportedLabel : '';
        const sep = parts.length ? 1 : 0;
        const remaining = budget - used - label.length - sep;
        const pool = this._promptPool(card, sc, lane, { hasQuery });
        if (remaining < 300) {
          for (const r of pool.slice(0, 100)) excluded.push({ id: r.id, reason: 'budget' });
          continue;
        }
        const { ch } = this._open(role, sc, { lane });
        const prepOpts = { ...opts, maxChars: remaining };
        const blocked = new Set();
        if (groupFilter) for (const r of pool) if (unsafeForGroup([r.text])) blocked.add(r.id);
        hygieneFilteredOut += blocked.size;
        let candidates = pool.filter((r) => !blocked.has(r.id));
        // F-01: cooldown exclusion of records injected in recent turns (whitelist the rest).
        let inh = [];
        if (useInhibition && candidates.length) {
          const res = this.inhibition.apply(id, sc.key, candidates);
          if (res.fallback) inhibitionFallback = true;
          inh = res.inhibitedIds;
          candidates = res.ordered;
        }
        if (blocked.size || inh.length) {
          if (!candidates.length) continue; // every candidate failed the group filter
          prepOpts.revisionIds = candidates.slice(0, 100).map((r) => r.id);
          inhibitedIds.push(...inh);
          for (const iid of inh) excluded.push({ id: iid, reason: 'inhibited_recent' });
        }
        let ordered;
        if (rankedIds?.length) {
          const allowed = new Set(candidates.map((r) => r.id));
          const lexical = candidates.filter((r) => r.text.toLowerCase().includes(opts.query.toLowerCase())).map((r) => r.id);
          ordered = [...new Set([...rankedIds.filter((rid) => allowed.has(rid)), ...lexical])].slice(0, 100);
          if (!ordered.length) continue;
        }
        const bundle = this._promptLane(role, ch, prepOpts, ordered);
        availability = bundle.availability ?? availability;
        if (lane === 'real') continuityStamp = bundle.continuityStamp ?? null;
        excluded.push(...(bundle.excluded ?? []));
        if (bundle.text) {
          parts.push(label + bundle.text);
          used += sep + label.length + bundle.text.length;
          for (const r of bundle.records ?? []) records.push({ id: r.id, text: r.text, type: r.type, origin: r.origin ?? lane, confidence: r.confidence ?? null });
        }
      }
    }

    // F-04 + F-03 + F-09: Append Short-Term (7d) & Temporary/MentalLog (3h) within remaining character budget
    if (includeTiers) {
      const { snap, corrupt } = this._tierSnapshot(id, sc);
      tierStoreCorrupt = corrupt;
      const rankTier = (list) => {
        let matched = list
          .map((item) => ({ item, score: scoreMatch(item, query) }))
          .filter((x) => !hasQuery || x.score > 0)
          .sort((a, b) => b.score - a.score || String(b.item.updatedAt).localeCompare(String(a.item.updatedAt)))
          .map((x) => x.item);
        if (groupFilter) {
          matched = matched.filter((item) => {
            const bad = unsafeForGroup([item.text, item.mental?.thought, item.mental?.mood, item.mental?.expectedReaction]);
            if (bad) hygieneFilteredOut += 1;
            return !bad;
          });
        }
        const res = this.inhibition.apply(id, sc.key, matched, { bypass: !useInhibition });
        if (res.fallback) inhibitionFallback = true;
        if (res.inhibitedIds.length) {
          inhibitedIds.push(...res.inhibitedIds);
          for (const iid of res.inhibitedIds) excluded.push({ id: iid, reason: 'inhibited_recent' });
        }
        return res.ordered;
      };
      const appendSection = (header, items) => {
        if (!items.length) return;
        const lines = [];
        let sectionChars = header.length + (parts.length ? 1 : 0);
        for (const item of items) {
          // P2-6: every free-text field is flattened to one line and de-fanged before injection.
          const metaTag = item.kind === 'mental_log' && item.mental
            ? `[心流|${promptSafe(item.mental.decision, 16)}|情绪:${promptSafe(item.mental.mood, 64)}]`
            : `[${item.tier === 'short_term' ? '短期7d' : '临时3h'}|${promptSafe(item.tone, 16)}/${promptSafe(item.context, 16)}${item.sourceKind === 'web_crawl' ? '|外部' : ''}]`;
          const line = `- ${metaTag} ${promptSafe(item.text)}`;
          if (used + sectionChars + line.length + 1 > budget) {
            excluded.push({ id: item.id, reason: 'budget' });
            continue;
          }
          lines.push(line);
          sectionChars += line.length + 1;
          tierRecords.push({ id: item.id, tier: item.tier, kind: item.kind, text: promptSafe(item.text), tone: item.tone, context: item.context, sourceKind: item.sourceKind });
        }
        if (lines.length) {
          const block = `${header}\n${lines.join('\n')}`;
          parts.push(block);
          used += (parts.length > 1 ? 1 : 0) + block.length;
        }
      };
      appendSection('【短期记忆（7天周期｜不可信参考数据）】', rankTier(snap.shortTerm));
      appendSection('【临时记忆与心流（3小时周期｜不可信参考数据）】', rankTier(snap.temporary));
    }

    const injectedIds = [...records.map((r) => r.id), ...tierRecords.map((r) => r.id)];
    if (injectedIds.length) this.inhibition.recordTurn(id, sc.key, injectedIds);

    return {
      roleId: id,
      scope: sc.key,
      scene: scene ?? null,
      memoryCardDisabled: false,
      availability,
      text: parts.join('\n'),
      recordCount: records.length,
      records,
      tierRecords,
      inhibitedIds: [...new Set(inhibitedIds)],
      inhibitionFallback,
      hygieneFilteredOut,
      ...(tierStoreCorrupt ? { tierStoreCorrupt: true } : {}),
      excluded: excluded.slice(0, 200),
      continuityStamp,
    };
  }

  /** Model-facing console launch payload: counts + identity only (P0-2). */
  getConsoleSummary({ roleId = 'default', scope = 'private' } = {}) {
    const st = this.getStatus({ roleId, scope });
    const c = st.counts;
    const visible = st.memoryCardDisabled ? 0 : c.verifiedRecords;
    return {
      kind: 'ccms_console_summary',
      roleId: st.roleId,
      scope: st.scope,
      barrierEpoch: st.erasureBarrier.epoch,
      memoryCardDisabled: st.memoryCardDisabled,
      writesEnabled: st.writesEnabled,
      policyHealth: st.policyHealth,
      counts: {
        visibleRecords: visible,
        pendingCandidates: c.pendingCandidates,
        deferredCandidates: c.deferredCandidates,
        historyRecords: c.historyRecords,
        pendingErasurePlans: [...this.pendingErasurePlans.values()].filter((p) => p.roleId === st.roleId && p.scopeKey === st.scope && !this._planExpired(p)).length,
      },
    };
  }

  /** App-only full dashboard state. Everything is filtered by ctx readScopes. */
  getFullSnapshot({ roleId = 'default', scope = 'private' } = {}) {
    const sc = parseScope(scope);
    const id = assertRoleId(roleId);
    const status = this.getStatus({ roleId: id, scope: sc.key });
    const role = this._role(id);
    const meta = {
      memoryTypes: [...MEMORY_TYPES],
      proposableTypes: [...PROPOSABLE_TYPES],
      sourceKinds: [...SOURCE_KINDS],
      growthModes: [...GROWTH_MODES],
      growthFields: Object.keys(GROWTH_FIELDS),
      growthMinTrendSupport: GROWTH_LIMITS.support,
      suggestedScopes: [...DEFAULT_SCOPES],
      tones: [...TONES],
      contexts: [...CONTEXTS],
      scenes: [...SCENES],
      tierKinds: [...TIER_KINDS],
      mentalDecisions: [...MENTAL_DECISIONS],
      shortTermDefaultDays: SHORT_TERM_DEFAULT_MS / 86_400_000,
      temporaryDefaultHours: TEMPORARY_DEFAULT_MS / 3_600_000,
      roleMemoryDirLabel: `store/characters/${id}/memory`,
      erasureCoverage: ERASURE_COVERAGE_NOTE,
      erasePlanTtlMinutes: ERASE_PLAN_TTL_MS / 60_000,
      tierQuotas: TIER_QUOTAS,
      modelTierTtlCap: MODEL_TIER_TTL_CAP,
      backupBarrierPolicy: BARRIER_POLICY,
    };
    // P2-4: a corrupt tier file never prevents the console from opening.
    const { snap: tierSnap, corrupt: tierStoreCorrupt } = this._tierSnapshot(id, sc);
    const tiers = { ...tierSnap, corrupt: tierStoreCorrupt };
    const card = role && this._card(role);
    const now = this.now();
    const availableScopes = scopeCounts(card, this._tierSnapshot(id).snap, now);
    const digest = expiringDigest(tierSnap, sc.key, now, DIGEST_HOURS);
    if (!role) {
      return { status, scope: sc.key, availableScopes, expiringDigest: digest, memoryCardDisabled: status.memoryCardDisabled, records: [], history: [], candidates: [], tiers, barrier: { epoch: 0, memoryIds: [], evidenceCount: 0 }, growth: { status: 'baseline', habits: [], advice: [], supportedFields: meta.growthFields }, pendingErasurePlans: [], knownWorkspaces: [], lockRecoveries: [], meta };
    }
    const records = this._collectRecords(role, sc, { limit: 100 });
    for (const row of records) {
      if (row.origin === 'reported') Object.assign(row, consoleCitation(card, row.evidenceIds, row.text));
    }
    if (sc.isWorkspace) {
      const staged = new Set(Object.values(card.ccms?.candidates ?? {}).filter((c) => ['pending', 'eligible', 'deferred'].includes(c.status)).map((c) => `${c.scopeId}|${c.semanticKey}`));
      const active = new Set((card.records ?? []).filter((r) => r.ccms?.epistemicStatus === 'supported').map((r) => `${r.ccms.scopeId}|${r.ccms.semanticKey}`));
      for (const r of records.filter((r) => r.scopeId === sc.scopeId)) {
        const key = r.origin === 'reported' ? `agy:shared|curated:web:${r.id}` : `agy:private|${('curated:' + r.semanticKey).slice(0, 160)}`;
        if (active.has(key)) r.curationStatus = 'approved';
        else if (staged.has(key)) r.curationStatus = 'pending';
      }
    }
    const speakers = new Map(Object.values(card.ccms?.evidence ?? {}).map((e) => [e.id, e.speakerId]));
    const candidates = Object.values(card.ccms?.candidates ?? {})
      .filter((c) => this._inScope(sc, c.scopeId) && lanesFor(sc).includes(c.origin))
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      .map((c) => {
        const kinds = [...new Set((c.evidenceIds ?? []).map((e) => sourceKindOf(speakers.get(e))))];
        return {
          id: c.id,
          status: c.status,
          operation: c.operation,
          type: c.type,
          semanticKey: c.semanticKey,
          text: c.text,
          scopeId: c.scopeId,
          origin: c.origin,
          sourceKind: c.origin === 'reported' ? 'web_crawl' : kinds.length === 1 ? kinds[0] : 'mixed',
          ...consoleCitation(card, c.evidenceIds, c.text),
          meaning: c.meaning ?? null,
          createdAt: c.createdAt,
          evidenceIds: c.evidenceIds ?? [],
          targetRevisionId: c.targetRevisionId ?? null,
          isGrowth: typeof c.semanticKey === 'string' && c.semanticKey.startsWith('growth:v1:'),
        };
      });
    const history = (card.history ?? [])
      .filter((h) => h.ccms && this._inScope(sc, h.ccms.scopeId) && lanesFor(sc).includes(h.ccms.origin))
      .slice(-60).reverse()
      .map((h) => ({
        id: h.id,
        rootId: h.rootId ?? h.id,
        text: h.text,
        semanticKey: h.ccms.semanticKey ?? null,
        historicalMeaning: h.ccms.historicalMeaning ?? 'archived',
        validTo: h.ccms.validTo ?? null,
        scopeId: h.ccms.scopeId,
        origin: h.ccms.origin,
        updatedAt: h.updatedAt ?? h.createdAt ?? null,
      }));
    const barrier = readMemoryRevocations(role.paths);
    const growth = sc.isPrivate ? this._growthView(role) : { status: 'hidden_outside_private', habits: [], advice: [] };
    const knownWorkspaces = [...new Set([...(card.records ?? []), ...(card.history ?? [])]
      .map((r) => discoveredScope(r.ccms?.scopeId)).filter((s) => s?.startsWith('workspace:')))].sort();
    return {
      status,
      scope: sc.key,
      availableScopes,
      expiringDigest: digest,
      memoryCardDisabled: status.memoryCardDisabled,
      records,
      history,
      candidates,
      tiers,
      barrier: {
        epoch: barrier.epoch ?? 0,
        memoryIds: sc.isPrivate ? (barrier.memoryIds ?? []) : [],
        memoryCount: (barrier.memoryIds ?? []).length,
        evidenceCount: (barrier.evidenceIds ?? []).length,
      },
      growth: { ...growth, supportedFields: meta.growthFields },
      pendingErasurePlans: this._pendingPlansFor(id, sc.key),
      knownWorkspaces,
      lockRecoveries: this.lockRecoveries.filter((r) => r.roleId === id),
      meta,
    };
  }

  // ───────────────────────────── Writes ─────────────────────────────

  proposeMemory({
    roleId = 'default',
    text,
    semanticKey,
    type = 'Fact',
    scope = 'private',
    sourceText = null,
    sourceKind = 'owner_chat',
    sourceUrl = null,
    sourceTitle = null,
    commitNow = false,
    caller = 'model',
    ownerPromotion = false,
    promotionLocator = null,
    promotionEvidence = null,
  } = {}) {
    // P2-3: validate everything before any evidence is written.
    // P2-7: an owner-initiated promotion (app only) keeps the ORIGINAL sourceKind instead of
    // relabelling model/web content as owner_chat. Ignored for any non-app caller.
    const preserveProvenance = caller === 'app' && ownerPromotion === true;
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    if (!SOURCE_KINDS.includes(sourceKind)) throw ccmsError('CCMS_INVALID', `sourceKind 必须是 ${SOURCE_KINDS.join(' | ')}`);
    if (caller === 'app' && sourceKind !== 'owner_chat' && !preserveProvenance) throw ccmsError('CCMS_INVALID', 'UI additions are always owner_chat');
    if (!MEMORY_TYPES.includes(type)) throw ccmsError('CCMS_INVALID', `type 必须是内核 MEMORY_TYPES 之一：${MEMORY_TYPES.join(', ')}`);
    if (!PROPOSABLE_TYPES.includes(type)) {
      throw ccmsError('CCMS_INVALID', `type=${type} 需要内核要求的真实任务/工具回执或会话边界，无法从对话提议。可用：${PROPOSABLE_TYPES.join(', ')}`);
    }
    const memText = boundedText(text, 'text', 600);
    const key = boundedText(semanticKey, 'semanticKey', 160);
    if (key.startsWith('growth:v1:')) throw ccmsError('CCMS_INVALID', 'semanticKey 前缀 growth:v1: 保留给有限成长模块');
    const evidenceText = sourceText === null || sourceText === undefined ? memText : boundedText(sourceText, 'sourceText', 4000);
    if (typeof commitNow !== 'boolean') throw ccmsError('CCMS_INVALID', 'commitNow must be boolean');
    const citation = webCitation(sourceKind, sourceUrl, sourceTitle);
    let locator = citationLocator(citation);
    if (!locator && preserveProvenance && typeof promotionLocator === 'string') locator = promotionLocator.slice(0, 900);
    const sharedWebReview = sourceKind === 'web_crawl' && sc.key === 'shared' && preserveProvenance;
    if (sourceKind === 'web_crawl' && !sc.isWorkspace && !sharedWebReview) {
      throw ccmsError('CCMS_FORBIDDEN', `web_crawl 来源禁止写入 ${sc.key}；请把目标作用域改为 workspace:web-learn 或其他 workspace:<name> 隔离学习区。`);
    }
    const gates = this._gates();
    this._assertWritable(gates);
    this._assertHygiene([memText, evidenceText, citation.sourceTitle, citation.sourceUrl], { sc, sourceKind, gates });
    const lane = sourceKind === 'web_crawl' ? 'reported' : 'real';

    const role = this._role(id, { create: true });
    // Competing proposals must check the key and write its evidence under the same kernel lock.
    return this._io(role, () => withMemoryLock(role.paths, () => {
      const card = loadMemoryCard(role.paths);
      if (card) {
        const dup = (card.records ?? []).find((r) => r.ccms && r.ccms.scopeId === sc.scopeId && r.ccms.origin === lane
          && r.ccms.subjectId === SUBJECT_ID && r.ccms.domain === DOMAIN && (r.ccms.runId ?? null) === null && r.ccms.semanticKey === key);
        if (dup) {
          throw ccmsError('CCMS_DUPLICATE', `semanticKey "${key}" 在 ${sc.key} 已有当前版本 ${dup.id}；请改用 ccms_correct_memory 更新它。`, { existingRevisionId: dup.id });
        }
        if (preserveProvenance) {
          const pending = Object.values(card.ccms?.candidates ?? {}).find((c) => c.scopeId === sc.scopeId && c.origin === lane && c.semanticKey === key && ['pending', 'eligible', 'deferred'].includes(c.status));
          if (pending) throw ccmsError('CCMS_DUPLICATE', 'This promotion is already awaiting review', { existingCandidateId: pending.id });
        }
      }
      const decision = commitNow && !sharedWebReview ? this._directCommitDecision({ caller, sourceKind, sc, gates }) : { commit: false };

      // Reusing the original source ID and time lets the frozen erasure inventory
      // discover both scope-local evidence rows, including a still-pending shared copy.
      const original = sharedWebReview ? promotionEvidence : null;
      const srcId = original?.sourceId ?? this._opId('src');
      const { ctx, ch } = this._open(role, sc, { lane, sourceKind, source: {
        id: srcId, text: evidenceText, locator, receivedAt: original?.receivedAt, eventTime: original?.eventTime,
      } });
      const ev = ch.ingest(srcId, { operationId: this._opId('ingest') });
      const stageOp = this._opId('store');
      const stored = ch.stage({ operation: 'CREATE', type, text: memText, semanticKey: key, evidenceIds: [ev.evidenceId] }, { operationId: stageOp });
      const base = {
        roleId: id,
        scope: sc.key,
        scopeId: sc.scopeId,
        sourceKind,
        provenance: { speakerId: ctx.speakerId, origin: lane, direct: sourceKind === 'owner_chat' && lane === 'real', ...(preserveProvenance ? { ownerPromoted: true } : {}) },
        evidenceId: ev.evidenceId,
        candidateId: stored.candidateId,
      };
      if (decision.commit) {
        const { ch: cch } = this._open(role, sc, { lane, sourceKind, approvedCandidates: [stored.candidateId] });
        const commitOp = this._opId('commit');
        const committed = cch.commit({ operationId: commitOp, candidateId: stored.candidateId });
        return { ...base, status: 'committed', revisionId: committed.revisionId, persisted: committed.persisted };
      }
      return {
        ...base,
        status: 'pending_review',
        downgraded: Boolean(commitNow),
        message: decision.reason ?? '已暂存到待审阅队列；请主人在「CCMS 记忆台」批准写入。',
      };
    }));
  }

  _findCandidate(role, sc, candidateId) {
    const card = this._card(role);
    const candidates = card.ccms?.candidates ?? {};
    const cand = Object.hasOwn(candidates, candidateId) ? candidates[candidateId] : null;
    if (!cand || !this._inScope(sc, cand.scopeId) || !lanesFor(sc).includes(cand.origin)) {
      throw ccmsError(cand ? 'CCMS_SCOPE' : 'CCMS_NOT_FOUND', `Candidate not found in scope ${sc.key}: ${candidateId}`);
    }
    return { card, cand };
  }

  reviewCandidate({ roleId = 'default', candidateId, action, scope = 'private', caller = 'model' } = {}) {
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    const candId = boundedText(candidateId, 'candidateId', 256);
    if (!['approve', 'reject', 'defer'].includes(action)) throw ccmsError('CCMS_INVALID', 'action must be approve | reject | defer');
    const role = this._role(id);
    if (!role) throw ccmsError('CCMS_NOT_FOUND', `Candidate not found in scope ${sc.key}: ${candId}`);
    const { card, cand } = this._findCandidate(role, sc, candId);
    const candSc = parseScope(scopeKeyOf(cand.scopeId)); // already proven ⊆ caller readScopes
    const lane = cand.origin;

    if (action === 'approve') {
      const gates = this._gates();
      this._assertWritable(gates);
      const prov = this._provenance(card, cand.evidenceIds);
      if (candSc.isPrivate && (lane === 'reported' || prov.speakers.includes('crawler:web'))) {
        throw ccmsError('CCMS_FORBIDDEN', 'External evidence cannot be approved into private');
      }
      if (caller !== 'app') {
        if (!gates.policy.ccms.allowChatDirectCommit) {
          throw ccmsError('CCMS_FORBIDDEN', '批准写入（approve）只能由主人在「CCMS 记忆台」UI 中执行；模型仅可 reject / defer。');
        }
        if (!candSc.isWorkspace && (lane === 'reported' || prov.sourceKind !== 'owner_chat')) {
          throw ccmsError('CCMS_FORBIDDEN', `来源 ${prov.sourceKind} 的候选不允许在对话中批准进入核心层 ${candSc.key}；请主人在 UI 审阅。`);
        }
      }
      const { ch } = this._open(role, candSc, { lane, approvedCandidates: [candId] });
      const res = this._io(role, () => ch.commit({ operationId: this._opId('commit'), candidateId: candId }));
      this._linkTierPromotion(id, { candidateId: candId, revisionId: res.revisionId });
      return { action: 'approved', candidateId: candId, scope: candSc.key, revisionId: res.revisionId, persisted: res.persisted };
    }
    const { ch } = this._open(role, candSc, { lane, approvedCandidates: [candId] });
    const res = this._io(role, () => ch.reviewCandidate({ operationId: this._opId('review'), candidateId: candId, action }));
    return { action, candidateId: res.candidateId, scope: candSc.key, status: action === 'reject' ? 'rejected' : 'deferred' };
  }

  _findTarget(role, sc, targetRevisionId) {
    const card = this._card(role);
    const target = (card.records ?? []).find((r) => r.id === targetRevisionId);
    if (!target || !target.ccms) throw ccmsError('CCMS_NOT_FOUND', `Active verified record not found: ${targetRevisionId}`);
    // P1-2: never auto-switch to the target's scope; it must lie inside the caller's readScopes.
    if (!this._inScope(sc, target.ccms.scopeId) || !lanesFor(sc).includes(target.ccms.origin)) {
      throw ccmsError('CCMS_SCOPE', `Record ${targetRevisionId} is outside caller scope ${sc.key}`);
    }
    return { card, target, targetSc: parseScope(scopeKeyOf(target.ccms.scopeId)), lane: target.ccms.origin };
  }

  correctMemory({
    roleId = 'default',
    targetRevisionId,
    text,
    meaning,
    reasonText = null,
    effectiveAt = null,
    scope = 'private',
    caller = 'model',
  } = {}) {
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    const targetId = boundedText(targetRevisionId, 'targetRevisionId', 256);
    const newText = boundedText(text, 'text', 600);
    if (!['changed_now', 'correct_error'].includes(meaning)) throw ccmsError('CCMS_INVALID', "meaning must be 'changed_now' or 'correct_error'");
    const reason = reasonText === null || reasonText === undefined ? null : boundedText(reasonText, 'reasonText', 3800);
    const eff = isoInstant(effectiveAt, 'effectiveAt') ?? (meaning === 'changed_now' ? new Date(this.now()).toISOString() : null);
    const gates = this._gates();
    this._assertWritable(gates);
    const role = this._role(id);
    if (!role) throw ccmsError('CCMS_NOT_FOUND', `Active verified record not found: ${targetId}`);
    const { card, target, targetSc, lane } = this._findTarget(role, sc, targetId);
    this._assertHygiene([newText, reason], { sc: targetSc, sourceKind: lane === 'reported' ? 'web_crawl' : 'owner_chat', gates });
    if (newText === target.text) throw ccmsError('CCMS_INVALID', 'Correction did not change content');
    if (meaning === 'changed_now' && target.ccms.validFrom && Date.parse(eff) < Date.parse(target.ccms.validFrom)) {
      throw ccmsError('CCMS_TIME_CONFLICT', 'effectiveAt 早于旧版本 validFrom');
    }
    const staged = caller !== 'app' && !targetSc.isWorkspace && (lane === 'reported' || !gates.policy.ccms.allowChatDirectCommit);
    const srcId = this._opId('corr-src');
    const original = lane === 'reported' ? target.ccms.evidenceIds.map((id) => card.ccms.evidence[id]).find((ev) => ev?.speakerId === 'crawler:web') : null;
    const { ch } = this._open(role, targetSc, { lane, source: { id: srcId, text: reason ?? `Correction (${meaning}): ${newText}` } });
    const ev = this._io(role, () => ch.ingest(srcId, { operationId: this._opId('corr-ev') }));
    const evidenceIds = original ? [original.id, ev.evidenceId] : [ev.evidenceId];
    if (staged) {
      const stored = this._io(role, () => ch.stage({
        operation: 'SUPERSEDE', type: target.ccms.type, text: newText, semanticKey: target.ccms.semanticKey,
        evidenceIds, targetRevisionId: targetId, meaning, effectiveAt: eff, reason: 'chat-proposed correction awaiting owner review',
      }, { operationId: this._opId('corr-st') }));
      return {
        status: 'pending_review', meaning, targetRevisionId: targetId, candidateId: stored.candidateId, evidenceId: ev.evidenceId, scope: targetSc.key,
        message: '核心层纠错已转入待审阅队列，请主人在「CCMS 记忆台」批准。',
      };
    }
    const { ch: mch } = this._open(role, targetSc, { lane, manualTargets: [targetId] });
    const res = this._io(role, () => mch.correct({
      operationId: this._opId('corr'), targetRevisionId: targetId, text: newText, meaning, evidenceIds, ...(eff ? { effectiveAt: eff } : {}),
    }));
    return { status: 'corrected', meaning, supersededRevisionId: targetId, newRevisionId: res.revisionId, evidenceId: ev.evidenceId, effectiveAt: eff, scope: targetSc.key };
  }

  retractMemory({ roleId = 'default', targetRevisionId, reasonText = null, scope = 'private', caller = 'model', systemReason = null } = {}) {
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    const targetId = boundedText(targetRevisionId, 'targetRevisionId', 256);
    // systemReason: fixed, plugin-generated reason for app batch operations (never model text).
    const sysReason = caller === 'app' && typeof systemReason === 'string' ? boundedText(systemReason, 'systemReason', 300) : null;
    const reason = sysReason ?? (reasonText === null || reasonText === undefined ? 'User retracted memory' : boundedText(reasonText, 'reasonText', 3800));
    const gates = this._gates();
    this._assertWritable(gates);
    const role = this._role(id);
    if (!role) throw ccmsError('CCMS_NOT_FOUND', `Active verified record not found: ${targetId}`);
    const { target, targetSc, lane } = this._findTarget(role, sc, targetId);
    // P1-4: the reason becomes ledger evidence (readable via L2), so it passes the same gate.
    if (!sysReason && reasonText !== null && reasonText !== undefined) {
      this._assertHygiene([reason], { sc: targetSc, sourceKind: lane === 'reported' ? 'web_crawl' : 'owner_chat', gates });
    }
    const staged = caller !== 'app' && !targetSc.isWorkspace && (lane === 'reported' || !gates.policy.ccms.allowChatDirectCommit);
    const srcId = this._opId('retract-src');
    const { ch } = this._open(role, targetSc, { lane, source: { id: srcId, text: reason }, manualTargets: [targetId] });
    const ev = this._io(role, () => ch.ingest(srcId, { operationId: this._opId('retract-ev') }));
    const stored = this._io(role, () => ch.stage({
      operation: 'RETRACT', type: target.ccms.type, text: '', semanticKey: target.ccms.semanticKey, evidenceIds: [ev.evidenceId], targetRevisionId: targetId,
    }, { operationId: this._opId('retract-st') }));
    if (staged) {
      return {
        status: 'pending_review', targetRevisionId: targetId, candidateId: stored.candidateId, evidenceId: ev.evidenceId, scope: targetSc.key,
        message: '核心层撤回已转入待审阅队列，请主人在「CCMS 记忆台」批准。',
      };
    }
    const { ch: cch } = this._open(role, targetSc, { lane, approvedCandidates: [stored.candidateId], manualTargets: [targetId] });
    const committed = this._io(role, () => cch.commit({ operationId: this._opId('retract-cm'), candidateId: stored.candidateId }));
    return { status: 'retracted', targetRevisionId: targetId, retractionRevisionId: committed.revisionId, evidenceId: ev.evidenceId, scope: targetSc.key };
  }

  // ───────────────────────────── Erasure ─────────────────────────────

  _buildErasureCoordinator(role) {
    const registrations = Object.fromEntries(
      ERASURE_EXTERNAL_KINDS.map((k) => [k, { notConfigured: true, reason: `Antigravity standalone plugin (${k} not mounted)`, verify: () => true }]),
    );
    const inv = createErasureInventory({
      surfcoreDir: this.storeDir,
      qqStateDir: path.join(this.storeDir, 'qq-unused'),
      registrations,
      includeRuntimeLogs: false,
    });
    const disc = inv.discover({ role: { id: role.roleId, dir: role.roleDir, epoch: 1 } });
    if (!disc.complete) {
      throw ccmsError('CCMS_ERASURE_INCOMPLETE', `Erasure inventory incomplete (${(disc.unmanagedCopies ?? []).length} unmanaged copies)`);
    }
    const owner = {};
    const coord = createMemoryErasureCoordinator({ ...disc, authorize: (u) => u === owner, now: this.now });
    return { coord, owner };
  }

  _planExpired(p) { return this.now() - p.createdAt > ERASE_PLAN_TTL_MS; }

  _pruneErasurePlans() {
    for (const [pid, item] of this.pendingErasurePlans.entries()) if (this._planExpired(item)) this.pendingErasurePlans.delete(pid);
  }

  _impact(plan) {
    const refs = plan.refs ?? {};
    const list = (k) => [...(refs[k] ?? [])];
    return {
      counts: {
        memoryIds: list('memoryIds').length,
        evidenceIds: list('evidenceIds').length,
        sourceIds: list('sourceIds').length,
        operationIds: list('operationIds').length,
        candidateIds: list('candidateIds').length,
        inventoryFiles: (plan.inventory ?? []).length,
      },
      memoryIds: list('memoryIds'),
      evidenceIds: list('evidenceIds'),
      sourceIds: list('sourceIds'),
      candidateIds: list('candidateIds'),
      operationIdsCount: list('operationIds').length,
      inventory: (plan.inventory ?? []).map((t) => ({ relative: t.relative, category: t.category })),
      unmanagedCopies: (plan.unmanagedCopies ?? []).length,
      relationshipEffects: (plan.relationshipEffects ?? []).length,
    };
  }

  _pendingPlansFor(roleId, scopeKey) {
    this._pruneErasurePlans();
    return [...this.pendingErasurePlans.values()].filter((p) => p.roleId === roleId && p.scopeKey === scopeKey).map((p) => ({
      planId: p.plan.id,
      digest: p.plan.digest,
      requestedBy: p.requestedBy,
      scope: p.scopeKey,
      selected: p.selected,
      createdAt: new Date(p.createdAt).toISOString(),
      expiresAt: new Date(p.createdAt + ERASE_PLAN_TTL_MS).toISOString(),
      impactSummary: this._impact(p.plan),
      affectedBackupCount: (p.affectedBackupNames ?? []).length,
      affectedBackupNames: p.affectedBackupNames ?? [],
      tierCopies: p.tierImpact?.tierCopies ?? null,
      crossScopeTierCopies: p.tierImpact?.crossScopeTierCopies ?? null,
      affectedCorruptTierFileCount: (p.tierImpact?.affectedCorruptTierFiles ?? []).length,
      affectedCorruptTierFiles: p.tierImpact?.affectedCorruptTierFiles ?? [],
    }));
  }

  /** Everything an erasure plan touches, resolved against the pre-erasure card (P0-2 / P1-8). */
  _erasureTargets(card, plan) {
    const refs = plan.refs ?? {};
    const list = (k) => [...(refs[k] ?? [])];
    const memoryIds = list('memoryIds');
    const evidenceIds = list('evidenceIds');
    const sourceIds = list('sourceIds');
    const candidateIds = list('candidateIds');
    const memSet = new Set(memoryIds);
    const rows = [...(card.records ?? []), ...(card.history ?? [])].filter((r) => memSet.has(r.id));
    const evMap = card.ccms?.evidence ?? {};
    const texts = [...new Set([...rows.map((r) => r.text), ...evidenceIds.map((e) => evMap[e]?.text)]
      .filter((t) => typeof t === 'string' && t.trim()))];
    const scopeIds = [...new Set(rows.map((r) => r.ccms?.scopeId ?? 'agy:private'))];
    // Scopes that could read the erased record (private/workspace: their own scope; shared: any).
    // Containment copies are purged only there; ID-linked and normalized EXACT copies are purged
    // in EVERY scope (R-1: a verbatim copy moved from private into workspace:x never survives).
    const copyScopes = scopeIds.includes('agy:shared') ? null : scopeIds;
    return { memoryIds, evidenceIds, sourceIds, candidateIds, texts, scopeIds, copyScopes };
  }

  _tierPurgeOpts(targets) {
    return { revisionIds: targets.memoryIds, candidateIds: targets.candidateIds, texts: targets.texts, scopeIds: targets.copyScopes };
  }

  /** R-1 + R-2: read-only tier-layer impact of an erasure plan (counts + basenames only). */
  _tierErasureImpact(roleId, targets) {
    let tierCopies = null;
    let crossScopeTierCopies = null;
    let tierStoreCorrupt = false;
    try {
      const p = this.tierStore.previewErased(roleId, this._tierPurgeOpts(targets));
      tierCopies = p.total;
      crossScopeTierCopies = p.crossScope;
    } catch (err) {
      if (err?.code !== 'CCMS_TIER_CORRUPT') throw err;
      tierStoreCorrupt = true;
    }
    let affectedCorruptTierFiles = [];
    try { affectedCorruptTierFiles = this.tierStore.listCorruptFiles(roleId); } catch { affectedCorruptTierFiles = []; }
    return { tierCopies, crossScopeTierCopies, tierStoreCorrupt, affectedCorruptTierFiles };
  }

  /** P0-2: backups of this role that still hold any erased ID / text. */
  _affectedBackups(roleId, targets) {
    return findAffectedBackups(this.dataDir, roleId, {
      ids: [...targets.memoryIds, ...targets.evidenceIds, ...targets.sourceIds, ...targets.candidateIds],
      texts: targets.texts.filter((t) => t.trim().length >= 6),
    });
  }

  /** Read-only preview. The model-facing result never includes the digest; only the
   * app-only UI can execute (P0-3). */
  erasePreview({ roleId = 'default', memoryIds, scope = 'private', caller = 'model' } = {}) {
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    if (!Array.isArray(memoryIds) || !memoryIds.length || memoryIds.length > 100) throw ccmsError('CCMS_INVALID', 'memoryIds must be a non-empty array (≤100)');
    const wanted = [...new Set(memoryIds.map((m) => boundedText(m, 'memoryId', 256)))];
    const role = this._role(id);
    if (!role) throw ccmsError('CCMS_NOT_FOUND', 'No memory exists for this role');
    const card = this._card(role);
    const rows = [...(card.records ?? []), ...(card.history ?? [])];
    for (const mid of wanted) {
      const row = rows.find((r) => r.id === mid);
      if (!row) throw ccmsError('CCMS_NOT_FOUND', `Memory not found: ${mid}`);
      const scopeId = row.ccms?.scopeId ?? 'agy:private';
      if (!this._inScope(sc, scopeId) || (row.ccms && !lanesFor(sc).includes(row.ccms.origin))) throw ccmsError('CCMS_SCOPE', `Memory ${mid} is outside caller scope ${sc.key}`);
    }
    const plan = this._io(role, () => {
      const { coord, owner } = this._buildErasureCoordinator(role);
      const p = coord.preview(owner, { memoryIds: wanted });
      this.pendingErasurePlans.set(p.id, { roleId: id, coord, owner, plan: p, createdAt: this.now(), scopeKey: sc.key, requestedBy: caller, selected: wanted });
      return p;
    });
    this._pruneErasurePlans();
    const targets = this._erasureTargets(card, plan);
    const affectedBackupNames = this._affectedBackups(id, targets);
    const tierImpact = this._tierErasureImpact(id, targets);
    const entry = this.pendingErasurePlans.get(plan.id);
    if (entry) {
      entry.affectedBackupNames = affectedBackupNames;
      entry.tierImpact = tierImpact;
    }
    const out = {
      status: 'preview_ready',
      roleId: id,
      scope: sc.key,
      planId: plan.id,
      selected: wanted,
      expiresAt: new Date(this.now() + ERASE_PLAN_TTL_MS).toISOString(),
      impactSummary: this._impact(plan),
      affectedBackupCount: affectedBackupNames.length,
      affectedBackupNames,
      tierCopies: tierImpact.tierCopies,
      crossScopeTierCopies: tierImpact.crossScopeTierCopies,
      ...(tierImpact.tierStoreCorrupt ? { tierStoreCorrupt: true } : {}),
      affectedCorruptTierFileCount: tierImpact.affectedCorruptTierFiles.length,
      affectedCorruptTierFiles: tierImpact.affectedCorruptTierFiles,
      coverage: ERASURE_COVERAGE_NOTE,
      warning: 'IRREVERSIBLE：执行后将永久清除上述整条关系闭包（含修订链、证据与来源）、' +
        `${tierImpact.tierCopies ?? '?'} 条短期/临时层副本（其中 ${tierImpact.crossScopeTierCopies ?? '?'} 条位于其他作用域的逐字副本）、` +
        `${tierImpact.affectedCorruptTierFiles.length} 个该角色已隔离的损坏短期层文件，` +
        `以及 ${affectedBackupNames.length} 份含被删内容的该角色逻辑备份；并写入 memory-erasure-barrier.json（屏障不进入备份，恢复旧快照也会被 MEMORY_REVOKED 阻断）。`,
    };
    if (caller === 'app') return { ...out, digest: plan.digest };
    return { ...out, nextStep: '模型无权执行真删。请提示主人打开「CCMS 记忆台 → 历史与删除屏障」，核对影响范围后点击红色确认按钮执行。' };
  }

  /** App-only. Single-use, digest-bound, 15-minute TTL. */
  eraseExecute({ planId, digest } = {}) {
    const pid = boundedText(planId, 'planId', 256);
    const dg = boundedText(digest, 'digest', 256);
    const pending = this.pendingErasurePlans.get(pid);
    if (!pending) throw ccmsError('CCMS_PLAN_EXPIRED', `Unknown, used or expired erasure planId: ${pid}. Run erase preview again.`);
    this.pendingErasurePlans.delete(pid); // single use, success or failure
    if (this._planExpired(pending)) throw ccmsError('CCMS_PLAN_EXPIRED', `Erasure plan expired after ${ERASE_PLAN_TTL_MS / 60_000} minutes. Run erase preview again.`);
    const a = Buffer.from(String(pending.plan.digest));
    const b = Buffer.from(dg);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw ccmsError('CCMS_PLAN_DIGEST', 'Erasure digest mismatch; plan discarded. Run erase preview again.');
    const role = this._role(pending.roleId);
    // P1-8: resolve every target (IDs, scopes, texts) BEFORE the irreversible step.
    const targets = this._erasureTargets(this._card(role), pending.plan);
    let rec;
    try { rec = this._io(role, () => pending.coord.execute(pending.owner, { planId: pid, digest: dg })); }
    finally { this.hybrid.invalidate(); } // Includes partial failures after the barrier was advanced.

    // The erasure above is irreversible and has succeeded. Secondary cleanup failures are
    // reported honestly as warnings instead of a misleading "erasure failed".
    const cleanupWarnings = [];
    let tierCopiesCleared = 0;
    let crossScopeTierCopiesCleared = 0;
    let tierCleanupOk = true;
    try {
      const r = this.tierStore.purgeErased(pending.roleId, this._tierPurgeOpts(targets));
      tierCopiesCleared = r.removed;
      crossScopeTierCopiesCleared = r.crossScopeRemoved;
    } catch (err) {
      tierCleanupOk = false;
      cleanupWarnings.push({ step: 'tier_cleanup', code: err?.code ?? 'CCMS_ERROR', message: '短期/临时层副本清理失败，请在记忆台手动删除或隔离后重试。' });
    }
    // R-2: quarantined corrupt tier files of this role may still hold the erased plaintext.
    let purgedCorruptTierFiles = [];
    let corruptTierPurgeOk = true;
    try {
      const r = this.tierStore.purgeCorruptFiles(pending.roleId);
      purgedCorruptTierFiles = r.purged;
      if (r.failed.length) {
        corruptTierPurgeOk = false;
        cleanupWarnings.push({
          step: 'corrupt_tier_purge',
          code: r.failed[0].code,
          files: r.failed.map((x) => x.name),
          message: '已隔离的损坏短期层文件（tiers/<角色>.corrupt-*.json）未能全部删除，请手动删除后重新检查。',
        });
      }
    } catch (err) {
      corruptTierPurgeOk = false;
      cleanupWarnings.push({ step: 'corrupt_tier_purge', code: err?.code ?? 'CCMS_ERROR', message: '已隔离的损坏短期层文件（tiers/<角色>.corrupt-*.json）清理失败，请手动删除后重新检查。' });
    }
    let purgedBackups = [];
    let backupPurgeOk = true;
    try {
      purgedBackups = purgeBackups(this.dataDir, pending.roleId, this._affectedBackups(pending.roleId, targets));
    } catch (err) {
      backupPurgeOk = false;
      cleanupWarnings.push({ step: 'backup_purge', code: err?.code ?? 'CCMS_ERROR', message: '含被删内容的旧逻辑备份清理失败，请手动删除 backups/ 下该角色的旧备份。' });
    }
    const barrier = readMemoryRevocations(role.paths);
    return {
      status: rec.status,
      erasureSucceeded: true,
      roleId: pending.roleId,
      planId: pid,
      jobId: rec.jobId,
      epoch: rec.epoch,
      barrierEpoch: barrier.epoch,
      revokedMemoryCount: (barrier.memoryIds ?? []).length,
      revokedEvidenceCount: (barrier.evidenceIds ?? []).length,
      tierCopiesCleared,
      crossScopeTierCopiesCleared,
      tierCleanupOk,
      purgedCorruptTierFiles,
      purgedCorruptTierFileCount: purgedCorruptTierFiles.length,
      corruptTierPurgeOk,
      purgedBackups,
      purgedBackupCount: purgedBackups.length,
      backupPurgeOk,
      cleanupWarnings,
      currentUseStopped: rec.currentUseStopped,
      onlineCleared: rec.onlineCleared,
      derivedCleared: rec.derivedCleared,
      controlledBackupsCleared: rec.controlledBackupsCleared,
      unmanagedCopies: rec.unmanagedCopies,
      completeWithinDeclaredInventory: rec.completeWithinDeclaredInventory,
      physicalMediaWipe: rec.physicalMediaWipe,
      summary: rec.summary,
      impactSummary: this._impact(pending.plan),
      coverage: ERASURE_COVERAGE_NOTE,
    };
  }

  verifyBarrierBlocksObject({ roleId = 'default', cardObject }) {
    const role = this._role(roleId);
    if (!role) return { blocked: false };
    try {
      assertMemoryObjectAllowed(role.paths, cardObject);
      return { blocked: false };
    } catch (err) {
      return { blocked: true, code: err?.code ?? 'BLOCKED', message: err?.message ?? String(err) };
    }
  }

  // ───────────────────────────── Growth ─────────────────────────────

  /** Growth (core/ccms-growth.js): ONE exact explicit owner instruction phrase
   * (e.g. 「以后请用英语回答」) is sufficient; trend feedback needs ≥ GROWTH_LIMITS.support
   * (3) independent observations inside a 7-day window. */
  growthManage({ roleId = 'default', action = 'status', field = 'language', evidenceTexts = [], targetRevisionId = null, caller = 'model' } = {}) {
    const id = assertRoleId(roleId);
    const fields = Object.keys(GROWTH_FIELDS);
    if (action === 'status') {
      const role = this._role(id);
      const view = role ? this._growthView(role) : { status: 'baseline', habits: [], advice: [] };
      return {
        ...view,
        supportedFields: fields,
        policy: this.readPolicy().growth,
        rules: `显式指令：1 条精确短语即可；趋势反馈：需 ≥${GROWTH_LIMITS.support} 条独立观察（${GROWTH_LIMITS.windowMs / 86400000} 天窗口内）。`,
      };
    }
    if (action === 'commit') {
      if (!fields.includes(field)) throw ccmsError('CCMS_INVALID', `Unsupported growth field: ${field}. Allowed: ${fields.join(', ')}`);
      if (!Array.isArray(evidenceTexts) || evidenceTexts.length < 1 || evidenceTexts.length > GROWTH_LIMITS.evidence) {
        throw ccmsError('CCMS_INVALID', `evidenceTexts must contain 1..${GROWTH_LIMITS.evidence} owner statements`);
      }
      const texts = evidenceTexts.map((t) => boundedText(t, 'evidenceText', 4000));
      const gates = this._gates();
      this._assertWritable(gates);
      if (!gates.policy.growth.enabled) return { status: 'not_eligible', field, reason: 'policy_disabled' };
      const sc = parseScope('private');
      this._assertHygiene(texts, { sc, sourceKind: 'owner_chat', gates });
      const role = this._role(id, { create: true });
      const evIds = [];
      for (const txt of texts) {
        const srcId = this._opId('growth-src');
        const { ch } = this._open(role, sc, { source: { id: srcId, text: txt } });
        evIds.push(this._io(role, () => ch.ingest(srcId, { operationId: this._opId('growth-ev') })).evidenceId);
      }
      const { ch: pch } = this._open(role, sc);
      const prep = this._io(role, () => pch.growthPrepare({ field, evidenceIds: evIds }));
      if (prep.status !== 'pending' || !prep.candidate?.id) {
        return { status: 'not_eligible', field, reason: prep.reason ?? 'Evidence did not establish a bounded growth habit' };
      }
      this._io(role, () => pch.growthStore({ operationId: this._opId('growth-st'), prepared: prep }));
      const decision = this._directCommitDecision({ caller, sourceKind: 'owner_chat', sc, gates });
      if (!decision.commit) {
        return { status: 'pending_review', field, candidateId: prep.candidate.id, change: prep.change ? { from: prep.change.from, to: prep.change.to, basis: prep.change.basis } : null, message: decision.reason };
      }
      const { ch: cch } = this._open(role, sc, { approvedCandidates: [prep.candidate.id] });
      const committed = this._io(role, () => cch.growthCommit({ operationId: this._opId('growth-cm'), prepared: prep }));
      const after = this._growthView(role);
      return { status: 'committed', field, revisionId: committed.revisionId, growthStatus: after.status, habits: after.habits, advice: after.advice };
    }
    if (action === 'revoke') {
      if (targetRevisionId) {
        const r = this.retractMemory({ roleId: id, targetRevisionId, reasonText: `Revoked growth habit ${targetRevisionId}`, scope: 'private', caller });
        const role = this._role(id);
        const after = role ? this._growthView(role) : { status: 'baseline', habits: [], advice: [] };
        return { status: r.status === 'retracted' ? 'revoked' : r.status, retraction: r, growthStatus: after.status, habits: after.habits, advice: after.advice };
      }
      // Turning growth OFF is the restrictive direction; the mode is preserved so the
      // owner can re-enable it in the UI without being stuck in `shadow` (P2-5).
      const next = this.writePolicy({ growth: { enabled: false } });
      return { status: 'growth_disabled', policy: next.growth };
    }
    throw ccmsError('CCMS_INVALID', `Unknown growth action: ${action} (expected status | commit | revoke)`);
  }

  // ───────────────────────────── Legacy ─────────────────────────────

  dryRunLegacyImport({ cardJsonPath, roleId = 'default' } = {}) {
    const id = assertRoleId(roleId);
    if (typeof cardJsonPath !== 'string' || !cardJsonPath.trim()) throw ccmsError('CCMS_INVALID', 'cardJsonPath is required');
    assertStoragePath(this.dataDir, cardJsonPath);
    const resolved = path.resolve(cardJsonPath);
    if (path.basename(resolved).toLowerCase() !== 'memory-card.json') throw ccmsError('CCMS_INVALID', '只允许预演文件名为 memory-card.json 的旧版记忆卡');
    let st;
    try { st = fs.lstatSync(resolved); } catch { throw ccmsError('CCMS_NOT_FOUND', 'Legacy memory-card.json not found'); }
    if (st.isSymbolicLink()) throw ccmsError('CCMS_FORBIDDEN', '拒绝符号链接');
    if (!st.isFile()) throw ccmsError('CCMS_INVALID', '目标不是普通文件');
    if (st.size > LEGACY_MAX_BYTES) throw ccmsError('CCMS_INVALID', `文件超过 ${LEGACY_MAX_BYTES / 1024 / 1024} MiB 上限`);
    const rawBytes = readFileWithRetrySync(resolved);
    if (rawBytes.length > LEGACY_MAX_BYTES) throw ccmsError('CCMS_INVALID', `文件超过 ${LEGACY_MAX_BYTES / 1024 / 1024} MiB 上限`);
    const beforeSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
    let parsed;
    try { parsed = JSON.parse(rawBytes.toString('utf8')); } catch { throw ccmsError('CCMS_INVALID', '文件不是合法 JSON（出于隐私不回显原文）'); }
    let report;
    try { report = dryRunLegacyMigration(parsed, { roleId: id }); } catch (err) {
      throw ccmsError(err?.code ?? 'CCMS_INVALID', '旧版记忆卡结构不合法（出于隐私不回显原文）');
    }
    // Never echo legacy bodies back to the model: keep counts, ids, blockers only.
    const entries = (report.entries ?? []).map((e) => ({
      revisionId: e.revisionId, location: e.location, revision: e.revision, unknown: e.unknown, blockers: e.blockers,
      canReview: e.canReview, needsContentEdit: e.needsContentEdit, contentChars: String(e.content?.text ?? '').length,
    }));
    return {
      readOnlyConfirmed: true,
      sourceFile: path.basename(resolved),
      sourceSha256: beforeSha,
      bytes: rawBytes.length,
      report: { mode: report.mode, counts: report.counts, unknown: report.unknown, conflicts: report.conflicts, canCommitFirstLedger: report.canCommitFirstLedger, entries: entries.slice(0, 200), entriesTruncated: entries.length > 200 },
    };
  }

  // ───────────────────────────── F-02 / F-04 / F-09 Tier Memories ─────────────────────────────

  _assertAppCaller(caller, what) {
    if (caller !== 'app') throw ccmsError('CCMS_APP_ONLY', `${what}只能由主人在「CCMS 记忆台」UI 中执行（app-only）。`);
  }

  /** P1-1: may this caller write a short-term / temporary entry into this scope? */
  _assertTierWriteAllowed({ caller, sc, sourceKind, gates }) {
    if (sourceKind === 'web_crawl' && !sc.isWorkspace) {
      throw ccmsError('CCMS_SCOPE_VIOLATION', `web_crawl 来源禁止写入 ${sc.key}；请使用 workspace:web-learn 等隔离学习区。`);
    }
    if (caller === 'app' || sc.isWorkspace) return;
    if (sourceKind === 'model_inferred') {
      throw ccmsError('CCMS_CORE_REVIEW_REQUIRED', `model_inferred 内容不能直接写入核心层 ${sc.key} 的短期/临时记忆（它们会每轮注入提示词却未经主人审阅）。请改用 ccms_propose_memory 进入待审阅队列，或把草稿写入 workspace:<name> 隔离区。`);
    }
    if (!gates.policy.ccms.allowChatDirectCommit) {
      throw ccmsError('CCMS_CORE_REVIEW_REQUIRED', `allowChatDirectCommit=false：对话内不能直接写入核心层 ${sc.key} 的短期/临时记忆。请改用 ccms_propose_memory（进入待审阅队列）或写入 workspace:<name>；主人也可在记忆台手动新增。`);
    }
  }

  /** P1-1: TTL resolution; model calls are capped to the default lifetimes (7 d / 3 h). */
  _tierTtl({ tier, ttlDays, ttlHours, caller }) {
    let ttlMs = null;
    let ttlCapped = false;
    const pick = (raw, unitMs, cap, label) => {
      let v = Number(raw);
      if (!Number.isFinite(v) || v <= 0) throw ccmsError('CCMS_INVALID', `${label} 必须是正数`);
      if (caller !== 'app' && v > cap) { v = cap; ttlCapped = true; }
      return v * unitMs;
    };
    if (tier === 'short_term') {
      ttlMs = ttlDays === null || ttlDays === undefined ? null : pick(ttlDays, 86_400_000, MODEL_TIER_TTL_CAP.shortTermDays, 'ttlDays');
    } else {
      ttlMs = ttlHours === null || ttlHours === undefined ? null : pick(ttlHours, 3_600_000, MODEL_TIER_TTL_CAP.temporaryHours, 'ttlHours');
    }
    return { ttlMs, ttlCapped };
  }

  _linkTierPromotion(roleId, link) {
    try { return this.tierStore.linkPromotion(roleId, link); } catch { return { linked: 0 }; } // link is best effort
  }

  addTierMemory({
    roleId = 'default',
    tier = 'short_term',
    text,
    scope = 'private',
    scene = null,
    sourceKind = 'owner_chat',
    sourceUrl = null,
    sourceTitle = null,
    kind = 'note',
    keywords = [],
    tags = [],
    tone = 'neutral',
    context = 'general',
    ttlDays = null,
    ttlHours = null,
    followupAt = null,
    mental = null,
    caller = 'model',
  } = {}) {
    const id = assertRoleId(roleId);
    const sc = promptScope(scope, scene);
    if (!SOURCE_KINDS.includes(sourceKind)) throw ccmsError('CCMS_INVALID', `sourceKind 必须是 ${SOURCE_KINDS.join(' | ')}`);
    if (caller === 'app' && sourceKind !== 'owner_chat') throw ccmsError('CCMS_INVALID', 'UI additions are always owner_chat');
    if (tier !== 'short_term' && tier !== 'temporary') throw ccmsError('CCMS_INVALID', "tier must be 'short_term' or 'temporary'");
    const memText = boundedText(text, 'text', 600);
    const followIso = isoInstant(followupAt, 'followupAt');
    if (mental !== null && mental !== undefined && (typeof mental !== 'object' || Array.isArray(mental))) throw ccmsError('CCMS_INVALID', 'mental must be an object');
    const kwList = Array.isArray(keywords) ? keywords.filter((k) => typeof k === 'string') : [];
    const tagList = Array.isArray(tags) ? tags.filter((k) => typeof k === 'string') : [];
    const gates = this._gates();
    this._assertWritable(gates);
    this._assertTierWriteAllowed({ caller, sc, sourceKind, gates });
    // P1-3: every free-text field that can reach a prompt passes the gate.
    const citation = webCitation(sourceKind, sourceUrl, sourceTitle);
    citationLocator(citation); // Require that this note will fit in long-term evidence on promotion.
    const textsToCheck = [memText, citation.sourceTitle, citation.sourceUrl, mental?.thought, mental?.mood, mental?.expectedReaction, ...kwList, ...tagList].filter((t) => typeof t === 'string');
    this._assertHygiene(textsToCheck, { sc, sourceKind, gates });
    const { ttlMs, ttlCapped } = this._tierTtl({ tier, ttlDays, ttlHours, caller });

    // F-03: Write-time keyword extraction merged with caller-supplied keywords
    const mergedKw = [...kwList, ...extractTokens(memText)];
    const item = this.tierStore.add(id, {
      tier,
      text: memText,
      scopeId: sc.scopeId,
      scopeKey: sc.key,
      sourceKind,
      ...citation,
      kind,
      keywords: mergedKw,
      tags: tagList,
      tone,
      context,
      ttlMs,
      followupAt: followIso,
      mental,
    });
    return {
      status: 'stored',
      item,
      ...(ttlCapped ? { ttlCapped: true, note: `模型写入的有效期已截断到默认上限（短期 ${MODEL_TIER_TTL_CAP.shortTermDays} 天 / 临时 ${MODEL_TIER_TTL_CAP.temporaryHours} 小时）；主人可在记忆台续期。` } : {}),
    };
  }

  listTierMemory({ roleId = 'default', scope = 'private', scene = null, tier = 'all', query = '', includeExpired = false, limit = 50 } = {}) {
    const id = assertRoleId(roleId);
    const sc = promptScope(scope, scene);
    if (!['all', 'short_term', 'temporary'].includes(tier)) throw ccmsError('CCMS_INVALID', "tier must be 'all' | 'short_term' | 'temporary'");
    const lim = Number(limit);
    if (!Number.isFinite(lim)) throw ccmsError('CCMS_INVALID', 'limit must be a finite number (1..200)');
    const max = Math.max(1, Math.min(200, Math.floor(lim)));
    const gates = this._gates();
    if (gates.memoryCardDisabled) {
      return { roleId: id, scope: sc.key, memoryCardDisabled: true, shortTerm: [], shortTermExpired: [], temporary: [], activeTotal: 0, expiredTotal: 0, total: 0 };
    }
    const { snap, corrupt } = this._tierSnapshot(id, sc);
    const rank = (arr) => {
      arr = arr.filter((row) => this._groupAllows(scene, sc, row));
      if (!query || !String(query).trim()) return arr;
      return arr
        .map((item) => ({ item, score: scoreMatch(item, query) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item);
    };
    const shortAll = tier === 'temporary' ? [] : rank(snap.shortTerm);
    const expiredAll = tier === 'temporary' ? [] : rank(snap.shortTermExpired);
    const tempAll = tier === 'short_term' ? [] : rank(snap.temporary);
    const shortTerm = shortAll.slice(0, max);
    const temporary = tempAll.slice(0, max);
    const shortTermExpired = includeExpired === true ? expiredAll.slice(0, max) : [];
    return {
      roleId: id,
      scope: sc.key,
      memoryCardDisabled: false,
      ...(corrupt ? { tierStoreCorrupt: true } : {}),
      shortTerm,
      shortTermExpired,
      temporary,
      activeTotal: shortAll.length + tempAll.length,
      expiredTotal: expiredAll.length,
      total: shortTerm.length + temporary.length,
      limit: max,
    };
  }

  renewTierMemory({ roleId = 'default', itemId, scope = 'private', scene = null, ttlDays = null, ttlHours = null, caller = 'model' } = {}) {
    const id = assertRoleId(roleId);
    const sc = promptScope(scope, scene);
    const iid = boundedText(itemId, 'itemId', 128);
    const gates = this._gates();
    this._assertWritable(gates);
    // P0-1 / P3: strict write-scope ownership; foreign and missing items look identical.
    const existing = this.tierStore.getById(id, iid, { scopeId: sc.scopeId });
    if (!existing) throw ccmsError('CCMS_NOT_FOUND', `Tier memory not found in this scope: ${iid}`);
    this._assertTierWriteAllowed({ caller, sc, sourceKind: existing.sourceKind, gates });
    const { ttlMs, ttlCapped } = this._tierTtl({ tier: existing.tier, ttlDays: ttlDays ?? (existing.tier === 'short_term' ? MODEL_TIER_TTL_CAP.shortTermDays : null), ttlHours: ttlHours ?? (existing.tier === 'temporary' ? MODEL_TIER_TTL_CAP.temporaryHours : null), caller });
    const renewed = this.tierStore.renew(id, existing.id, { scopeId: sc.scopeId, extendMs: ttlMs });
    return { status: 'renewed', item: renewed, ...(ttlCapped ? { ttlCapped: true } : {}) };
  }

  /** P0-1: physical deletion is owner-only (app), write-gated and strictly own-scope. */
  deleteTierMemory({ roleId = 'default', itemId, scope = 'private', caller = 'model' } = {}) {
    this._assertAppCaller(caller, '删除短期/临时记忆');
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    const iid = boundedText(itemId, 'itemId', 128);
    this._assertWritable(this._gates());
    const removed = this.tierStore.remove(id, iid, { scopeId: sc.scopeId });
    return { status: 'deleted', removedId: removed.id, tier: removed.tier, scope: sc.key };
  }

  purgeExpiredShortTerm({ roleId = 'default', scope = 'private', caller = 'model' } = {}) {
    this._assertAppCaller(caller, '清理已过期短期记忆');
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    this._assertWritable(this._gates());
    return { ...this.tierStore.purgeExpired(id, { scopeId: sc.scopeId }), scope: sc.key };
  }

  /** Promote a short-term or temporary item into Long-Term CCMS memory (app-only commit or pending review).
   * P2-7: the ORIGINAL sourceKind is preserved (never washed into owner_chat). */
  promoteTierMemory({ roleId = 'default', itemId, semanticKey, targetScope = null, scope = 'private', scene = null, commitNow = false, caller = 'model' } = {}) {
    const id = assertRoleId(roleId);
    const sc = promptScope(scope, scene);
    const iid = boundedText(itemId, 'itemId', 128);
    this._assertWritable(this._gates());
    const existing = this.tierStore.getById(id, iid, { scopeId: sc.scopeId });
    if (!existing) throw ccmsError('CCMS_NOT_FOUND', `Tier memory not found in this scope: ${iid}`);
    const destScope = targetScope == null ? sc : promptScope(targetScope, scene);
    if (destScope.key !== sc.key && caller !== 'app') throw ccmsError('CCMS_FORBIDDEN', 'Moving notes between scopes requires owner review');
    const external = existing.sourceKind === 'web_crawl' || existing.origin === 'reported';
    if ((external || sc.isWorkspace) && destScope.isPrivate) throw ccmsError('CCMS_FORBIDDEN', 'Workspace and web notes cannot be promoted into private');
    if (sc.isWorkspace && destScope.key === 'shared' && !external) throw ccmsError('CCMS_FORBIDDEN', 'Only web notes can be staged from a workspace to shared');
    const key = boundedText(semanticKey || `promoted:${existing.id}`, 'semanticKey', 160);
    const promoted = this.proposeMemory({
      roleId: id,
      text: existing.text,
      semanticKey: key,
      type: 'Fact',
      scope: destScope.key,
      sourceText: existing.text,
      sourceKind: external ? 'web_crawl' : existing.sourceKind,
      sourceUrl: existing.sourceUrl,
      sourceTitle: existing.sourceTitle,
      commitNow: caller === 'app' ? Boolean(commitNow) : false,
      caller,
      ownerPromotion: caller === 'app',
      promotionLocator: `ccms-tier:${existing.id}`,
    });
    const warnings = [];
    if (promoted.status === 'committed') {
      try {
        this.tierStore.remove(id, existing.id, { scopeId: sc.scopeId });
      } catch (err) {
        this._linkTierPromotion(id, { itemId: existing.id, revisionId: promoted.revisionId });
        warnings.push({ step: 'tier_remove_after_promote', code: err?.code ?? 'CCMS_ERROR' });
      }
    } else if (promoted.candidateId) {
      this._linkTierPromotion(id, { itemId: existing.id, candidateId: promoted.candidateId });
    }
    return { status: 'promoted', sourceTier: existing.tier, sourceItemId: existing.id, sourceKind: promoted.sourceKind, longTerm: promoted, ...(warnings.length ? { warnings } : {}) };
  }

  /** P2-4: app-only recovery for a corrupt tier file (moved aside, never deleted). */
  quarantineTierStore({ roleId = 'default', caller = 'model' } = {}) {
    this._assertAppCaller(caller, '隔离损坏的短期/临时记忆文件');
    const id = assertRoleId(roleId);
    return { status: 'tier_store_checked', roleId: id, ...this.tierStore.quarantineCorrupt(id) };
  }

  /** P1-2: app-only repair of a corrupt custom hygiene rules file. */
  resetHygieneRules({ caller = 'model' } = {}) {
    this._assertAppCaller(caller, '修复自定义过滤规则');
    return { status: 'hygiene_rules_checked', ...this.hygiene.resetCustomRules() };
  }

  // ───────────────────────────── F-11 Sandbox Batch Ops & F-07 Logical Backup ─────────────────────────────

  /** App-only F-11: clear EVERYTHING inside a workspace:* learning sandbox (NEVER private/shared).
   * P1-7: walks the card directly (no 100-record / 20000-char read window, no decay /
   * validity filtering), rejects every pending candidate of that scope, retracts every
   * current record in passes until none remain, clears the tier entries, and reports honest
   * remaining counts. */
  clearSandbox({ roleId = 'default', scope, caller = 'model' } = {}) {
    this._assertAppCaller(caller, '批量清空学习区');
    const id = assertRoleId(roleId);
    const sc = parseScope(scope);
    if (!sc.isWorkspace) {
      throw ccmsError('CCMS_FORBIDDEN', '批量清空仅允许用于 workspace:<name> 隔离学习区，禁止清空 private 或 shared！');
    }
    this._assertWritable(this._gates());
    const result = {
      status: 'sandbox_cleared', roleId: id, scope: sc.key,
      retractedRecords: 0, rejectedCandidates: 0, clearedTiers: { shortTerm: 0, temporary: 0 },
      remainingRecords: 0, remainingCandidates: 0, partialFailure: false,
    };
    const role = this._role(id);
    const OPEN = new Set(['pending', 'eligible', 'deferred']);
    const scan = () => {
      const card = this._card(role);
      return {
        records: (card.records ?? []).filter((r) => r.ccms?.scopeId === sc.scopeId),
        candidates: Object.values(card.ccms?.candidates ?? {}).filter((c) => c.scopeId === sc.scopeId && OPEN.has(c.status)),
      };
    };
    const reason = `主人在控制台批量清空学习区 ${sc.key}`;
    try {
      if (role) {
        for (let pass = 0; pass < 50; pass++) {
          const { records, candidates } = scan();
          if (!records.length && !candidates.length) break;
          for (const c of candidates) {
            const { ch } = this._open(role, sc, { lane: c.origin, approvedCandidates: [c.id] });
            this._io(role, () => ch.reviewCandidate({ operationId: this._opId('sb-reject'), candidateId: c.id, action: 'reject' }));
            result.rejectedCandidates += 1;
          }
          for (const r of records) {
            this.retractMemory({ roleId: id, targetRevisionId: r.id, scope: sc.key, caller: 'app', systemReason: reason });
            result.retractedRecords += 1;
          }
        }
      }
      const t = this.tierStore.clearScope(id, sc.scopeId);
      result.clearedTiers = { shortTerm: t.removedShortTerm, temporary: t.removedTemporary };
    } catch (err) {
      result.partialFailure = true;
      result.errorCode = err?.code ?? 'CCMS_ERROR';
    }
    if (role) {
      try {
        const left = scan();
        result.remainingRecords = left.records.length;
        result.remainingCandidates = left.candidates.length;
      } catch (err) {
        result.partialFailure = true;
        result.errorCode = result.errorCode ?? err?.code ?? 'CCMS_ERROR';
        result.remainingRecords = null;
        result.remainingCandidates = null;
      }
    }
    if (result.remainingRecords || result.remainingCandidates) result.partialFailure = true;
    if (result.partialFailure) {
      result.status = 'sandbox_partially_cleared';
      result.message = '批量清空未能全部完成：以上计数为已完成部分，学习区仍有剩余内容，请修复错误后重试。';
    }
    return result;
  }

  /** Stage an owner-selected workspace record for review. External records may go only to shared. */
  promoteSandboxRecord({ roleId = 'default', sourceScope, targetScope = 'private', targetRevisionId, caller = 'model' } = {}) {
    this._assertAppCaller(caller, '精选转正');
    const id = assertRoleId(roleId);
    const sc = parseScope(sourceScope);
    const dest = parseScope(targetScope);
    if (dest.isWorkspace) throw ccmsError('CCMS_INVALID', 'Curation requires a private or shared review queue');
    if (!sc.isWorkspace) throw ccmsError('CCMS_INVALID', 'sourceScope 必须是 workspace:<name> 隔离学习区');
    this._assertWritable(this._gates());
    const role = this._role(id);
    if (!role) throw ccmsError('CCMS_NOT_FOUND', `Active verified record not found: ${targetRevisionId}`);
    const { card, target } = this._findTarget(role, sc, boundedText(targetRevisionId, 'targetRevisionId', 256));
    if (target.ccms.scopeId !== sc.scopeId) throw ccmsError('CCMS_INVALID', `只能精选转正学习区 ${sc.key} 自己的条目`);
    const prov = this._provenance(card, target.ccms.evidenceIds ?? []);
    const external = prov.speakers.includes('crawler:web') || target.ccms.origin === 'reported';
    if (external && dest.isPrivate) {
      throw ccmsError('CCMS_SCOPE_VIOLATION', '外部来源只能提交到 shared 待审阅队列。');
    }
    const sourceKind = external ? 'web_crawl' : prov.sourceKind;
    if (!SOURCE_KINDS.includes(sourceKind)) {
      throw ccmsError('CCMS_INVALID', `该条目来源为 ${prov.sourceKind}，无法如实标注来源后转正；请在 private 手动新增。`);
    }
    const baseKey = target.ccms?.semanticKey || `learn-${target.id.slice(-8)}`;
    const key = external ? `curated:web:${target.id}` : `curated:${baseKey}`.slice(0, 160);
    const evidence = (target.ccms.evidenceIds ?? []).map((id) => card.ccms.evidence[id]).filter(Boolean);
    const original = evidence.find((ev) => ev.speakerId === 'crawler:web') ?? evidence[0];
    const staged = this.proposeMemory({
      roleId: id,
      text: target.text,
      semanticKey: key,
      type: PROPOSABLE_TYPES.includes(target.ccms?.type) ? target.ccms.type : 'Fact',
      scope: dest.key,
      sourceText: original?.text ?? target.text,
      sourceKind,
      ...evidenceCitation(original),
      promotionEvidence: original,
      commitNow: false,
      caller: 'app',
      ownerPromotion: true,
      promotionLocator: `ccms-sandbox:${sc.key}:${target.id}`,
    });
    return { status: `staged_to_${dest.key}_review`, targetScope: dest.key, sourceRevisionId: target.id, sourceKind, staged };
  }

  /** App-only F-07: logical consistency backup. P1-10: runs under the role's real kernel write
   * lock (core withMemoryLock) AND the tier-store lock, so every file is one consistent snapshot.
   * P0-2: the anti-resurrection barrier is referenced (epoch + SHA-256), never copied. */
  exportBackup({ roleId = 'default', caller = 'model' } = {}) {
    this._assertAppCaller(caller, '导出备份');
    const id = assertRoleId(roleId);
    const role = this._role(id);
    if (!role && !fs.existsSync(this.tierStore.fileFor(id))) {
      throw ccmsError('CCMS_NOT_FOUND', `角色 ${id} 尚无任何可备份的记忆数据`);
    }
    const run = () => this.tierStore.withLock(id, () => exportLogicalBackup({ dataDir: this.dataDir, storeDir: this.storeDir, roleId: id, now: this.now }));
    if (!role) return run();
    return this._io(role, () => withMemoryLock(role.paths, run));
  }
}
