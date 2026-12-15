/** Storage for the existing memory card. No separate recall database.
 * Synchronous critical sections: no model/network calls while holding a lock.
 * File fsync is required. This is process-crash recovery, not a claim that every
 * Windows filesystem/storage controller guarantees survival of power loss.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {assertMemoryRevocations,assertMemoryObjectAllowed} from './memory-revocation.js';
import {validateCardCcms,validateRecordCcms} from './ccms-contract.js';

const snapshots = new WeakMap();
const held = new Set();
const active = new Set();
const smallKeys = ['json','markdown','promptQq','promptBili','fullStats','fullMarkdown','commit'];
const legacyKeys = ['json','markdown','promptQq','promptBili'];
const keyOf = p => path.resolve(p.json);
const fileOf = (p,k) => k==='commit' ? path.join(p.dir,'memory-card-commit.json') : p[k];
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const journalOf = p => p.json+'.revision-rollback.json';
const sizeOf = file => fs.existsSync(file) ? fs.statSync(file).size : 0;

export function diskStamp(p) { return fs.existsSync(p.json) ? digest(fs.readFileSync(p.json)) : null; }
export function rememberSnapshot(card, stamp) { snapshots.set(card,stamp); }
export function snapshotOf(card) { return snapshots.get(card) ?? null; }
export function isMemoryTransaction(p) { return active.has(keyOf(p)); }
export function assertSnapshot(p,card) {
  if(diskStamp(p)!==snapshotOf(card)) throw Error('记忆版本冲突，请重新读取后重试');
}
export function assertReadable(p, {allowOwner=true}={}) {
  assertMemoryRevocations(p);
  if(fs.existsSync(p.json+'.write-lock') && !(allowOwner&&held.has(keyOf(p)))) throw Error('记忆写入中或锁待人工恢复');
}
export function writeTextAtomic(file, data) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp=file+'.'+process.pid+'.'+crypto.randomUUID()+'.tmp';
  let fd;
  try {
    fd=fs.openSync(tmp,'wx',0o600);
    fs.writeFileSync(fd,data,{encoding:'utf8'}); fs.fsyncSync(fd); fs.closeSync(fd); fd=undefined;
    fs.renameSync(tmp,file);
  } catch(e) { if(fd!==undefined)try{fs.closeSync(fd);}catch{} try{fs.unlinkSync(tmp);}catch{} throw e; }
}
export function withMemoryLock(p,fn) {
  const key=keyOf(p); if(held.has(key)) return fn();
  fs.mkdirSync(p.dir,{recursive:true});
  const lock=p.json+'.write-lock',fd=fs.openSync(lock,'wx',0o600);
  held.add(key);
  try {
    fs.writeFileSync(fd,JSON.stringify({pid:process.pid,token:crypto.randomUUID(),createdAt:new Date().toISOString()})); fs.fsyncSync(fd);
    const result=fn();
    if(result&&typeof result.then==='function') throw Error('记忆事务不允许异步回调');
    return result;
  } finally {held.delete(key);fs.closeSync(fd);fs.unlinkSync(lock);}
}

export function validateMemoryStructure(raw) {
  if(!raw||!Array.isArray(raw.records)||(raw.history!==undefined&&!Array.isArray(raw.history))) throw Error('记忆卡结构损坏，无法确认当前有效版本');
  const history=raw.history??[],all=[...raw.records,...history],ids=new Map(),roots=new Set();
  validateCardCcms(raw.ccms);
  for(const rec of all) {
    validateRecordCcms(rec?.ccms);
    if(!rec||typeof rec.id!=='string'||!rec.id||ids.has(rec.id)||(!rec.text&&!rec.title)) throw Error('记忆记录损坏或 ID 重复');
    if(rec.revisionStatus && !['active','superseded','deleted'].includes(rec.revisionStatus)) throw Error('记忆版本状态损坏');
    ids.set(rec.id,rec);
  }
  for(const rec of raw.records) {
    if(rec.revisionStatus&&rec.revisionStatus!=='active')throw Error('失效版本不能作为当前记忆');
    const root=rec.rootId||rec.id;if(roots.has(root))throw Error('同一记忆存在多个当前版本');roots.add(root);
  }
  for(const rec of history) if(!['superseded','deleted'].includes(rec.revisionStatus))throw Error('记忆历史状态损坏');
  for(const rec of all) if(rec.supersedes) {
    const prev=ids.get(rec.supersedes);
    if(!prev||prev.revisionStatus!=='superseded'||prev.supersededBy!==rec.id||(prev.rootId||prev.id)!==(rec.rootId||rec.id)||(prev.revision||1)+1!==(rec.revision||1)) throw Error('记忆历史版本链损坏');
  }
}
export function readCommit(p) {
  const file=fileOf(p,'commit'); if(!fs.existsSync(file))return null;
  let c;try{c=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw Error('记忆提交见证损坏');}
  validateCommit(c);
  return c;
}
function validateCommit(c) {
  if(c?.version!==1||!Number.isSafeInteger(c.generation)||c.generation<1||!Number.isSafeInteger(c.archiveBytes)||c.archiveBytes<0||!/^[a-f0-9]{64}$/.test(c.cardHash??'')||typeof c.transactionId!=='string'||!c.transactionId)throw Error('记忆提交见证结构损坏');
}
function verifyCommitImage(commit,bytes,raw,archiveBytes) {
  validateCommit(commit);
  if(commit.cardHash!==digest(bytes)||raw?._storage?.generation!==commit.generation||raw?._storage?.transactionId!==commit.transactionId)throw Error('记忆主卡与提交见证不一致，停止召回和维护');
  if(archiveBytes!==commit.archiveBytes)throw Error('记忆档案与已提交长度不一致，停止召回');
  if((raw?._storage?.deletionEpoch??0)!==(commit.deletionEpoch??0))throw Error('记忆删除代际与见证不一致');
}
export function verifyCommit(p,bytes,raw) {
  assertMemoryObjectAllowed(p,raw);
  const commit=readCommit(p);
  if(!commit) {if(raw?._storage)throw Error('记忆提交见证丢失，停止召回');return;}
  verifyCommitImage(commit,bytes,raw,sizeOf(p.fullJsonl));
}
export function sealCard(p,card) {
  const revocations=assertMemoryObjectAllowed(p,card);
  const prior=readCommit(p);
  card._storage={version:1,generation:(prior?.generation??0)+1,transactionId:crypto.randomUUID(),...(revocations.epoch?{deletionEpoch:revocations.epoch}:{})};
  validateMemoryStructure(card);
  const bytes=JSON.stringify(card,null,2)+'\n';
  writeTextAtomic(p.json,bytes);
  writeTextAtomic(fileOf(p,'commit'),JSON.stringify({version:1,...card._storage,cardHash:digest(bytes),archiveBytes:sizeOf(p.fullJsonl)})+'\n');
}

export function recoverMemoryRevision(p) {
  if(!fs.existsSync(journalOf(p)))return;
  return withMemoryLock(p,()=>recoverLocked(p));
}
function recoverLocked(p) {
  assertMemoryRevocations(p);
  const journal=journalOf(p);if(!fs.existsSync(journal))return;
  const saved=JSON.parse(fs.readFileSync(journal,'utf8'));
  if(saved.version!==undefined&&saved.version!==1&&saved.version!==2)throw Error('不支持的记忆恢复日志版本');
  if(!Number.isSafeInteger(saved.pid)||saved.pid<=0)throw Error('记忆恢复进程标识损坏');
  if(saved.pid!==process.pid) {
    try{process.kill(saved.pid,0);throw Error('另一个进程正在写入记忆，请稍后重试');}
    catch(e){if(e.code!=='ESRCH')throw e;}
  }
  const keys=saved.version===2?smallKeys:legacyKeys;
  if(!saved.outputs||!keys.every(k=>Object.hasOwn(saved.outputs,k)&&(saved.outputs[k]===null||typeof saved.outputs[k]==='string')))throw Error('记忆恢复记录不完整');
  // Validate the complete recovery image BEFORE touching a good target or
  // truncating the archive. Node's base64 decoder alone is deliberately lenient.
  const decoded=Object.fromEntries(keys.map(k=>{
    const value=saved.outputs[k];if(value===null)return [k,null];
    const bytes=Buffer.from(value,'base64');if(bytes.toString('base64')!==value)throw Error('记忆恢复编码损坏');
    return [k,bytes];
  }));
  let originalCard;
  if(decoded.json!==null){originalCard=JSON.parse(decoded.json.toString('utf8'));validateMemoryStructure(originalCard);assertMemoryObjectAllowed(p,originalCard);}
  else if(legacyKeys.slice(1).some(k=>decoded[k]!==null)||decoded.commit)throw Error('缺少原始主卡的记忆恢复记录');
  if(saved.version!==2 && originalCard?._storage) verifyCommit(p,decoded.json,originalCard);
  if(saved.version===2) {
    const a=saved.archive;
    if(!a||typeof a.exists!=='boolean'||!Number.isSafeInteger(a.bytes)||a.bytes<0||(!a.exists&&a.bytes!==0))throw Error('记忆档案恢复记录损坏');
    if(decoded.commit!==null){if(!originalCard)throw Error('恢复见证缺少主卡');verifyCommitImage(JSON.parse(decoded.commit.toString('utf8')),decoded.json,originalCard,a.bytes);}
    else if(originalCard?._storage)throw Error('记忆恢复日志缺少提交见证');
    if(a.exists) {
      if(!fs.existsSync(p.fullJsonl)||sizeOf(p.fullJsonl)<a.bytes)throw Error('档案原始前缀丢失，保留现场');
      const fd=fs.openSync(p.fullJsonl,'r+');try{fs.ftruncateSync(fd,a.bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    } else if(fs.existsSync(p.fullJsonl))fs.unlinkSync(p.fullJsonl);
  }
  for(const k of keys) {const file=fileOf(p,k),data=decoded[k];if(data===null){if(fs.existsSync(file))fs.unlinkSync(file);}else writeTextAtomic(file,data);}
  fs.unlinkSync(journal);
}

/** Retrying an old object is forbidden. Re-read, then reapply the operation. */
export function transactMemory(p,card,task) {
  assertMemoryObjectAllowed(p,card);
  if(isMemoryTransaction(p))return task();
  return withMemoryLock(p,()=>{
    recoverLocked(p);assertSnapshot(p,card);
    if(!fs.existsSync(p.json)&&['markdown','promptQq','promptBili','commit'].some(k=>fs.existsSync(fileOf(p,k))))throw Error('主卡缺失且已有记忆证据，不能作为首次初始化');
    const journal=journalOf(p);
    const outputs=Object.fromEntries(smallKeys.map(k=>{const f=fileOf(p,k);return [k,fs.existsSync(f)?fs.readFileSync(f).toString('base64'):null];}));
    const saved={version:2,pid:process.pid,outputs,archive:{exists:fs.existsSync(p.fullJsonl),bytes:sizeOf(p.fullJsonl)}};
    const input=structuredClone(card);
    writeTextAtomic(journal,JSON.stringify(saved));
    const key=keyOf(p);active.add(key);
    try {
      const result=task();if(result&&typeof result.then==='function')throw Error('记忆事务不允许异步回调');
      fs.unlinkSync(journal); // Commit point. All required files were fsynced first.
      snapshots.set(card,diskStamp(p));return result;
    } catch(error) {
      try{recoverLocked(p);}catch(rollback){throw new AggregateError([error,rollback],'记忆提交失败，恢复日志保留，需恢复后重试');}
      for(const k of Object.keys(card))delete card[k];Object.assign(card,input);
      throw error;
    } finally {active.delete(key);}
  });
}

export function assertRestoreCompatible(before,raw) {
  validateMemoryStructure(raw);if(!before)return;
  const incoming=new Map([...(raw.records??[]),...(raw.history??[])].map(r=>[r.id,r]));
  for(const old of [...(before.records??[]),...(before.history??[])]){
    const next=incoming.get(old.id);
    if(next&&(next.text!==old.text||next.title!==old.title))throw Error('同一版本的记忆正文不一致，恢复被拒绝');
  }
  for(const old of before.history??[]) {
    const next=incoming.get(old.id);
    if(!next||next.revisionStatus!==old.revisionStatus||next.supersededBy!==old.supersededBy)throw Error('旧备份会复活已纠正/撤回记忆，恢复被拒绝');
  }
  for(const old of before.records??[])if(old.supersedes&&!incoming.has(old.id))throw Error('旧备份缺少当前修订，恢复被拒绝');
}
