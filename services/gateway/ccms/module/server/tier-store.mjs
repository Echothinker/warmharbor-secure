/**
 * F-02 + F-04 + F-05 + F-09 + F-15:
 * Plugin-layer lifecycle tier store for Short-Term (default 7 days) and Temporary (default 3 hours) memories.
 *
 * Stored in `<dataDir>/tiers/<roleId>.json` (strictly outside `<dataDir>/store/` so
 * frozen V2.2 erasure inventory over `store/` stays 100% clean and zero ledger capacity
 * is consumed for short-term/temporary/mental-log notes).
 *
 * Key invariants (v1.2.0 hardened):
 *  - Short-term memories default to 7 days; on expiry they are VIEWED as `expired`
 *    for a three-day grace period, when the owner can promote, renew or purge them.
 *    The next tier write removes notes past grace.
 *  - Temporary memories default to 3 hours; expired ones are hidden on read and physically
 *    swept only by the next explicit write. Supports `kind: 'note'` and KFC-inspired
 *    `kind: 'mental_log'` (`thought`, `mood`, `expectedReaction`, `decision` — F-09).
 *  - P2-3: `snapshot()` / `getById()` are STRICTLY read-only (zero disk writes). Every
 *    mutation runs under an exclusive `<file>.write-lock` (same format as the core lock)
 *    and re-checks mtime before the atomic rename (F-05: external hand edits are never clobbered).
 *  - P2-4: a corrupt file raises a sanitized `CCMS_TIER_CORRUPT` with ZERO file content.
 *  - P1-9: per-scope quotas; a full scope REJECTS new entries with `CCMS_TIER_CAPACITY_FULL`.
 *    Active entries are never evicted, and one scope can never push out another scope's entries.
 *  - v1.2.1 (R-3): isolated pools. `private` and `shared` each have a DEDICATED quota that no
 *    other scope can consume; all `workspace:*` scopes share a sandbox-only pool (plus a per-
 *    workspace cap and a cap on distinct workspaces). Filling the sandbox never blocks the owner.
 *  - v1.2.1 (R-1 / R-2): True Erasure purges verbatim (normalized exact) copies in EVERY scope and
 *    the role's quarantined `<roleId>.corrupt-*.json` files.
 *  - P0-1 / P3: write operations require strict ownership (`item.scopeId === scopeId`);
 *    a missing item and a foreign-scope item are indistinguishable (`CCMS_NOT_FOUND`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TONES, CONTEXTS, normalizeForMatch } from './content-hygiene.mjs';
import { readFileWithRetrySync, withFileLock, writeJsonAtomicSync } from './lock-recovery.mjs';
import { assertSafeId } from './storage-paths.mjs';

export const SHORT_TERM_DEFAULT_MS = 7 * 24 * 60 * 60_000; // 7 days
export const SHORT_TERM_MIN_MS = 1 * 24 * 60 * 60_000;     // 1 day
export const SHORT_TERM_MAX_MS = 90 * 24 * 60 * 60_000;    // 90 days
export const SHORT_TERM_GRACE_MS = 3 * 24 * 60 * 60_000;

export const TEMPORARY_DEFAULT_MS = 3 * 60 * 60_000;       // 3 hours
export const TEMPORARY_MIN_MS = 15 * 60_000;               // 15 minutes
export const TEMPORARY_MAX_MS = 24 * 60 * 60_000;          // 24 hours

export const TIER_KINDS = Object.freeze(['note', 'mental_log', 'expression']);
export const MENTAL_DECISIONS = Object.freeze(['reply', 'stay_quiet', 'interrupted', 'followup']);

/** P1-9 + R-3: isolated quotas (short-term counts active + expired entries, because expired
 * entries still inside the grace period occupy quota).
 *  - private / shared: dedicated reserves, never shared with any other scope.
 *  - workspace: per-workspace cap.
 *  - sandboxPool: combined cap across ALL `workspace:*` scopes + max distinct workspaces.
 * There is deliberately NO global cap spanning private/shared and the sandbox. */
export const TIER_QUOTAS = Object.freeze({
  private: Object.freeze({ shortTerm: 300, temporary: 100 }),
  shared: Object.freeze({ shortTerm: 200, temporary: 80 }),
  workspace: Object.freeze({ shortTerm: 100, temporary: 50 }),
  sandboxPool: Object.freeze({ shortTerm: 600, temporary: 200, maxWorkspaces: 20 }),
});

const isSandboxScope = (scopeId) => scopeId !== 'agy:private' && scopeId !== 'agy:shared';
/** R-2: `<roleId>.corrupt-<stamp>.json` as written by `quarantineCorrupt` (roleIds never contain '.'). */
const CORRUPT_NAME_RE = /^([a-z0-9][a-z0-9_-]{0,63})\.corrupt-[A-Za-z0-9_-]{1,96}\.json$/;

function makeErr(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function quotaFor(scopeId) {
  if (scopeId === 'agy:private') return TIER_QUOTAS.private;
  if (scopeId === 'agy:shared') return TIER_QUOTAS.shared;
  return TIER_QUOTAS.workspace;
}

function cleanTags(arr, max = 12) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim().slice(0, 48);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export class TierStore {
  constructor({ dataDir, now = () => Date.now() }) {
    this.dataDir = path.resolve(dataDir);
    this.tiersDir = path.join(this.dataDir, 'tiers');
    this.now = now;
    fs.mkdirSync(this.tiersDir, { recursive: true, mode: 0o700 });
    this._assertPlainDir(this.tiersDir);
  }

  fileFor(roleId) {
    this._assertPlainDir(this.tiersDir);
    return path.join(this.tiersDir, `${assertSafeId(roleId)}.json`);
  }

  _assertPlainDir(dir) {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw makeErr('CCMS_TIER_CORRUPT', 'Tier directory is not a plain directory (symlink / junction refused).');
  }

  _empty(roleId) {
    return { schemaVersion: 1, roleId, shortTerm: [], temporary: [] };
  }

  /** P2-4: sanitized read — a parse failure NEVER echoes file content. */
  _read(roleId) {
    const file = this.fileFor(roleId);
    let st;
    try {
      st = fs.lstatSync(file);
    } catch (err) {
      if (err?.code === 'ENOENT') return { data: this._empty(roleId), mtimeMs: null };
      throw makeErr('CCMS_TIER_CORRUPT', `Tier store for role ${roleId} is unreadable; quarantine it from the CCMS console.`);
    }
    if (!st.isFile()) throw makeErr('CCMS_TIER_CORRUPT', `Tier store for role ${roleId} is not a plain file; quarantine it from the CCMS console.`);
    let raw;
    try {
      raw = JSON.parse(readFileWithRetrySync(file, 'utf8'));
    } catch {
      throw makeErr('CCMS_TIER_CORRUPT', `Tier store for role ${roleId} is corrupt (invalid JSON); content withheld. Quarantine it from the CCMS console.`);
    }
    if (!isObj(raw) || (raw.shortTerm !== undefined && !Array.isArray(raw.shortTerm)) || (raw.temporary !== undefined && !Array.isArray(raw.temporary))
      || [...(raw.shortTerm ?? []), ...(raw.temporary ?? [])].some((x) => !isObj(x) || typeof x.id !== 'string' || typeof x.scopeId !== 'string')) {
      throw makeErr('CCMS_TIER_CORRUPT', `Tier store for role ${roleId} has an invalid structure; content withheld. Quarantine it from the CCMS console.`);
    }
    return {
      data: { schemaVersion: 1, roleId, shortTerm: raw.shortTerm ?? [], temporary: raw.temporary ?? [] },
      mtimeMs: st.mtimeMs,
    };
  }

  /** F-05: verify mtime before atomic write so concurrent external edits are never clobbered.
   * Only ever called while holding the tier write lock. */
  _write(roleId, data, expectedMtimeMs) {
    const file = this.fileFor(roleId);
    writeJsonAtomicSync(file, data, () => {
      if (expectedMtimeMs === undefined) return;
      const currentMtime = fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;
      if (currentMtime !== expectedMtimeMs) {
        throw makeErr('CCMS_STALE_VERSION', 'Tier store was modified concurrently on disk; please retry');
      }
    });
  }

  /** Exclusive write lock for one role's tier file (P2-3: zero TOCTOU between check and rename). */
  withLock(roleId, fn) {
    this._assertPlainDir(this.tiersDir);
    return withFileLock(this.fileFor(roleId), fn);
  }

  /** Read → mutate → write, all inside the lock. `mutate` returns { result, changed }. */
  _mutate(roleId, mutate) {
    return this.withLock(roleId, () => {
      const { data, mtimeMs } = this._read(roleId);
      const swept = this._sweep(data);
      const { result, changed } = mutate(data);
      if (changed || swept) this._write(roleId, data, mtimeMs);
      return result;
    });
  }

  _isExpired(item, t = this.now()) {
    return Date.parse(item.expiresAt) <= t;
  }

  _isPastGrace(item, t = this.now()) {
    return Date.parse(item.expiresAt) + SHORT_TERM_GRACE_MS <= t;
  }

  _purgeAtOf(item) {
    return new Date(Date.parse(item.expiresAt) + SHORT_TERM_GRACE_MS).toISOString();
  }

  /** Write-path lifecycle transition (only called inside the lock):
   *  - short-term:
   *      * expiresAt <= now < expiresAt + 3d grace → persisted as `expired` with `purgeAt` (owner can still promote / renew / delete);
   *      * now >= expiresAt + 3d grace → physically auto-purged, automatically freeing quota;
   *  - temporary: past expiresAt → physically swept immediately. */
  _sweep(data) {
    const t = this.now();
    let changed = false;
    const stBefore = data.shortTerm.length;
    data.shortTerm = data.shortTerm.filter((item) => !this._isPastGrace(item, t));
    if (data.shortTerm.length !== stBefore) changed = true;
    for (const item of data.shortTerm) {
      if (item.status === 'active' && this._isExpired(item, t)) {
        item.status = 'expired';
        item.expiredAt = new Date(t).toISOString();
        item.purgeAt = this._purgeAtOf(item);
        changed = true;
      } else if (item.status === 'expired' && !item.purgeAt) {
        item.purgeAt = this._purgeAtOf(item);
        changed = true;
      }
    }
    const before = data.temporary.length;
    data.temporary = data.temporary.filter((item) => !this._isExpired(item, t));
    return changed || data.temporary.length !== before;
  }

  /** Read-only, in-memory lifecycle view (P2-3: never writes). */
  _view(data) {
    const t = this.now();
    const shortTerm = data.shortTerm
      .filter((x) => !this._isPastGrace(x, t))
      .map((x) => (this._isExpired(x, t)
        ? { ...x, status: 'expired', expiredAt: x.expiredAt ?? x.expiresAt, purgeAt: x.purgeAt ?? this._purgeAtOf(x) }
        : x));
    const temporary = data.temporary.filter((x) => !this._isExpired(x, t));
    return { shortTerm, temporary };
  }

  /** Read-only view (never creates or modifies a file). Throws sanitized CCMS_TIER_CORRUPT. */
  snapshot(roleId, { allowedScopeIds = null, includeReported = true } = {}) {
    const { data } = this._read(roleId);
    const v = this._view(data);
    const inScope = (item) => (!allowedScopeIds || allowedScopeIds.includes(item.scopeId))
      && (includeReported || (item.sourceKind !== 'web_crawl' && item.origin !== 'reported'));
    const shortActive = v.shortTerm.filter((x) => x.status === 'active' && inScope(x));
    const shortExpired = v.shortTerm.filter((x) => x.status === 'expired' && inScope(x));
    const tempAll = v.temporary.filter(inScope);
    return {
      shortTerm: shortActive,
      shortTermExpired: shortExpired,
      temporary: tempAll,
      mentalLogs: tempAll.filter((x) => x.kind === 'mental_log'),
    };
  }

  /** P3: ownership-checked lookup. A missing item and a foreign-scope item both return null. */
  getById(roleId, itemId, { scopeId } = {}) {
    const { data } = this._read(roleId);
    const v = this._view(data);
    const item = v.shortTerm.find((x) => x.id === itemId) ?? v.temporary.find((x) => x.id === itemId) ?? null;
    if (!item) return null;
    if (scopeId !== undefined && item.scopeId !== scopeId) return null;
    return item;
  }

  _notFound(itemId) {
    return makeErr('CCMS_NOT_FOUND', `Tier memory not found in this scope: ${itemId}`);
  }

  add(roleId, {
    tier,
    text,
    scopeId,
    scopeKey,
    sourceKind = 'owner_chat',
    sourceUrl,
    sourceTitle,
    kind = 'note',
    keywords = [],
    tags = [],
    tone = 'neutral',
    context = 'general',
    ttlMs = null,
    followupAt = null,
    mental = null,
  }) {
    if (tier !== 'short_term' && tier !== 'temporary') {
      throw makeErr('CCMS_INVALID', `tier must be 'short_term' or 'temporary'`);
    }
    if (!TIER_KINDS.includes(kind)) {
      throw makeErr('CCMS_INVALID', `kind must be one of ${TIER_KINDS.join(', ')}`);
    }
    if (!TONES.includes(tone)) throw makeErr('CCMS_INVALID', `tone must be one of ${TONES.join(', ')}`);
    if (!CONTEXTS.includes(context)) throw makeErr('CCMS_INVALID', `context must be one of ${CONTEXTS.join(', ')}`);

    let effectiveTtl;
    if (tier === 'short_term') {
      effectiveTtl = ttlMs == null ? SHORT_TERM_DEFAULT_MS : Math.max(SHORT_TERM_MIN_MS, Math.min(SHORT_TERM_MAX_MS, Number(ttlMs)));
    } else {
      effectiveTtl = ttlMs == null ? TEMPORARY_DEFAULT_MS : Math.max(TEMPORARY_MIN_MS, Math.min(TEMPORARY_MAX_MS, Number(ttlMs)));
    }
    if (!Number.isFinite(effectiveTtl)) throw makeErr('CCMS_INVALID', 'Invalid ttlMs');

    let cleanMental = null;
    if (kind === 'mental_log') {
      const m = mental && typeof mental === 'object' ? mental : {};
      const decision = m.decision && MENTAL_DECISIONS.includes(m.decision) ? m.decision : 'reply';
      cleanMental = {
        thought: typeof m.thought === 'string' ? m.thought.trim().slice(0, 400) : text.slice(0, 400),
        mood: typeof m.mood === 'string' ? m.mood.trim().slice(0, 64) : 'calm',
        expectedReaction: typeof m.expectedReaction === 'string' ? m.expectedReaction.trim().slice(0, 200) : null,
        decision,
      };
    }

    return this._mutate(roleId, (data) => {
      const t = this.now();
      // P1-9: quota check AFTER the expired-temporary sweep, scoped to the target scope only.
      const list = tier === 'short_term' ? data.shortTerm : data.temporary;
      const key = tier === 'short_term' ? 'shortTerm' : 'temporary';
      const limit = quotaFor(scopeId)[key];
      const inScope = list.filter((x) => x.scopeId === scopeId);
      const expiredInScope = tier === 'short_term' ? inScope.filter((x) => x.status === 'expired').length : 0;
      const full = (reason, detail, extra = {}) => makeErr(
        'CCMS_TIER_CAPACITY_FULL',
        `${tier === 'short_term' ? '短期' : '临时'}记忆在 ${scopeKey} 已达容量上限（${detail}）。` +
        '为遵守「永不静默硬删」承诺，新条目被拒绝且未挤掉任何已有条目；请主人在「CCMS 记忆台 → 短期与临时」升格、删除或清理已过期条目后重试。',
        { reason, scopeCount: inScope.length, scopeLimit: limit, expiredInScope, ...extra },
      );
      if (inScope.length >= limit) throw full('scope_full', `作用域 ${inScope.length}/${limit}`);
      // R-3: the sandbox pool only ever counts workspace:* entries, so private / shared keep
      // their full dedicated reserves no matter how many workspaces get filled.
      if (isSandboxScope(scopeId)) {
        const pool = TIER_QUOTAS.sandboxPool;
        const poolCount = list.filter((x) => isSandboxScope(x.scopeId)).length;
        const workspaces = new Set([...data.shortTerm, ...data.temporary].map((x) => x.scopeId).filter(isSandboxScope));
        const poolExtra = { poolCount, poolLimit: pool[key], workspaceCount: workspaces.size, maxWorkspaces: pool.maxWorkspaces };
        if (poolCount >= pool[key]) {
          throw full('sandbox_pool_full', `全部学习区合计 ${poolCount}/${pool[key]}；private / shared 有独立额度，不受影响`, poolExtra);
        }
        if (!workspaces.has(scopeId) && workspaces.size >= pool.maxWorkspaces) {
          throw full('sandbox_workspace_limit', `学习区数量 ${workspaces.size}/${pool.maxWorkspaces}；请先清空不再使用的学习区`, poolExtra);
        }
      }
      const item = {
        id: `${tier === 'short_term' ? 'st' : 'tmp'}_${crypto.randomBytes(10).toString('hex')}`,
        tier,
        kind,
        status: 'active',
        text: String(text).trim().slice(0, 600),
        scopeId,
        scopeKey,
        sourceKind,
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(sourceTitle ? { sourceTitle } : {}),
        origin: sourceKind === 'web_crawl' ? 'reported' : 'real',
        tone,
        context,
        keywords: cleanTags(keywords, 16),
        tags: cleanTags(tags, 12),
        createdAt: new Date(t).toISOString(),
        updatedAt: new Date(t).toISOString(),
        expiresAt: new Date(t + effectiveTtl).toISOString(),
        ttlMs: effectiveTtl,
        ...(followupAt ? { followupAt } : {}),
        ...(cleanMental ? { mental: cleanMental } : {}),
      };
      list.push(item);
      return { result: item, changed: true };
    });
  }

  renew(roleId, itemId, { scopeId, extendMs = SHORT_TERM_DEFAULT_MS } = {}) {
    return this._mutate(roleId, (data) => {
      const item = data.shortTerm.find((x) => x.id === itemId) ?? data.temporary.find((x) => x.id === itemId);
      if (!item || item.scopeId !== scopeId) throw this._notFound(itemId);
      const t = this.now();
      const bounded = item.tier === 'short_term'
        ? Math.max(SHORT_TERM_MIN_MS, Math.min(SHORT_TERM_MAX_MS, Number(extendMs) || SHORT_TERM_DEFAULT_MS))
        : Math.max(TEMPORARY_MIN_MS, Math.min(TEMPORARY_MAX_MS, Number(extendMs) || TEMPORARY_DEFAULT_MS));
      item.status = 'active';
      delete item.expiredAt;
      delete item.purgeAt;
      item.updatedAt = new Date(t).toISOString();
      item.expiresAt = new Date(t + bounded).toISOString();
      item.ttlMs = bounded;
      return { result: { ...item }, changed: true };
    });
  }

  remove(roleId, itemId, { scopeId } = {}) {
    return this._mutate(roleId, (data) => {
      for (const key of ['shortTerm', 'temporary']) {
        const idx = data[key].findIndex((x) => x.id === itemId);
        if (idx >= 0) {
          if (data[key][idx].scopeId !== scopeId) throw this._notFound(itemId);
          const [removed] = data[key].splice(idx, 1);
          return { result: removed, changed: true };
        }
      }
      throw this._notFound(itemId);
    });
  }

  /** Purge expired short-term entries of exactly one scope (owner action). */
  purgeExpired(roleId, { scopeId } = {}) {
    if (!fs.existsSync(this.fileFor(roleId))) return { purged: 0 };
    return this._mutate(roleId, (data) => {
      const before = data.shortTerm.length;
      data.shortTerm = data.shortTerm.filter((x) => !(x.status === 'expired' && x.scopeId === scopeId));
      const purged = before - data.shortTerm.length;
      return { result: { purged }, changed: purged > 0 };
    });
  }

  /** Purge all tier items inside a specific workspace sandbox scope (F-11). */
  clearScope(roleId, scopeId) {
    if (!fs.existsSync(this.fileFor(roleId))) return { removedShortTerm: 0, removedTemporary: 0 };
    return this._mutate(roleId, (data) => {
      const stBefore = data.shortTerm.length;
      const tmpBefore = data.temporary.length;
      data.shortTerm = data.shortTerm.filter((x) => x.scopeId !== scopeId);
      data.temporary = data.temporary.filter((x) => x.scopeId !== scopeId);
      const removedShortTerm = stBefore - data.shortTerm.length;
      const removedTemporary = tmpBefore - data.temporary.length;
      return { result: { removedShortTerm, removedTemporary }, changed: Boolean(removedShortTerm || removedTemporary) };
    });
  }

  /** P1-8: record the long-term link of a promoted tier entry (candidate staged → revision committed). */
  linkPromotion(roleId, { itemId = null, candidateId = null, revisionId = null } = {}) {
    if (!fs.existsSync(this.fileFor(roleId))) return { linked: 0 };
    return this._mutate(roleId, (data) => {
      let linked = 0;
      for (const item of [...data.shortTerm, ...data.temporary]) {
        const hit = (itemId && item.id === itemId) || (candidateId && item.promotedCandidateId === candidateId);
        if (!hit) continue;
        if (candidateId) item.promotedCandidateId = candidateId;
        if (revisionId) item.promotedRevisionId = revisionId;
        item.updatedAt = new Date(this.now()).toISOString();
        linked += 1;
      }
      return { result: { linked }, changed: linked > 0 };
    });
  }

  /**
   * P1-8 + R-1: classifier for tier copies of erased content. Returns a function mapping an
   * item to `null` (keep) or `{ crossScope }` (purge):
   *  - EVERY scope: entries linked by `promotedRevisionId` / `promotedCandidateId` to erased IDs,
   *    and normalized EXACT copies of an erased text (a verbatim copy moved into another scope).
   *  - Inside `scopeIds` only (scopes that could read the erased record; `null` = all): also
   *    normalized containment in either direction (min 4 normalized chars to avoid trivial matches).
   * Containment is deliberately NOT applied across scopes, to avoid false-positive partial
   * substring collisions in unrelated workspaces. Heavy paraphrases are never detected.
   */
  _erasedMatcher({ revisionIds = [], candidateIds = [], texts = [], scopeIds = null } = {}) {
    const revSet = new Set(revisionIds);
    const candSet = new Set(candidateIds);
    const exact = new Set(texts.filter((t) => typeof t === 'string').map((t) => normalizeForMatch(t)).filter(Boolean));
    const needles = [...exact].filter((t) => t.length >= 4);
    const readable = (sid) => scopeIds === null || scopeIds.includes(sid);
    const hayOf = (item) => [item.text, item.mental?.thought, item.mental?.expectedReaction]
      .filter((t) => typeof t === 'string' && t).map((t) => normalizeForMatch(t)).filter(Boolean);
    return (item) => {
      const crossScope = !readable(item.scopeId);
      if (item.promotedRevisionId && revSet.has(item.promotedRevisionId)) return { crossScope };
      if (item.promotedCandidateId && candSet.has(item.promotedCandidateId)) return { crossScope };
      const hay = hayOf(item);
      if (hay.some((h) => exact.has(h))) return { crossScope };
      if (!crossScope && needles.length && hay.some((h) => needles.some((n) => h.includes(n) || (h.length >= 4 && n.includes(h))))) {
        return { crossScope };
      }
      return null;
    };
  }

  /** R-1: read-only count of what `purgeErased` would remove (zero disk writes). */
  previewErased(roleId, opts = {}) {
    if (!fs.existsSync(this.fileFor(roleId))) return { total: 0, crossScope: 0 };
    const { data } = this._read(roleId);
    const match = this._erasedMatcher(opts);
    let total = 0;
    let crossScope = 0;
    for (const item of [...data.shortTerm, ...data.temporary]) {
      const m = match(item);
      if (!m) continue;
      total += 1;
      if (m.crossScope) crossScope += 1;
    }
    return { total, crossScope };
  }

  /** P1-8 + R-1: after True Erasure, purge tier copies of erased content (see `_erasedMatcher`). */
  purgeErased(roleId, opts = {}) {
    if (!fs.existsSync(this.fileFor(roleId))) return { removed: 0, crossScopeRemoved: 0 };
    const match = this._erasedMatcher(opts);
    return this._mutate(roleId, (data) => {
      let removed = 0;
      let crossScopeRemoved = 0;
      for (const key of ['shortTerm', 'temporary']) {
        data[key] = data[key].filter((x) => {
          const m = match(x);
          if (!m) return true;
          removed += 1;
          if (m.crossScope) crossScopeRemoved += 1;
          return false;
        });
      }
      return { result: { removed, crossScopeRemoved }, changed: removed > 0 };
    });
  }

  /**
   * R-2: quarantined tier files of exactly this role (`tiers/<roleId>.corrupt-*.json`).
   * Only plain regular files directly inside `tiers/` (no symlinks / junctions / directories).
   * Returns basenames only — never absolute local paths.
   */
  listCorruptFiles(roleId) {
    this._assertPlainDir(this.tiersDir);
    const out = [];
    for (const name of fs.readdirSync(this.tiersDir)) {
      const m = CORRUPT_NAME_RE.exec(name);
      if (!m || m[1] !== roleId) continue;
      const full = path.resolve(this.tiersDir, name);
      if (path.dirname(full) !== this.tiersDir) continue;
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      out.push(name);
    }
    return out.sort();
  }

  /** R-2: True Erasure deletes this role's quarantined corrupt tier files (under the tier lock).
   * Returns deleted basenames; per-file failures are collected in `failed`, never thrown. */
  purgeCorruptFiles(roleId) {
    return this.withLock(roleId, () => {
      const purged = [];
      const failed = [];
      for (const name of this.listCorruptFiles(roleId)) {
        const full = path.join(this.tiersDir, name);
        try {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          fs.unlinkSync(full);
          purged.push(name);
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
          failed.push({ name, code: err?.code ?? 'CCMS_ERROR' });
        }
      }
      return { purged, failed };
    });
  }

  /** P2-4: app-only recovery — move a corrupt tier file aside and start clean. Never deletes
   * (only an owner-confirmed True Erasure of this role later purges the quarantined file, R-2). */
  quarantineCorrupt(roleId) {
    const file = this.fileFor(roleId);
    return this.withLock(roleId, () => {
      try {
        this._read(roleId);
        return { quarantined: false, reason: 'not_corrupt' };
      } catch (err) {
        if (err?.code !== 'CCMS_TIER_CORRUPT') throw err;
      }
      const st = fs.lstatSync(file);
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
      const target = path.join(this.tiersDir, `${roleId}.corrupt-${stamp}-${crypto.randomBytes(2).toString('hex')}.json`);
      if (st.isSymbolicLink()) fs.unlinkSync(file); // never follow; just drop the link itself
      else if (st.isFile()) fs.renameSync(file, target);
      else throw makeErr('CCMS_INVALID', `Tier store path for ${roleId} is a directory; manual repair required.`);
      this._write(roleId, this._empty(roleId));
      return { quarantined: true, quarantinedTo: st.isFile() ? `tiers/${path.basename(target)}` : null };
    });
  }
}
