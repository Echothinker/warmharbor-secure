/**
 * F-01 + F-03 + F-06:
 *  - F-03 Write-time keyword / CJK 2-gram / tag / tone / context indexing (0-LLM recall).
 *  - F-01 Inhibition of Return (borrowed from mnemosyne_memory): cooldown exclusion for records
 *    recently injected within the active session, with automatic full-set fallback.
 *  - F-06 L0 Compact Summary projection (borrowed from lore_kb) paired with on-demand L2 evidence lookup.
 */

const STOPWORDS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '一个', '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那',
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was', 'were', 'not', 'but', 'have', 'has', 'had', 'you', 'your',
]);

/** The display form cannot change the direction of surrounding labels. */
export function stripDisplayControls(text) {
  return text.replace(/[\p{Bidi_Control}\u200b\u2060\ufeff]/gu, '');
}

/** Preserve verbatim strings when parsed, including the Unicode separators JSON leaves literal. */
export function referenceJson(data, indent) {
  return JSON.stringify(data, null, indent).replace(/[\p{Bidi_Control}\u007f-\u009f\u200b\u2028\u2029\u2060\ufeff]/gu,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** Extract normalized Latin words + CJK 2-grams for 0-LLM write-time keyword matching. */
export function extractTokens(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const lower = text.toLowerCase();
  const tokens = new Set();

  // ASCII / Latin words (>= 2 chars)
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_-]{1,31}/g)) {
    if (!STOPWORDS.has(m[0])) tokens.add(m[0]);
  }
  // CJK contiguous runs -> 2-grams (and 3-grams for short phrases)
  for (const m of lower.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    if (run.length <= 4 && !STOPWORDS.has(run)) tokens.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOPWORDS.has(bg)) tokens.add(bg);
    }
  }
  return [...tokens].slice(0, 48);
}

/**
 * Score a record or tier entry against a query string using write-time keywords,
 * tags, tone, context, semanticKey, and CJK 2-gram overlap (0 LLM calls).
 */
export function scoreMatch(item, query) {
  if (!query || !String(query).trim()) return 1;
  const q = String(query).trim().toLowerCase();
  const text = String(item.text ?? '').toLowerCase();
  const key = String(item.semanticKey ?? '').toLowerCase();
  const kw = (item.keywords ?? []).map((x) => String(x).toLowerCase());
  const tags = (item.tags ?? []).map((x) => String(x).toLowerCase());
  const meta = [item.tone, item.context, item.kind].filter(Boolean).map((x) => String(x).toLowerCase());

  let score = 0;
  if (text.includes(q)) score += 10;
  if (key && key.includes(q)) score += 8;
  if (kw.some((k) => k === q || k.includes(q) || q.includes(k))) score += 7;
  if (tags.some((t) => t === q || t.includes(q) || q.includes(t))) score += 6;
  if (meta.some((m) => m === q)) score += 4;

  const qTokens = extractTokens(q);
  if (qTokens.length) {
    const itemTokens = new Set([...extractTokens(text), ...kw, ...tags]);
    let hits = 0;
    for (const qt of qTokens) {
      if (itemTokens.has(qt) || text.includes(qt)) hits += 1;
    }
    if (hits > 0) score += Math.min(6, (hits / qTokens.length) * 6);
  }
  return score;
}

/** F-06: Compact L0 summary projection to keep model context lean. */
export function toL0Summary(rec, maxChars = 140) {
  const txt = String(rec.text ?? '');
  const summary = txt.length > maxChars ? `${txt.slice(0, maxChars - 1)}…` : txt;
  return {
    id: rec.id,
    tier: rec.tier ?? 'long_term',
    type: rec.type ?? rec.kind ?? 'Fact',
    semanticKey: rec.semanticKey ?? null,
    scopeId: rec.scopeId ?? null,
    sourceKind: rec.sourceKind ?? 'unknown',
    ...(rec.tone ? { tone: rec.tone } : {}),
    ...(rec.context ? { context: rec.context } : {}),
    ...(rec.keywords?.length ? { keywords: rec.keywords.slice(0, 8) } : {}),
    ...(rec.expiresAt ? { expiresAt: rec.expiresAt } : {}),
    summary,
    truncated: txt.length > maxChars,
    evidenceCount: (rec.evidenceIds ?? []).length,
    evidenceIds: rec.evidenceIds ?? [],
  };
}

/**
 * F-01: Inhibition of Return tracker per (roleId, scopeKey).
 *
 * Honest semantics (v1.2.0): a *cooldown exclusion* for records recently injected within
 * the active session. On an unqueried turn, items injected in the last `cooldownTurns`
 * turns are excluded so fresh context surfaces; if EVERY candidate is cooling down, the
 * tracker falls back to the full set (`fallback: true`, `inhibitedIds: []`) so the prompt
 * never goes empty just because of the cooldown. A query (or `bypass`) disables it.
 *
 * P3: buckets are an LRU bounded by `maxBuckets` and idle buckets expire after `ttlMs`,
 * so model-chosen workspace names cannot grow memory without bound.
 */
export class InhibitionTracker {
  constructor({ cooldownTurns = 3, ttlMs = 10 * 60_000, maxBuckets = 64, now = () => Date.now() } = {}) {
    this.cooldownTurns = cooldownTurns;
    this.ttlMs = ttlMs;
    this.maxBuckets = maxBuckets;
    this.now = now;
    this.buckets = new Map(); // `${roleId}::${scopeKey}` -> { turn, touchedAt, seen: Map<id, { turn, at }> }
  }

  _pruneBuckets() {
    const t = this.now();
    for (const [k, b] of this.buckets) if (t - b.touchedAt > this.ttlMs) this.buckets.delete(k);
    while (this.buckets.size > this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value); // oldest first
  }

  _bucket(roleId, scopeKey, { create = true } = {}) {
    const k = `${roleId}::${scopeKey}`;
    let b = this.buckets.get(k);
    if (b) {
      this.buckets.delete(k); // LRU: move to the most-recent end
      this.buckets.set(k, b);
    } else if (create) {
      b = { turn: 0, touchedAt: this.now(), seen: new Map() };
      this.buckets.set(k, b);
      this._pruneBuckets();
    }
    return b ?? null;
  }

  isInhibited(roleId, scopeKey, id) {
    const b = this._bucket(roleId, scopeKey, { create: false });
    if (!b) return false;
    const entry = b.seen.get(id);
    if (!entry) return false;
    if (this.now() - entry.at > this.ttlMs) {
      b.seen.delete(id);
      return false;
    }
    return (b.turn - entry.turn) < this.cooldownTurns;
  }

  /**
   * Partition items into fresh vs cooling-down. Returns:
   *  - `ordered`: the items that should be considered this turn (fresh only, or all on fallback);
   *  - `inhibitedIds`: ONLY the IDs actually excluded this turn (empty on fallback/bypass);
   *  - `fallback`: true when every item was cooling down and all were kept anyway.
   */
  apply(roleId, scopeKey, items, { bypass = false } = {}) {
    if (bypass || !items.length) return { ordered: items, inhibitedIds: [], fallback: false };
    const fresh = [];
    const cooled = [];
    for (const item of items) (this.isInhibited(roleId, scopeKey, item.id) ? cooled : fresh).push(item);
    if (!cooled.length) return { ordered: items, inhibitedIds: [], fallback: false };
    if (!fresh.length) return { ordered: items, inhibitedIds: [], fallback: true };
    return { ordered: fresh, inhibitedIds: cooled.map((x) => x.id), fallback: false };
  }

  /** Record the IDs actually injected into this prompt turn. */
  recordTurn(roleId, scopeKey, injectedIds) {
    const b = this._bucket(roleId, scopeKey);
    b.turn += 1;
    const t = this.now();
    b.touchedAt = t;
    for (const id of injectedIds) {
      b.seen.set(id, { turn: b.turn, at: t });
    }
    // Prune stale entries
    for (const [id, info] of b.seen.entries()) {
      if (t - info.at > this.ttlMs || (b.turn - info.turn) >= this.cooldownTurns * 2) {
        b.seen.delete(id);
      }
    }
  }
}
