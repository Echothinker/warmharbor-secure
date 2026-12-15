/**
 * Plugin-layer file I/O and crash recovery for the frozen V2.2 storage lock.
 *
 * core/memory-storage.js creates `memory-card.json.write-lock` with `wx` and
 * writes `{pid, token, createdAt}` into it. If the owning process is killed
 * while holding the lock, the file survives and every later read/write fails
 * with "记忆写入中或锁待人工恢复". The frozen core is never modified; this helper
 * only runs BEFORE a kernel call, outside any lock held by this process.
 *
 *  - A lock whose PID no longer exists (process.kill(pid, 0) -> ESRCH) is moved
 *    (never deleted) into `<memoryDir>/_quarantine/` so it stays auditable.
 *  - A lock that cannot be parsed is only treated as stale once it is older
 *    than `staleUnreadableMs` (crash between create and write).
 *  - A live PID (or EPERM) is treated as busy and left untouched.
 *  - Transient cross-process contention is retried with bounded jitter.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Synchronous sleep: the frozen core is synchronous, so retries must be too. */
export function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, Math.max(0, Math.floor(ms)));
}

const isSharingError = (err) => ['EPERM', 'EBUSY', 'EACCES'].includes(err?.code);

function withWindowsSharingRetry(operation) {
  for (let retries = 0; ; retries++) {
    try { return operation(); } catch (err) {
      if (process.platform !== 'win32' || !isSharingError(err) || retries === 8) throw err;
      sleepSync(4 * (retries + 1)); // 4, 8, …, 32 ms (144 ms total).
    }
  }
}

export function readFileWithRetrySync(file, options) {
  return withWindowsSharingRetry(() => fs.readFileSync(file, options));
}

/** Stage once. A Windows reader can briefly deny the final atomic rename. */
export function writeFileAtomicSync(file, contents, beforeReplace) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    withWindowsSharingRetry(() => {
      beforeReplace?.();
      fs.renameSync(tmp, file);
    });
  } catch (err) {
    try { withWindowsSharingRetry(() => fs.rmSync(tmp, { force: true })); }
    catch (cleanupError) { err.cleanupError = cleanupError; }
    throw err;
  }
}

export function writeJsonAtomicSync(file, value, beforeReplace) {
  writeFileAtomicSync(file, JSON.stringify(value, null, 2) + '\n', beforeReplace);
}

export const LOCK_RETRY = Object.freeze({ attempts: 15, budgetMs: 1300, minJitterMs: 20, maxJitterMs: 80 });

const BUSY_MESSAGES = [
  '记忆写入中或锁待人工恢复',
  '另一个进程正在写入记忆',
  '记忆读取期间发生写入',
  '记忆版本冲突',
  '记忆事务待恢复',
];

export function isLockBusyError(err, jsonPath) {
  if (!err) return false;
  if (err.code === 'EEXIST' && /\.write-lock$/i.test(String(err.path ?? ''))) return true;
  // NTFS can deny a new exclusive open while a reader still holds the deleted lock.
  if (process.platform === 'win32' && jsonPath && err.syscall === 'open'
      && err.path === `${jsonPath}.write-lock` && isSharingError(err)) return true;
  const msg = String(err.message ?? '');
  return BUSY_MESSAGES.some((m) => msg.includes(m));
}

export function isProcessAlive(pid) {
  if (pid === process.pid) return true; // R-5: our own live PID must never be quarantined as dead (safe under nested locks)
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    return true; // EPERM or anything unexpected: conservatively assume alive
  }
}

/**
 * @returns {{state:'absent'|'busy'|'foreign'|'recovered', pid?:number|null, quarantinedTo?:string}}
 */
export function recoverStaleWriteLock(jsonPath, { staleUnreadableMs = 15_000, now = Date.now } = {}) {
  const lock = `${jsonPath}.write-lock`;
  let st;
  try {
    st = fs.lstatSync(lock);
  } catch (err) {
    if (err?.code === 'ENOENT') return { state: 'absent' };
    if (process.platform === 'win32' && isSharingError(err)) return { state: 'busy', pid: null };
    throw err;
  }
  if (!st.isFile()) return { state: 'foreign' }; // directory / symlink: never touch
  let raw;
  try {
    raw = fs.readFileSync(lock, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { state: 'absent' };
    if (isSharingError(err)) return { state: 'busy', pid: null };
    throw err;
  }
  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  const pid = Number.isSafeInteger(info?.pid) && info.pid > 0 ? info.pid : null;
  const dead = pid === null ? now() - st.mtimeMs > staleUnreadableMs : !isProcessAlive(pid);
  if (!dead) return { state: 'busy', pid };

  const qdir = path.join(path.dirname(jsonPath), '_quarantine');
  fs.mkdirSync(qdir, { recursive: true });
  if (!fs.lstatSync(qdir).isDirectory()) throw Object.assign(new Error('Lock quarantine must be a plain directory'), { code: 'CCMS_FORBIDDEN' });
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  const target = path.join(qdir, `${path.basename(lock)}.${stamp}.pid-${pid ?? 'unknown'}.${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.renameSync(lock, target);
  } catch (err) {
    if (err?.code === 'ENOENT') return { state: 'absent' };
    if (isSharingError(err)) return { state: 'busy', pid };
    throw err;
  }
  // Guard the tiny race where a live writer replaced the stale lock between our
  // read and rename: if the moved bytes differ, put the live lock back.
  let moved = null;
  try { moved = fs.readFileSync(target, 'utf8'); } catch { moved = null; }
  if (moved !== raw) {
    try {
      fs.linkSync(target, lock);
      fs.unlinkSync(target);
    } catch { /* a newer lock already exists; leave the copy for audit */ }
    return { state: 'busy', pid: null };
  }
  return { state: 'recovered', pid, quarantinedTo: target };
}

/**
 * Run a synchronous core call with stale-lock recovery and bounded jittered retry.
 * Only lock-contention failures are retried; every retried call either failed
 * before acquiring the lock or is an idempotent read / fixed-operationId write.
 */
export function withLockRetry(jsonPath, fn, { onRecovered = null } = {}) {
  const started = Date.now();
  let lastErr = null;
  for (let attempt = 1; attempt <= LOCK_RETRY.attempts; attempt++) {
    if (jsonPath) {
      const rec = recoverStaleWriteLock(jsonPath);
      if (rec.state === 'recovered' && typeof onRecovered === 'function') onRecovered(rec);
    }
    try {
      return fn();
    } catch (err) {
      if (!isLockBusyError(err, jsonPath)) throw err;
      lastErr = err;
      if (attempt >= LOCK_RETRY.attempts || Date.now() - started >= LOCK_RETRY.budgetMs) break;
      const jitter = LOCK_RETRY.minJitterMs + Math.random() * (LOCK_RETRY.maxJitterMs - LOCK_RETRY.minJitterMs);
      sleepSync(Math.min(jitter, Math.max(0, LOCK_RETRY.budgetMs - (Date.now() - started))));
    }
  }
  const err = new Error(
    'CCMS 记忆库正被另一个存活进程持有写锁，已有界重试仍未释放。请稍后重试；' +
    '若确认没有其他 CCMS/SurfCore 进程在运行，见 README「写锁手动恢复」。',
  );
  err.code = 'CCMS_LOCK_BUSY';
  err.cause = lastErr;
  throw err;
}

/**
 * v1.2.0 (P2-3 / P3): exclusive plugin-layer write lock for files the frozen core
 * does not manage (tier store, hygiene stats). Same on-disk format as the core lock
 * (`<file>.write-lock`, `wx`, `{pid, token, createdAt}`) so the same stale-lock
 * recovery applies. `fn` MUST be synchronous: the lock is always released in
 * `finally`, and a sync body cannot interleave with another call in this process.
 */
export function withFileLock(targetPath, fn, { onRecovered = null } = {}) {
  const lock = `${targetPath}.write-lock`;
  return withLockRetry(targetPath, () => {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const fd = fs.openSync(lock, 'wx', 0o600); // EEXIST → isLockBusyError → bounded retry
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: crypto.randomUUID(), createdAt: new Date().toISOString() }));
      fs.fsyncSync(fd);
      const result = fn();
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {}); // Report contract misuse synchronously and consume any later rejection.
        throw new Error('withFileLock callback must be synchronous');
      }
      return result;
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try { fs.unlinkSync(lock); } catch { /* ignore */ }
    }
  }, { onRecovered });
}
