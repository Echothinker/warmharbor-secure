import { createHash } from 'node:crypto';
import { scoreMatch } from './recall-index.mjs';

const BGE_URL = 'http://127.0.0.1:14665/v1/embeddings';
const BACKOFF_MS = 30_000;
const CACHE_LIMIT = 512;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_HEALTH_BYTES = 8192;
const MIN_SEMANTIC_SIMILARITY = 0.5;
export const HYBRID_WINDOW = 12; // The installed CPU server embeds inputs sequentially.

/** Pin localhost to IPv4. Validate the literal authority before URL normalization. */
function loopbackUrl(raw) {
  if (typeof raw !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:\/|$)/i.test(raw)
      || /[\\\s#]/.test(raw)) throw new Error('CCMS embedding URL must be HTTP on 127.0.0.1 or localhost');
  const url = new URL(raw);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.username || url.password) throw new Error('Invalid CCMS embedding authority');
  url.hostname = '127.0.0.1';
  return url.href;
}

function unitVector(values) {
  if (!Array.isArray(values) || !values.length || values.length > 4096 || !values.every(Number.isFinite)) throw new Error('Invalid embedding');
  const norm = Math.hypot(...values);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('Invalid embedding norm');
  return values.map((v) => v / norm);
}

function vectorsByIndex(body, count) {
  if (!Array.isArray(body?.data) || body.data.length !== count) throw new Error('Incomplete embedding batch');
  const vectors = new Array(count);
  for (const row of body.data) {
    if (!Number.isInteger(row?.index) || row.index < 0 || row.index >= count || vectors[row.index]) throw new Error('Invalid embedding index');
    vectors[row.index] = unitVector(row.embedding);
  }
  return vectors;
}

async function readBoundedJson(response, limit) {
  if (!response.ok || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Embedding response unavailable or too large');
  }
  const chunks = [];
  let bytes = 0;
  // Count decoded bytes too. A streamed or compressed response can omit the size.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error('Embedding response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}

/** Each engine owns its cache. Switching endpoint, role, or erasure generation drops it.
 * The map identity also prevents late responses from repopulating an invalidated cache. */
export class HybridRecall {
  #vectors = new Map();
  #barrier = null;
  #context = null;
  #endpoint = null;
  #retryAt = 0;
  #probe = null;
  #ready = false;

  invalidate() {
    this.#context = null;
    this.#vectors = new Map();
  }

  observeBarrier(roleId, { epoch, token, pendingJobId }) {
    const identity = JSON.stringify([roleId, epoch, token]);
    if (pendingJobId || identity !== this.#barrier) this.invalidate();
    this.#barrier = identity;
  }

  available(setting = process.env.CCMS_EMBED_URL, { rejectInvalid = false } = {}) {
    if (!setting || setting === 'off') return false;
    // Node can route native fetch through an environment proxy in this mode.
    if (process.env.NODE_USE_ENV_PROXY === '1' || [...process.execArgv, process.env.NODE_OPTIONS ?? ''].some((v) => v.includes('--use-env-proxy'))) return false;
    let url;
    try { url = loopbackUrl(setting === 'auto' ? BGE_URL : setting); }
    catch (error) {
      if (rejectInvalid) throw error;
      return false;
    }
    if (url !== this.#endpoint) {
      this.invalidate();
      this.#endpoint = url;
      this.#retryAt = 0;
      this.#probe = null;
      this.#ready = false;
    }
    if (Date.now() < this.#retryAt) return false;
    if (setting !== 'auto' || this.#ready) return true;
    if (!this.#probe) {
      // First auto request stays lexical while a text-free local health check runs.
      const probe = fetch(new URL('/health', url), { redirect: 'error', signal: AbortSignal.timeout(500) })
        .then(async (r) => {
          if ((await readBoundedJson(r, MAX_HEALTH_BYTES)).model !== 'bge-small-zh-v1.5') throw new Error('BGE unavailable');
          if (this.#probe === probe) this.#ready = true;
        })
        .catch(() => { if (this.#probe === probe) this.#retryAt = Date.now() + BACKOFF_MS; })
        .finally(() => { if (this.#probe === probe) this.#probe = null; });
      this.#probe = probe;
    }
    return false;
  }

  async rerank({ query, items, roleId = 'default', barrierEpoch, embedUrl = process.env.CCMS_EMBED_URL,
    timeoutMs = 500, fallback = items, isCurrent = () => true }) {
    const context = JSON.stringify([roleId, barrierEpoch, embedUrl]);
    if (context !== this.#context) this.invalidate();
    if (!Number.isSafeInteger(barrierEpoch) || barrierEpoch < 0 || !query?.trim() || !items.length || !this.available(embedUrl, { rejectInvalid: true })) return fallback;
    this.#context = context;
    const cache = this.#vectors;
    const url = this.#endpoint;
    const input = [query];
    const rows = items.slice(0, HYBRID_WINDOW).map((item) => {
      const hash = createHash('sha256').update(item.text).digest('hex');
      const key = JSON.stringify([roleId, barrierEpoch, item.id, item.revision ?? item.updatedAt ?? 0, hash]);
      const vector = cache.get(key);
      if (vector) {
        cache.delete(key);
        cache.set(key, vector);
      }
      return { item, key, vector, index: vector ? -1 : input.push(item.text) - 1 };
    });
    let batch;
    try {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(500, Math.floor(timeoutMs) || 500)));
      const response = await fetch(url, { method: 'POST', redirect: 'error', signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'bge-small-zh-v1.5', input }) });
      batch = vectorsByIndex(await readBoundedJson(response, MAX_BATCH_BYTES), input.length);
      if (rows.some((r) => (r.vector ?? batch[r.index]).length !== batch[0].length)) throw new Error('Embedding dimensions changed');
    } catch {
      if (url === this.#endpoint) {
        this.#ready = false;
        this.#retryAt = Date.now() + BACKOFF_MS;
      }
      return fallback;
    }
    if (cache !== this.#vectors) return fallback;
    if (!isCurrent()) { this.invalidate(); return fallback; }
    const ranked = [];
    for (const { item, key, vector, index } of rows) {
      const v = vector ?? batch[index];
      if (!vector) cache.set(key, v);
      const similarity = v.reduce((sum, value, i) => sum + value * batch[0][i], 0);
      const lexical = scoreMatch(item, query);
      if (lexical > 0 || similarity >= MIN_SEMANTIC_SIMILARITY) ranked.push({ item, score: similarity + Math.min(lexical / 10, 1) * 0.35 });
    }
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
    return ranked.sort((a, b) => b.score - a.score).map((r) => r.item);
  }
}

const standalone = new HybridRecall();
export function hybridRerank(options) {
  return standalone.rerank(options);
}
