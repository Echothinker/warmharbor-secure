/** Four pinned backup producers. This is whole-artifact retirement, never a
 * claim that configuration contains no private text or belongs to one role. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {checkedFile,sha} from './memory-erasure-files.js';
import {validateMemoryStructure} from './memory-storage.js';

export const BACKUP_MARKER_FORMAT='ccms-erased-backup-v1';
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const fail=(message,code='CCMS_BACKUP_INVALID')=>{throw Object.assign(new Error(message),{code});};
const kinds=['qq-config','bili-config','unified-config','memory-card'];
const held=new Set();
export const BACKUP_LOCK='.ccms-backup-write-lock';
export const backupLockHeld=root=>held.has(path.resolve(root).toLowerCase());
export function withBackupArtifacts(root,fn){
 root=path.resolve(root);const key=root.toLowerCase();
 if(held.has(key))return fn();
 fs.mkdirSync(root,{recursive:true});const lock=checkedFile(root,path.join(root,BACKUP_LOCK));let fd;
 try{fd=fs.openSync(lock,'wx',0o600);}catch(error){if(error.code==='EEXIST')fail('共享备份写入中或留有待核验锁','CCMS_BACKUP_BUSY');throw error;}
 const bytes=Buffer.from(JSON.stringify({version:1,pid:process.pid,nonce:crypto.randomUUID()}));
 try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);held.add(key);const result=fn();if(result&&typeof result.then==='function')fail('备份事务只能同步执行');return result;}
 finally{held.delete(key);fs.closeSync(fd);if(!fs.readFileSync(lock).equals(bytes))fail('共享备份锁已改变，保留现场','CCMS_BACKUP_BUSY');fs.unlinkSync(lock);}
}
export function withRestorableBackup(file,fn){return withBackupArtifacts(path.dirname(file),()=>fn(readRestorableBackup(file)));}
const stamp='\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z';
const uuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
export const backupArtifactId=file=>'backup-'+sha(path.resolve(file).toLowerCase()).slice(0,24);
export function backupKind(name){
 for(const kind of kinds)if(new RegExp('^'+kind+'-'+stamp+(kind==='unified-config'?'(?:-'+uuid+')?':'')+'\\.json$').test(name))return kind;
 return null;
}
const configKeys={
 'qq-config':new Set('dsh role biliBridge snowluma ownerQQ admin sessionCwd agentPreset workspaceTitle allow deny allowAllWhenEmpty ackMessage sendDelayMs questionTimeoutMs consolePort consoleToken pricing security fishGuard slang social socialV2 webSearch purpose greetings ccms memoryCard voice tokenGuard heart'.split(' ')),
 'bili-config':new Set('owner self persona night preferences quota limits dynamics diary notify listen share fishGuard toolsPath'.split(' ')),
 'unified-config':new Set('version qqbotRoot bridge persona admin memory alignment memoryCard extensions platforms ui updates ccms voice pet'.split(' ')),
};
/** Recognized configuration container, not a protected-metadata codec. All
 * nested settings/text are discarded after explicit whole-file confirmation. */
export function validateBackupArtifact(file,value){
 const kind=backupKind(path.basename(file));if(!kind)fail('不是本版本支持的四类备份制品');
 if(isBackupMarker(value)){validateBackupMarker(value,{file,kind});return kind;}
 if(!object(value)||Object.hasOwn(value,'format'))fail('备份结构未知，未清理');
 if(kind==='memory-card'){validateMemoryStructure(value);return kind;}
 const keys=Object.keys(value);if(!keys.length||keys.some(k=>!configKeys[kind].has(k)))fail('备份配置结构未知，未清理');
 if(kind==='qq-config'&&!((object(value.dsh)&&object(value.allow)&&object(value.deny))||(Number.isInteger(value.consolePort)&&value.consolePort>=1024&&value.consolePort<=65535)))fail('QQ 备份缺少可识别配置结构');
 if(kind==='bili-config'&&!(object(value.night)&&object(value.preferences)&&object(value.persona)))fail('B站备份缺少可识别配置结构');
 if(kind==='unified-config'&&!((value.version===undefined||value.version===1)&&(object(value.ccms)||object(value.memoryCard)||object(value.bridge))))fail('统一备份缺少可识别配置结构');
 return kind;
}
export const isBackupMarker=value=>object(value)&&value.format===BACKUP_MARKER_FORMAT;
export function validateBackupMarker(value,{file,kind=backupKind(path.basename(file))}={}){
 const allowed=['format','version','artifactId','kind','jobId','epoch','at'];
 if(!isBackupMarker(value)||Object.keys(value).length!==allowed.length||Object.keys(value).some(k=>!allowed.includes(k))||value.version!==1||
  value.artifactId!==backupArtifactId(file)||value.kind!==kind||kind!==backupKind(path.basename(file))||!kinds.includes(kind)||!new RegExp('^erase-'+uuid+'$').test(value.jobId)||
  !Number.isSafeInteger(value.epoch)||value.epoch<1||typeof value.at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.at)||!Number.isFinite(Date.parse(value.at)))fail('删除标记结构或制品身份不匹配');
 return value;
}
export function makeBackupMarker(file,kind,job){
 return validateBackupMarker({format:BACKUP_MARKER_FORMAT,version:1,artifactId:backupArtifactId(file),kind,jobId:job.id,epoch:job.epoch,at:job.at},{file,kind});
}
export function readBackupBytes(file){
 checkedFile(path.dirname(file),file);const stat=fs.statSync(file);
 if(!stat.isFile()||stat.size>32*1024*1024)fail('备份文件类型或大小不可核验');
 return fs.readFileSync(file);
}
/** Read once; callers publish these exact bytes after all refusal checks. */
export function readRestorableBackup(file){
 const bytes=readBackupBytes(file);let value;
 try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch(error){
  if(backupKind(path.basename(file)))fail('备份内容损坏或不完整，未恢复');
 }
 // Reject even malformed markers before any caller mutation; don't downgrade
 // a damaged marker to ordinary config or persona text.
 if(isBackupMarker(value))fail('该备份已按确认范围清除，不能恢复','CCMS_BACKUP_ERASED');
 if(backupKind(path.basename(file)))validateBackupArtifact(file,value);
 return bytes;
}
export function backupListState(file){
 try{const bytes=readBackupBytes(file),value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if(isBackupMarker(value)){validateBackupMarker(value,{file});return {restorable:false,status:'erased'};}
  return {restorable:true};
 }catch{return backupKind(path.basename(file))?{restorable:false,status:'unverified'}:{restorable:true};}
}
