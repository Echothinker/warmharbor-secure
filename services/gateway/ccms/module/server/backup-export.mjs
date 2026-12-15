/**
 * F-07: Lightweight Logical Consistency Backup Export (inspired by MoFox `.lbk`).
 *
 * Exports ONLY pure logical state for a role (memory-card.json, full JSONL archive, commit
 * witness, inbox, erasure job journal + host receipt, persona.md, character.json, tier store,
 * policy, custom hygiene rules) plus a per-file SHA-256 manifest — stripping all runtime
 * locks, temp files, and `_quarantine/` artifacts.
 *
 * v1.2.0 hardening:
 *  - P0-2: `memory-erasure-barrier.json` is NEVER copied into a backup payload, so restoring a
 *    backup can never overwrite (roll back) the live anti-resurrection barrier. The manifest
 *    records only `barrierEpoch` + `barrierSha256` with
 *    `barrierPolicy: "excluded_by_design_preserve_live_barrier"`.
 *  - P0-2: True Erasure scans and purges every backup of the role that contains erased IDs
 *    or text (`findAffectedBackups` / `purgeBackups`).
 *  - P1-10: the caller (engine) runs the export under the role's real kernel write lock and
 *    the tier-store lock, so card / commit witness / JSONL / tiers form one consistent snapshot.
 *  - P2-9: retention cap (default 10 per role), 0o600 files / 0o700 dirs, unique names (no
 *    same-millisecond overwrite), and symlink / junction refusal on every directory involved.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeId, assertStoragePath } from './storage-paths.mjs';
import { readFileWithRetrySync } from './lock-recovery.mjs';

export const DEFAULT_MAX_BACKUPS = 10;
export const BARRIER_POLICY = 'excluded_by_design_preserve_live_barrier';

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function backupErr(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Refuse symlinks / junctions (lstat reports Windows junctions as symbolic links). */
function assertPlainDirIfExists(dir, label) {
  let st;
  try { st = fs.lstatSync(dir); } catch (err) { if (err?.code === 'ENOENT') return false; throw err; }
  if (st.isSymbolicLink() || !st.isDirectory()) throw backupErr('CCMS_FORBIDDEN', `${label} 不是普通目录（拒绝符号链接 / 目录联接）`);
  return true;
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
/** Exact per-role backup-name matcher (role `bk` never matches `bk-lab`). */
export function roleBackupRe(roleId) {
  assertSafeId(roleId);
  return new RegExp(`^ccms-backup-${escRe(roleId)}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z-[0-9a-f]{4}$`);
}

export function backupsRootOf(dataDir) {
  return path.join(dataDir, 'backups');
}

/** Names of this role's backup directories, oldest first (names embed an ISO timestamp). */
export function listRoleBackups(dataDir, roleId) {
  const root = backupsRootOf(dataDir);
  if (!assertPlainDirIfExists(root, 'backups/')) return [];
  const re = roleBackupRe(roleId);
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && re.test(d.name))
    .map((d) => d.name)
    .sort();
}

function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/**
 * P0-2: backups of `roleId` whose payload contains any of the given IDs or texts.
 * Texts are matched both raw and JSON-escaped (as they appear inside JSON / JSONL files).
 */
export function findAffectedBackups(dataDir, roleId, { ids = [], texts = [] } = {}) {
  const needles = [...new Set([
    ...ids.filter((x) => typeof x === 'string' && x.length >= 4),
    ...texts.filter((t) => typeof t === 'string' && t.trim().length >= 2).flatMap((t) => [t, JSON.stringify(t).slice(1, -1)]),
  ])];
  if (!needles.length) return [];
  const root = backupsRootOf(dataDir);
  const affected = [];
  for (const name of listRoleBackups(dataDir, roleId)) {
    const dir = path.join(root, name);
    const hit = filesUnder(dir).some((f) => {
      const t = fs.readFileSync(f, 'utf8');
      return needles.some((n) => t.includes(n));
    });
    if (hit) affected.push(name);
  }
  return affected;
}

/** P0-2: irreversibly delete the named backup directories of `roleId` (never follows links). */
export function purgeBackups(dataDir, roleId, names = []) {
  const root = backupsRootOf(dataDir);
  if (!assertPlainDirIfExists(root, 'backups/')) return [];
  const re = roleBackupRe(roleId);
  const purged = [];
  for (const name of names) {
    if (!re.test(name)) continue; // only ever delete this role's own backup directories
    const dir = path.join(root, name);
    if (!assertPlainDirIfExists(dir, `backups/${name}`)) continue;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    purged.push(name);
  }
  return purged;
}

/** Must be called while the engine holds the role's kernel write lock + tier lock (P1-10). */
export function exportLogicalBackup({ dataDir, storeDir, roleId, now = () => Date.now(), maxBackups = DEFAULT_MAX_BACKUPS }) {
  assertSafeId(roleId);
  assertStoragePath(dataDir, storeDir);
  const charsDir = path.join(storeDir, 'characters');
  const roleDir = path.join(charsDir, roleId);
  const memDir = path.join(roleDir, 'memory');
  const tiersDir = path.join(dataDir, 'tiers');
  assertPlainDirIfExists(storeDir, 'store/');
  assertPlainDirIfExists(charsDir, 'store/characters/');
  assertPlainDirIfExists(roleDir, `store/characters/${roleId}/`);
  assertPlainDirIfExists(memDir, `store/characters/${roleId}/memory/`);
  assertPlainDirIfExists(tiersDir, 'tiers/');

  const backupsRoot = backupsRootOf(dataDir);
  if (!assertPlainDirIfExists(backupsRoot, 'backups/')) fs.mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });

  // P2-9: unique name; a non-recursive mkdir fails instead of silently reusing a directory.
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  let backupName;
  let outDir;
  for (let attempt = 0; ; attempt++) {
    backupName = `ccms-backup-${roleId}-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
    outDir = path.join(backupsRoot, backupName);
    try {
      fs.mkdirSync(outDir, { mode: 0o700 });
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST' || attempt >= 20) throw err;
    }
  }

  const candidates = [
    ['role/character.json', path.join(roleDir, 'character.json')],
    ['role/persona.md', path.join(roleDir, 'persona.md')],
    ['memory/memory-card.json', path.join(memDir, 'memory-card.json')],
    ['memory/memory-card-commit.json', path.join(memDir, 'memory-card-commit.json')],
    ['memory/memory-card-full.jsonl', path.join(memDir, 'memory-card-full.jsonl')],
    ['memory/memory-card-full-stats.json', path.join(memDir, 'memory-card-full-stats.json')],
    ['memory/memory-inbox.jsonl', path.join(memDir, 'memory-inbox.jsonl')],
    ['memory/memory-inbox.jsonl.1', path.join(memDir, 'memory-inbox.jsonl.1')],
    ['memory/memory-erasure-job.json', path.join(memDir, 'memory-erasure-job.json')],
    ['memory/memory-erasure-host-manifest.json', path.join(memDir, 'memory-erasure-host-manifest.json')],
    ['tiers/tiers.json', path.join(tiersDir, `${roleId}.json`)],
    ['config/ccms-policy.json', path.join(dataDir, 'ccms-policy.json')],
    ['config/hygiene-custom-rules.json', path.join(dataDir, 'hygiene-custom-rules.json')],
  ];

  const files = [];
  let totalBytes = 0;
  try {
    for (const [rel, src] of candidates) {
      let st;
      try { st = fs.lstatSync(src); } catch { continue; }
      if (!st.isFile()) continue; // never follow symlinks
      const buf = readFileWithRetrySync(src);
      const dst = path.join(outDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dst, buf, { mode: 0o600, flag: 'wx' });
      files.push({ path: rel, bytes: buf.length, sha256: sha256Bytes(buf) });
      totalBytes += buf.length;
    }

    // P0-2: the live barrier is referenced, never copied.
    let barrierEpoch = 0;
    let barrierSha256 = null;
    try {
      const barrierFile = path.join(memDir, 'memory-erasure-barrier.json');
      if (!fs.lstatSync(barrierFile).isFile()) throw backupErr('CCMS_FORBIDDEN', 'Linked barrier file');
      const bbuf = readFileWithRetrySync(barrierFile);
      barrierSha256 = sha256Bytes(bbuf);
      barrierEpoch = Number(JSON.parse(bbuf.toString('utf8'))?.epoch) || 0;
    } catch (err) { if (err.code !== 'ENOENT') throw err; }

    const manifest = {
      schema: 'ccms.logical-backup/2',
      createdAt: new Date(now()).toISOString(),
      roleId,
      backupName,
      strippedRuntimeArtifacts: ['.write-lock', '.tmp-*', '*.tmp', '_quarantine/', 'memory-card.md', 'memory-card-prompt-*.md'],
      barrierPolicy: BARRIER_POLICY,
      barrierEpoch,
      barrierSha256,
      barrierNote: '防复活屏障按设计不进入备份：恢复本备份不会覆盖现行 memory-erasure-barrier.json；现行屏障中的封禁 ID 在恢复后仍以 MEMORY_REVOKED 阻断。',
      fileCount: files.length,
      totalBytes,
      files,
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(outDir, 'BACKUP-MANIFEST.json'), manifestBuf, { mode: 0o600, flag: 'wx' });

    // P2-9: retention cap per role (oldest pruned first; the new backup is always kept).
    const cap = Math.max(1, Math.floor(Number(maxBackups) || DEFAULT_MAX_BACKUPS));
    const all = listRoleBackups(dataDir, roleId).filter((n) => n !== backupName);
    const pruned = purgeBackups(dataDir, roleId, all.slice(0, Math.max(0, all.length + 1 - cap)));

    return {
      backupName,
      relativeDir: `backups/${backupName}`,
      fileCount: files.length,
      totalBytes,
      includesErasureBarrier: false,
      barrierPolicy: BARRIER_POLICY,
      barrierEpoch,
      manifestSha256: sha256Bytes(manifestBuf),
      prunedBackups: pruned,
      retentionCap: cap,
    };
  } catch (err) {
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}
