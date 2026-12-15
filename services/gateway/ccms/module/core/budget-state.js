// Existing token-usage-state.json remains the sole account. Reservations are
// holds inside it, and settlement updates its existing categories/sessions.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { loadState, saveState } from './scoped-state.mjs';
import { realClock } from './runtime-clock.js';
import { stateFileOf, budgetFileOf, dailyFileOf, readBudget, writeDailyUsage, localDayKey, normalizeUsage,
  reservationUsageOf, budgetReadiness, CATEGORY_SCOPES } from './token-budget.js';
import { priceUsage, resolvePriceTable, totalTokensOf, normalizeUsage as normalizeBuckets } from './model-prices.js';

const error = (code, message) => Object.assign(new Error(message), { code });
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const utc = now => new Date(now).toISOString();
const MAX_REQUESTS = 4096;
function empty() { return { version: 1, day: null, updatedAt: 0, categories: Object.fromEntries(CATEGORY_SCOPES.map(scope => [scope, { cost: 0, tokens: 0 }])), sessions: {} }; }
function validate(state) {
  // Historic bootstrap fixtures/old empty collector files contain no category
  // or session entries. They may be re-enumerated, never treated as ready.
  const legacyUninitialized = !state._budget && state.categories && state.sessions
    && Object.keys(state.categories).length === 0 && Object.keys(state.sessions).length === 0;
  if (state.version !== 1 || !state.categories || typeof state.categories !== 'object' || Array.isArray(state.categories)
    || !state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions)
    || (!legacyUninitialized && !CATEGORY_SCOPES.every(scope => Object.hasOwn(state.categories, scope)))) throw Error('Invalid budget state');
  for (const entry of Object.values(state.categories)) if (!entry || !Number.isFinite(entry.cost) || entry.cost < 0 || !Number.isSafeInteger(entry.tokens) || entry.tokens < 0) throw Error('Invalid recorded usage');
  const meta = state._budget;
  if (!meta) return;
  if (meta.version !== 1 || !Number.isSafeInteger(meta.collectorRevision) || meta.collectorRevision < 0 || !meta.reservations || typeof meta.reservations !== 'object' || Array.isArray(meta.reservations) || !['uninitialized', 'pending', 'ready'].includes(meta.publication?.phase)
    || typeof meta.budgetKnown !== 'boolean' || typeof meta.collectorReady !== 'boolean') throw Error('Invalid budget coordination state');
  if (meta.publication.phase !== 'uninitialized' && meta.publication.revision !== meta.collectorRevision) throw Error('Invalid publication revision');
  if (meta.billingTimeZone !== zone()) throw error('BUDGET_TIMEZONE', 'Billing timezone differs from the existing ledger');
  if (Object.keys(meta.reservations).length > MAX_REQUESTS) throw Error('Reservation receipts exceed bound');
  for (const [id, row] of Object.entries(meta.reservations)) {
    if (!row || !/^[a-f0-9]{64}$/.test(id) || hash(row.requestId) !== id || !CATEGORY_SCOPES.includes(row.category)
      || !['reserved', 'started', 'uncertain', 'settled', 'cancelled'].includes(row.status)
      || !Number.isSafeInteger(row.ceiling?.tokens) || row.ceiling.tokens <= 0 || !Number.isFinite(row.ceiling?.cny) || row.ceiling.cny <= 0
      || typeof row.model !== 'string' || row.accounting !== 'external') throw Error('Invalid reservation receipt');
    if (row.fingerprint !== hash({ requestId: row.requestId, category: row.category, ceiling: row.ceiling, model: row.model, accounting: row.accounting })) throw Error('Reservation intent changed');
    if (['settled', 'cancelled'].includes(row.status) && !row.receipt) throw Error('Final reservation missing settlement receipt');
  }
  reservationUsageOf(state);
}
export function loadBudgetState(dir) {
  if (!fs.existsSync(stateFileOf(dir)) && fs.existsSync(dailyFileOf(dir))) throw error('BUDGET_STATE_MISSING', 'Existing daily account proves this is not first initialization; restore authoritative state');
  const state = loadState(stateFileOf(dir), { empty, validate });
  if (!state._budget && fs.existsSync(dailyFileOf(dir))) {
    const daily = JSON.parse(fs.readFileSync(dailyFileOf(dir), 'utf8'));
    if (daily.publicationRevision !== undefined) throw error('BUDGET_STATE_MISSING', 'Authoritative reservation metadata missing from an already published account');
  }
  return state;
}
function metaOf(state, dir) {
  state._budget ??= { version: 1, collectorRevision: 0, billingTimeZone: zone(),
    budgetKnown: fs.existsSync(budgetFileOf(dir)), collectorReady: false, publication: { phase: 'uninitialized' }, reservations: {} };
  return state._budget;
}
function change(dir, mutate) {
  // CAS retries only replay pure local intentions; no provider call occurs here.
  for (let n = 0; n < 4; n++) {
    const state = loadBudgetState(dir); const meta = metaOf(state, dir);
    const result = mutate(state, meta);
    if (result?.readOnly) return result.value;
    try { saveState(stateFileOf(dir), state, { validate }); return result; }
    catch (e) { if (e.code !== 'STATE_CONFLICT' || n === 3) throw e; }
  }
}
const markerFile = dir => stateFileOf(dir) + '.publish-pending';
function beginPublication(dir, ownerId) {
  if (!ownerId) throw error('BUDGET_OWNER', 'Trusted publisher identity required');
  fs.mkdirSync(dir, { recursive: true });
  const file = markerFile(dir);
  if (fs.existsSync(file)) {
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (marker.ownerId !== ownerId) throw error('BUDGET_RECOVERY_REQUIRED', 'Unresolved publication belongs to another collector; preserve and inspect it');
    return { ...marker, recovered: true };
  }
  const marker = { version: 1, ownerId, pid: process.pid, nonce: crypto.randomUUID(), atUTC: utc(realClock.now()) };
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(marker)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return marker;
}
function finishPublication(dir, marker) {
  if (marker.recovered) {
    const log = stateFileOf(dir) + '.recovery.jsonl';
    if (fs.existsSync(log) && fs.statSync(log).size > 1024 * 1024) throw error('BUDGET_RECOVERY_LIMIT', 'Recovery evidence requires controlled archival');
    const fd = fs.openSync(log, 'a', 0o600);
    try { fs.writeSync(fd, JSON.stringify({ ...marker, restoredAtUTC: utc(realClock.now()), action: 'same-owner-explicit-retry' }) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  }
  fs.unlinkSync(markerFile(dir));
}
export function publishBudgetSnapshot(dir, snapshot, expectedRevision, now = realClock.now(), { ready = true, ownerId } = {}) {
  const marker = beginPublication(dir, ownerId);
  const revision = change(dir, (state, meta) => {
    if (meta.collectorRevision !== expectedRevision) throw error('BUDGET_CONFLICT', 'Collector changed in another process; restart/reconcile before writing');
    Object.assign(state, snapshot); meta.collectorRevision++;
    meta.budgetKnown ||= fs.existsSync(budgetFileOf(dir));
    meta.collectorReady = ready === true;
    if (ready && ownerId) meta.heartbeat = { ownerId, pid: process.pid, at: realClock.now(), atUTC: utc(realClock.now()), revoked: false };
    meta.publication = { phase: 'pending', atUTC: utc(now), revision: meta.collectorRevision };
    return meta.collectorRevision;
  });
  try { repairBudgetPublication(dir, now, { ownerId }); finishPublication(dir, marker); }
  catch (e) { e.committedCollectorRevision = revision; throw e; }
  return revision;
}
export function repairBudgetPublication(dir, now = realClock.now(), { ownerId } = {}) {
  if (fs.existsSync(markerFile(dir))) {
    const marker = JSON.parse(fs.readFileSync(markerFile(dir), 'utf8'));
    if (marker.ownerId !== ownerId) throw error('BUDGET_RECOVERY_REQUIRED', 'Pending collector publication requires its owner or inspected recovery');
  }
  const state = loadBudgetState(dir), meta = state._budget;
  if (!meta || meta.publication.phase === 'uninitialized') throw error('BUDGET_NOT_READY', 'Budget has not been published');
  const revision = meta.collectorRevision;
  writeDailyUsage(dir, state.categories, { at: now, day: state.day, source: 'surfcore-plugin',
    sessions: Object.fromEntries(Object.entries(state.sessions).map(([id, value]) => [id, value.category])), publicationRevision: revision });
  return change(dir, (current, latest) => {
    if (latest.collectorRevision !== revision) throw error('BUDGET_CONFLICT', 'Publication changed while deriving daily view');
    latest.publication = { phase: latest.collectorReady === false ? 'pending' : 'ready', atUTC: utc(now), revision };
    return { committed: true, ready: latest.collectorReady !== false, revision, durability: 'file-fsync-before-rename' };
  });
}
export function assertBudgetReady(state, now = realClock.now()) {
  validate(state);
  if (state._budget?.publication?.phase !== 'ready' || state._budget.collectorReady !== true) throw error('BUDGET_NOT_READY', 'Budget publication is pending or unavailable');
  if (state.day !== localDayKey(now)) throw error('BUDGET_STALE', 'Real billing day requires collector reconciliation');
  if (state._budget.haltReason) throw error('BUDGET_HALTED', state._budget.haltReason);
  if (!budgetReadiness(state)?.available) throw error('BUDGET_NOT_READY', 'Real collector heartbeat unavailable, expired or revoked');
  return state;
}
export function touchBudgetHeartbeat(dir, ownerId, { revoke = false } = {}) {
  const first = loadBudgetState(dir)._budget;
  if (!first?.heartbeat || first.heartbeat.ownerId !== ownerId) return { owner: false };
  if (!revoke && first.heartbeat.revoked) return { ready: false, revoked: true };
  // Only explicit persist retry can clear a publication failure. A heartbeat
  // must not turn an old snapshot healthy just because its owner is alive.
  if (fs.existsSync(markerFile(dir))) return { ready: false, publicationPending: true };
  if (!revoke && (first.publication.phase !== 'ready' || !first.collectorReady)) return { ready: false };
  const marker = beginPublication(dir, ownerId);
  const result = change(dir, (state, meta) => {
    if (!meta.heartbeat || meta.heartbeat.ownerId !== ownerId) return { readOnly: true, value: { owner: false } };
    if (!revoke && (meta.publication.phase !== 'ready' || !meta.collectorReady)) return { readOnly: true, value: { ready: false } };
    meta.heartbeat = { ...meta.heartbeat, at: realClock.now(), atUTC: utc(realClock.now()), revoked: revoke };
    return { committed: true, owner: true, revoked: revoke };
  });
  finishPublication(dir, marker);
  return result;
}
export function effectiveBudgetUsage(state) {
  const actual = normalizeUsage(state.categories), reserved = reservationUsageOf(state);
  return { actual, reserved, effective: normalizeUsage(Object.fromEntries(CATEGORY_SCOPES.map(scope => [scope, {
    cost: actual[scope].cost + reserved[scope].cost, tokens: actual[scope].tokens + reserved[scope].tokens,
  }])) ) };
}
function identity(requestId) {
  if (typeof requestId !== 'string' || !requestId || requestId.length > 240) throw error('BUDGET_REQUEST', 'Stable bounded requestId required');
  return hash(requestId);
}
export function createBudgetReservations({ dir, now = realClock.now, priceTable = () => resolvePriceTable({}) } = {}) {
  if (!dir) throw TypeError('Existing account directory required');
  const read = () => assertBudgetReady(loadBudgetState(dir), now());
  function reserve({ requestId, category, ceiling, model, accounting = 'external' } = {}) {
    const id = identity(requestId);
    if (!CATEGORY_SCOPES.includes(category) || accounting !== 'external') throw error('BUDGET_REQUEST', 'Supported accounting is external in an existing category');
    if (!Number.isSafeInteger(ceiling?.tokens) || ceiling.tokens <= 0 || !Number.isFinite(ceiling?.cny) || ceiling.cny <= 0 || typeof model !== 'string' || !model) throw error('BUDGET_REQUEST', 'Explicit finite request ceiling and model required');
    if (!Object.hasOwn(priceTable().models ?? {}, model)) throw error('BUDGET_PRICE_UNKNOWN', 'Reserved model has no explicit configured price');
    const intent = { requestId, category, ceiling: { tokens: ceiling.tokens, cny: ceiling.cny }, model, accounting }, fingerprint = hash(intent);
    return change(dir, (state, meta) => {
      assertBudgetReady(state, now());
      const old = meta.reservations[id];
      if (old) {
        if (old.fingerprint !== fingerprint) throw error('BUDGET_REQUEST', 'Request ID reused with a different budget intent');
        return { readOnly: true, value: { requestId, status: old.status, duplicate: true, committed: true } };
      }
      if (Object.keys(meta.reservations).length >= MAX_REQUESTS) throw error('BUDGET_LIMIT', 'Reservation receipts full; controlled archival required');
      const limits = readBudget(dir), usage = effectiveBudgetUsage(state).effective;
      let bounded = false;
      for (const scope of [category, 'total']) for (const [unit, amount] of [['cny', ceiling.cny], ['tokens', ceiling.tokens]]) {
        const limit = limits[scope][unit]; if (!(limit > 0)) continue;
        bounded = true;
        if (usage[scope][unit === 'cny' ? 'cost' : 'tokens'] + amount > limit + (unit === 'cny' ? 1e-9 : 0)) throw error('BUDGET_LIMIT', 'Committed usage plus outstanding holds exceeds the request budget');
      }
      if (!bounded) throw error('BUDGET_UNBOUNDED', 'New API reservations require an explicitly finite hard limit');
      meta.reservations[id] = { ...intent, fingerprint, status: 'reserved', createdAtUTC: utc(now()), billingDay: state.day };
      return { requestId, status: 'reserved', duplicate: false, committed: true };
    });
  }
  function startReservation(requestId) {
    const id = identity(requestId);
    return change(dir, (state, meta) => {
      assertBudgetReady(state, now()); const limits = readBudget(dir);
      const row = meta.reservations[id]; if (!row) throw error('BUDGET_REQUEST', 'Reservation missing');
      if (row.status !== 'reserved') return { readOnly: true, value: { requestId, canDispatch: false, status: row.status, duplicate: true } };
      const effective = effectiveBudgetUsage(state).effective;
      for (const scope of [row.category, 'total']) for (const [unit, field] of [['cny', 'cost'], ['tokens', 'tokens']]) {
        if (limits[scope][unit] > 0 && effective[scope][field] > limits[scope][unit] + (unit === 'cny' ? 1e-9 : 0)) throw error('BUDGET_LIMIT', 'Budget was reduced after reservation');
      }
      row.status = 'started'; row.startedAtUTC = utc(now());
      return { requestId, canDispatch: true, status: 'started', duplicate: false, committed: true };
    });
  }
  function settleReservation({ requestId, usage, model, outcome = 'completed' } = {}) {
    if (fs.existsSync(markerFile(dir))) throw error('BUDGET_RECOVERY_REQUIRED', 'Collector publication must recover before accepting a settlement');
    const id = identity(requestId), at = now();
    const fingerprint = hash({ requestId, usage: usage ?? null, model: model ?? null, outcome });
    const result = change(dir, (state, meta) => {
      // A prior settlement can be retried after projection failure, but no new
      // usage is accepted until the real billing day matches.
      if (state.day !== localDayKey(at)) throw error('BUDGET_STALE', 'Real billing day requires collector reconciliation');
      const row = meta.reservations[id]; if (!row) throw error('BUDGET_REQUEST', 'Reservation missing');
      if (row.receipt) {
        if (row.receipt.fingerprint !== fingerprint) throw error('BUDGET_REQUEST', 'Settlement replay changed its facts');
        return { readOnly: true, value: { ...row.receipt.result, duplicate: true } };
      }
      if (outcome === 'uncertain') {
        if (row.status !== 'started' && row.status !== 'uncertain') throw error('BUDGET_REQUEST', 'Only dispatched work can be uncertain');
        row.status = 'uncertain'; row.uncertainAtUTC = utc(at);
        return { requestId, status: 'uncertain', committed: true, holdRetained: true };
      }
      if (outcome === 'cancelled-before-send') {
        if (row.status !== 'reserved') throw error('BUDGET_REQUEST', 'Dispatched or uncertain work cannot be refunded as unsent');
        row.status = 'cancelled';
      } else if (outcome === 'completed') {
        if (!['started', 'uncertain'].includes(row.status)) throw error('BUDGET_REQUEST', 'Completion requires a recorded dispatch');
        const keys = ['cacheMiss', 'cacheHit', 'cacheWrite', 'output', 'uncachedInputTokens', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
        if (!usage || typeof usage !== 'object' || !keys.some(key => Object.hasOwn(usage, key)) || keys.some(key => Object.hasOwn(usage, key) && (!Number.isSafeInteger(usage[key]) || usage[key] < 0)) || model !== row.model) throw error('BUDGET_REQUEST', 'Provider usage and the reserved model are required');
        const buckets = normalizeBuckets(usage);
        const priced = priceUsage(buckets, { model, at, table: priceTable() }), tokens = totalTokensOf(buckets), cost = priced.cost.total;
        if (!Number.isFinite(cost) || cost < 0) throw error('BUDGET_REQUEST', 'Actual price is unavailable');
        const bucket = state.categories[row.category] ??= { cost: 0, tokens: 0 };
        bucket.cost += cost; bucket.tokens += tokens;
        state.sessions[`ccms-external:${id}`] = { category: row.category, createdAt: at, lastSeenAt: at, seen: buckets, dayTokens: tokens, dayCost: cost, lastSeq: -1, model, title: 'CCMS external request' };
        row.status = 'settled'; row.actual = { cost, tokens }; row.exceededCeiling = cost > row.ceiling.cny + 1e-9 || tokens > row.ceiling.tokens;
        if (row.exceededCeiling) meta.haltReason = 'Actual provider usage exceeded the reserved request ceiling; review required';
        meta.collectorRevision++;
        meta.publication = { phase: 'pending', revision: meta.collectorRevision, atUTC: utc(at) };
      } else throw error('BUDGET_REQUEST', 'Unknown settlement outcome');
      row.settledAtUTC = utc(at);
      const receipt = { requestId, status: row.status, actual: row.actual ?? null, exceededCeiling: row.exceededCeiling ?? false, committed: true, duplicate: false };
      row.receipt = { fingerprint, result: receipt };
      return receipt;
    });
    if (loadBudgetState(dir)._budget.publication.phase === 'pending') repairBudgetPublication(dir, at);
    return result;
  }
  return { reserve, startReservation, settleReservation, snapshot: () => effectiveBudgetUsage(read()), repairPublication: () => repairBudgetPublication(dir, now()) };
}
