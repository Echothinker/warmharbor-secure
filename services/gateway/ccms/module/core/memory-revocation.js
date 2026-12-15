/** Minimal, non-text revocation state. This file is NOT rolled back with cards.
 * The erasure coordinator owns writes; ordinary readers only check it. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {referencesErased,referenceSets} from './memory-erasure-data.js';

export const REVOCATION_FILE = 'memory-erasure-barrier.json';
export const revocationPath = paths => path.join(paths.dir, REVOCATION_FILE);
export function memoryGateError(code,message){return Object.assign(new Error(message),{code});}
const idFields=['evidenceIds','memoryIds','operationIds','sourceIds'];
export function validateMemoryRevocations(value) {
  if(!value||value.version!==1||!Number.isSafeInteger(value.epoch)||value.epoch<0||
    ![null,'string'].includes(value.pendingJobId===null?null:typeof value.pendingJobId))throw memoryGateError('MEMORY_REVOCATION_CORRUPT','记忆删除约束损坏，停止读取与写入');
  if(typeof value.pendingJobId==='string'&&!/^[a-zA-Z0-9_-]{1,100}$/.test(value.pendingJobId))throw memoryGateError('MEMORY_REVOCATION_CORRUPT','删除作业标识损坏');
  if(value.sourceIds===undefined)value={...value,sourceIds:[]};
  for(const key of idFields){const ids=value[key];if(!Array.isArray(ids)||ids.length>1000000||new Set(ids).size!==ids.length||ids.some(x=>typeof x!=='string'||!x||x.length>256))throw memoryGateError('MEMORY_REVOCATION_CORRUPT','删除标识清单损坏');}
  return value;
}
export function readMemoryRevocations(paths) {
  let bytes;
  try{bytes=fs.readFileSync(revocationPath(paths));}
  catch(error){if(error.code==='ENOENT'){
    if(fs.existsSync(path.join(paths.dir,'memory-erasure-job.json')))throw memoryGateError('MEMORY_REVOCATION_MISSING','删除作业存在但独立约束丢失，保留现场并停止访问');
    return {version:1,epoch:0,pendingJobId:null,evidenceIds:[],memoryIds:[],operationIds:[],sourceIds:[],token:null};
  }throw error;}
  let value;try{value=validateMemoryRevocations(JSON.parse(bytes.toString('utf8')));}catch(error){if(error.code)throw error;throw memoryGateError('MEMORY_REVOCATION_CORRUPT','记忆删除约束损坏，保留原文件');}
  return {...value,token:crypto.createHash('sha256').update(bytes).digest('hex')};
}
/** Shared adapter for the cognition kernel; no second revocation store. */
export function readBarrier(paths) {
  const state=readMemoryRevocations(paths);
  return {epoch:state.epoch,status:state.pendingJobId?'running':state.epoch?'completed':'idle',
    revokedEvidenceIds:state.evidenceIds,revokedMemoryIds:state.memoryIds,revokedOperationIds:state.operationIds};
}
export function assertMemoryRevocations(paths,{evidenceIds=[],memoryIds=[],operationId,expectedEpoch}={}) {
  const state=readMemoryRevocations(paths);
  if(state.pendingJobId!==null)throw memoryGateError('MEMORY_ERASING','记忆删除尚未完成，暂停使用与派生写入');
  if(expectedEpoch!==undefined&&(!Number.isSafeInteger(expectedEpoch)||expectedEpoch!==state.epoch))throw memoryGateError('MEMORY_DELETION_CONFLICT','候选的删除代际已过期，请重新读取来源');
  for(const [key,ids] of [['evidenceIds',evidenceIds],['memoryIds',memoryIds],['operationIds',operationId===undefined?[]:[operationId]]]){
    if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!id))throw memoryGateError('MEMORY_SCOPE','无效记忆引用');
    const deleted=new Set(state[key]);if(ids.some(id=>deleted.has(id)))throw memoryGateError('MEMORY_REVOKED','来源或记忆已被删除，不允许重放');
  }
  return state;
}
export function assertMemoryObjectAllowed(paths,raw) {
  const state=assertMemoryRevocations(paths);
  if((raw?._storage?.deletionEpoch??0)>state.epoch)throw memoryGateError('MEMORY_REVOCATION_MISSING','删除约束丢失或代际回退，停止记忆使用');
  if(state.epoch&&referencesErased(raw,referenceSets(state)))throw memoryGateError('MEMORY_REVOKED','对象包含已删除的记忆或来源，拒绝恢复与写入');
  if(Object.keys(raw?.ccms?.evidence??{}).some(id=>state.evidenceIds.includes(id))||Object.keys(raw?.ccms?.operations??{}).some(id=>state.operationIds.includes(id)))throw memoryGateError('MEMORY_REVOKED','对象包含已删除证据或操作');
  return state;
}
