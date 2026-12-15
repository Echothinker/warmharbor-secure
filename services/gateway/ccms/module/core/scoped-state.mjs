// Single-file compare-and-swap. This is not a multi-file transaction or a plugin sandbox.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const snapshots=new WeakMap();
const held=new Set();
export function stateError(code,message){return Object.assign(new Error(message),{code});}
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const canonical=file=>path.resolve(file);
function readBytes(file){try{return fs.readFileSync(file)}catch(e){if(e.code==='ENOENT')return null;throw e}}
const stamp=file=>{const b=readBytes(file);return b===null?null:digest(b)};
function assertReadable(file){if(!held.has(file)&&fs.existsSync(file+'.write-lock'))throw stateError('STATE_BUSY','状态写锁存在，等待写者完成或人工恢复');}

export function stateVersion(value){return snapshots.get(value)?.version??null;}
export function stateFile(value){return snapshots.get(value)?.file??null;}
export function loadState(file,{decode=JSON.parse,empty=()=>({}),validate=()=>{}}={}){
 file=canonical(file);assertReadable(file);const b=readBytes(file);let value;
 try{value=b===null?empty():decode(b.toString('utf8'));if(!value||typeof value!=='object')throw Error('object required');validate(value)}catch(e){throw stateError('STATE_CORRUPT','状态损坏或归属不符；保留原文件：'+e.message)}
 const version=b===null?null:digest(b);assertReadable(file);
 if(stamp(file)!==version)throw stateError('STATE_CONFLICT','读取期间状态改变，请重新读取');
 snapshots.set(value,{file,version});return value;
}
function withLock(file,fn){
 if(held.has(file))return fn();
 fs.mkdirSync(path.dirname(file),{recursive:true});const lock=file+'.write-lock';let fd;
 try{fd=fs.openSync(lock,'wx',0o600)}catch(e){if(e.code==='EEXIST')throw stateError('STATE_BUSY','状态写锁存在；不自动抢占遗留锁');throw e}
 held.add(file);
 try{fs.writeFileSync(fd,JSON.stringify({pid:process.pid,nonce:crypto.randomUUID(),at:new Date().toISOString()}));fs.fsyncSync(fd);return fn()}
 finally{held.delete(file);fs.closeSync(fd);fs.unlinkSync(lock)}
}
export function saveState(file,value,{encode=v=>JSON.stringify(v,null,1)+'\n',validate=()=>{}}={}){
 file=canonical(file);
 return withLock(file,()=>{
  const loaded=snapshots.get(value);
  if(loaded&&loaded.file!==file)throw stateError('STATE_OWNER','快照不属于目标文件');
  if(stamp(file)!==(loaded?.version??null))throw stateError('STATE_CONFLICT','状态版本冲突，请重读后重放意图');
  validate(value);const text=encode(value);const tmp=file+'.'+crypto.randomUUID()+'.tmp';let fd;
  try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,text,'utf8');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,file)}
  catch(e){if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(tmp)}catch{}throw e}
  const version=digest(Buffer.from(text));snapshots.set(value,{file,version});
  return {committed:true,version,durability:'file-fsync-before-rename'};
 });
}
export function stateMeta(value){
 if(!value._state)Object.defineProperty(value,'_state',{value:{version:1,sequence:0,operations:{}},writable:true,enumerable:!Array.isArray(value),configurable:true});
 return value._state;
}
export function validateStateMeta(meta,{legacy=true}={}){
 if(meta===undefined&&legacy)return;
 if(!meta||meta.version!==1||!Number.isSafeInteger(meta.sequence)||meta.sequence<0||!meta.operations||typeof meta.operations!=='object'||Array.isArray(meta.operations))throw stateError('STATE_CORRUPT','状态提交元数据损坏');
 for(const [id,receipt] of Object.entries(meta.operations))if(!/^[a-f0-9]{64}$/.test(id)||!receipt||!/^[a-f0-9]{64}$/.test(receipt.intent)||!receipt.result||typeof receipt.result!=='object')throw stateError('STATE_CORRUPT','操作收据损坏');
}
export function transactState(file,{codec={},expectedVersion,operationId,intent,mutate}){
 file=canonical(file);if(typeof mutate!=='function')throw TypeError('mutate required');
 if(typeof operationId!=='string'||!operationId||operationId.length>240)throw stateError('STATE_OPERATION','需要稳定 operationId');
 const op=digest(operationId),fingerprint=digest(JSON.stringify(intent));
 return withLock(file,()=>{
  const value=loadState(file,codec),meta=stateMeta(value);validateStateMeta(meta,{legacy:false});const prior=meta.operations?.[op];
  if(prior){if(prior.intent!==fingerprint)throw stateError('STATE_OPERATION','operationId 被不同意图复用');return {...prior.result,duplicate:true,version:stateVersion(value),committed:true}}
  if(expectedVersion!==undefined&&stateVersion(value)!==expectedVersion)throw stateError('STATE_CONFLICT','候选基础版本已过期');
  if(Object.keys(meta.operations??{}).length>=10000)throw stateError('STATE_LIMIT','操作收据达到上限；需要受控压缩，不丢弃幂等依据');
  const result=mutate(value);if(result&&typeof result.then==='function')throw TypeError('mutate must be synchronous; model calls stay outside the transaction');
  meta.sequence=(meta.sequence??0)+1;meta.operations={...meta.operations,[op]:{intent:fingerprint,result:result??{}}};
  return {...result,...saveState(file,value,codec),duplicate:false};
 });
}
