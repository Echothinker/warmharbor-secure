/** Derived presentation cache only. The original card remains the sole fact store. */
import path from 'node:path';
import crypto from 'node:crypto';
import {loadState,transactState} from './scoped-state.mjs';
import {roleStateCodec,assertCurrentRole} from './state-context.mjs';
import {evidenceIdForSource} from './ccms-kernel.js';
import {qqMemoryScope,createCcmsQqHost} from './ccms-qq-host.js';
import {requireCcms} from './ccms-contract.js';
import {userAllowed} from './observation-policy.mjs';
import {resolveMemoryCardPaths} from './memory-card.js';
import {withMemoryLock} from './memory-storage.js';
const clone=v=>structuredClone(v),unique=v=>[...new Set(v)];
export const derivedHash=v=>crypto.createHash('sha256').update(JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x)).digest('hex');
export const derivedViewFile=context=>path.join(context.roleDir,'social','ccms-derived-views.json');
export const DERIVED_CHANGE_TEXTS=Object.freeze({continuity:'当前有效记忆已经更新；旧版本只可作为历史，不要再按旧认知回应。',maintenance:'记忆或心境状态发生过维护更改；需要内容时请重新读取当前状态。'});
export const derivedUserAllowed=(id,cfg)=>userAllowed(id,{deny:{users:cfg.deny?.users??cfg.deny?.people??cfg.deny?.persons??[]}});
export function derivedScopeAllowed(key,speakerId,cfg){
  const match=/^(private|group):(\d{1,20})$/.exec(key);if(!match||!derivedUserAllowed(speakerId,cfg))return false;
  if(cfg.mode==='closed-agent')return key==='private:'+String(cfg.ownerQQ??'');
  const [,kind,id]=match,deny=cfg.deny?.[kind]??cfg.deny?.[kind+'s']??[],allow=cfg.allow?.[kind]??cfg.allow?.[kind+'s']??[];
  return !deny.map(v=>String(v).trim()).includes(id)&&(allow.length?allow.map(v=>String(v).trim()).includes(id):cfg.allowAllWhenEmpty===true);
}
export function createDerivedQqHost({context,getConfig}){
  return createCcmsQqHost({getRole:()=>{assertCurrentRole(context);return context;},getConfig,getSelfId:()=>String(getConfig().ownerQQ??''),
    isAllowed:(key,id)=>derivedScopeAllowed(key,id,getConfig())});
}
export function prepareDerivedInput({qq,key,context,messages=[],persona='',getPersona=()=>persona,isSourceAllowed=()=>true}){
  const draft=qq.checkpoint(key),scopeId=qqMemoryScope(key),channel=draft.channel;
  const raw=qq.filter(key,messages,draft).filter(m=>!m.isSelf&&m.roleId===context.roleId&&m.messageId&&m.userId&&String(m.plain??m.text??'').trim()&&!String(m.plain??m.text).trim().startsWith('/')).slice(-6);
  const mapped=raw.map(m=>({m,id:evidenceIdForSource({roleId:context.roleId,scopeId,domain:'reality',origin:'real',runId:null,sourceId:`qq-message:${scopeId}:${m.messageId}`})}));
  const evidence=mapped.length?channel.evidence(mapped.map(x=>x.id)).evidence:[];
  for(const {m,id} of mapped){const e=evidence.find(x=>x.id===id);requireCcms(e&&e.messageId===String(m.messageId)&&e.speakerId==='qq:'+String(m.userId),'CCMS_DERIVED_SOURCE','Original source no longer matches the actual message');}
  const provenance=qq.preparationProvenance(draft),evidenceIds=unique([...provenance.evidenceIds,...evidence.map(e=>e.id)]);
  const originals=evidenceIds.length?channel.evidence(evidenceIds).evidence:[];
  const sourceHashes=Object.fromEntries(originals.map(e=>[e.id,derivedHash(e)]));
  const meta={version:1,continuityStamp:provenance.continuityStamp,revisionIds:provenance.revisionIds,evidenceIds};
  // This check is also registered on the draft; never recurse through checkDraft.
  const personaHash=derivedHash(persona);
  const validate=()=>{channel.validatePrepared(draft.bundle);requireCcms(derivedHash(getPersona())===personaHash,'CCMS_USAGE_STALE','Derived persona changed');const fresh=evidenceIds.length?channel.evidence(evidenceIds).evidence:[];
    requireCcms(fresh.length===evidenceIds.length&&fresh.every(e=>isSourceAllowed(e)&&sourceHashes[e.id]===derivedHash(e)),'CCMS_USAGE_STALE','Derived source changed or permission was revoked');return true;};
  validate();
  return {key,scopeId,context,draft,ccms:meta,personaHash,sourceHashes,isSourceAllowed,
    sourceFingerprint:derivedHash([meta.continuityStamp,meta.revisionIds,sourceHashes]),
    records:clone(draft.bundle.records),text:draft.bundle.text,
    messages:evidence.map(e=>({userId:e.speakerId.slice(3),messageId:e.messageId,text:e.text,evidenceId:e.id,originalSourceId:e.sourceId,time:Date.parse(e.eventTime.value??e.receivedAt),sender:e.speakerId})),validate};
}
/** Carry valid older subjective state without silently dropping its dependencies. */
export function retainDerivedSources(view,rows){
  for(const row of rows.filter(Boolean)){
    const missing=row.ccms.evidenceIds.filter(id=>!view.ccms.evidenceIds.includes(id));
    requireCcms(view.ccms.evidenceIds.length+missing.length<=100,'CCMS_CAPACITY','Derived source history requires bounded archival');
    const originals=missing.length?view.draft.channel.evidence(missing).evidence:[];
    for(const e of originals){requireCcms(row.sourceHashes[e.id]===derivedHash(e),'CCMS_USAGE_STALE','Retained source changed');view.ccms.evidenceIds.push(e.id);view.sourceHashes[e.id]=derivedHash(e);}
  }
  view.validate();return view;
}
export function createDerivedViewStore({context,now=Date.now,assertCurrent=()=>assertCurrentRole(context)}){
  const file=derivedViewFile(context),codec=roleStateCodec(context,()=>({version:1,roleId:context.roleId,entries:[]}),value=>{
    requireCcms(value.version===1&&value.roleId===context.roleId&&Array.isArray(value.entries)&&value.entries.length<=256,'CCMS_DERIVED_CORRUPT','Derived view file is invalid');
    for(const e of value.entries)requireCcms(e&&typeof e.id==='string'&&['agent','insight','diary','change'].includes(e.kind)&&e.roleId===context.roleId&&Number.isSafeInteger(e.roleEpoch)&&typeof e.scopeId==='string'&&e.ccms?.version===1&&Array.isArray(e.ccms.evidenceIds)&&Array.isArray(e.ccms.revisionIds)&&typeof e.ccms.continuityStamp==='string'&&e.payloadHash===derivedHash(e.payload),'CCMS_DERIVED_CORRUPT','Derived row or body hash is invalid');
    for(const e of value.entries)if(e.kind==='change')requireCcms(typeof e.payload.notify==='boolean'&&Object.values(DERIVED_CHANGE_TEXTS).includes(e.payload.text)&&Object.keys(e.payload).every(k=>['notify','text'].includes(k))&&e.ccms.evidenceIds.length===0&&e.ccms.revisionIds.length===0&&Object.keys(e.sourceHashes).length===0,'CCMS_DERIVED_CORRUPT','Invalid metadata-only notice');
  });
  const memoryPaths=resolveMemoryCardPaths(path.join(context.roleDir,'memory'));
  // Match erasure's memory lock before taking the derived file lock. Keep
  // source validation and fsync/rename in the same synchronous critical section.
  // Independent CLI workers are coordinated here, not declared stopped by the UI.
  const write=(view,options)=>withMemoryLock(memoryPaths,()=>{
    assertCurrent();view.validate();return transactState(file,options);
  });
  const read=()=>{assertCurrent();return loadState(file,codec);};
  function accepts(row,view){
    view.validate();
    if(row.roleEpoch!==context.epoch||row.scopeId!==view.scopeId||row.ccms.continuityStamp!==view.ccms.continuityStamp||row.personaHash!==view.personaHash)return false;
    if(!row.ccms.revisionIds.every(id=>view.ccms.revisionIds.includes(id)))return false;
    const originals=row.ccms.evidenceIds.length?view.draft.channel.evidence(row.ccms.evidenceIds).evidence:[];
    return originals.length===row.ccms.evidenceIds.length&&originals.every(e=>view.isSourceAllowed(e)&&row.sourceHashes[e.id]===derivedHash(e));
  }
  function rows(kind,view){return read().entries.filter(e=>e.kind===kind&&e.scopeId===view.scopeId&&accepts(e,view)).sort((a,b)=>Date.parse(a.generatedAt)-Date.parse(b.generatedAt));}
  const baseId=(kind,view,slot=kind)=>read().entries.find(e=>e.scopeId===view.scopeId&&e.kind===kind&&e.slot===slot)?.id??null;
  function put(kind,view,payload,{slot=kind,expectedId}={}){
    assertCurrent();view.validate();requireCcms(view.ccms.evidenceIds.length||kind==='change','CCMS_DERIVED_SOURCE','Derived text requires original evidence');
    if(kind==='change')requireCcms(typeof payload.notify==='boolean'&&Object.values(DERIVED_CHANGE_TEXTS).includes(payload.text)&&Object.keys(payload).every(k=>['notify','text'].includes(k)),'CCMS_DERIVED_SOURCE','Source-free notices must be fixed metadata, never remembered text');
    requireCcms(Buffer.byteLength(JSON.stringify(payload),'utf8')<=32000,'CCMS_CAPACITY','Derived payload too large');
    const fingerprint=kind==='change'?derivedHash([view.scopeId,view.ccms.continuityStamp]):view.sourceFingerprint;
    const id='dv_'+derivedHash([context.roleId,context.epoch,view.scopeId,slot,fingerprint,view.personaHash]).slice(0,40);
    return write(view,{codec,operationId:'derived:'+id,intent:{id,kind,slot,sourceFingerprint:fingerprint},mutate:state=>{
      assertCurrent();view.validate();
      const current=state.entries.find(e=>e.scopeId===view.scopeId&&e.kind===kind&&e.slot===slot);
      requireCcms(expectedId===undefined||(current?.id??null)===expectedId,'STATE_CONFLICT','A newer derived view committed while this worker was generating');
      state.entries=state.entries.filter(e=>!(e.scopeId===view.scopeId&&e.kind===kind&&e.slot===slot));
      requireCcms(state.entries.length<256,'CCMS_CAPACITY','Derived views require controlled archival');
      state.entries.push({id,kind,slot,roleId:context.roleId,roleEpoch:context.epoch,scopeId:view.scopeId,generatedAt:new Date(now()).toISOString(),
        sourceFingerprint:fingerprint,personaHash:view.personaHash,sourceHashes:kind==='change'?{}:clone(view.sourceHashes),ccms:kind==='change'?{...clone(view.ccms),revisionIds:[],evidenceIds:[]}:clone(view.ccms),payload:clone(payload),payloadHash:derivedHash(payload),deliveredAt:null});
      return {id,stored:true};
    }});
  }
  function delivered(ids,view){
    if(!ids.length)return;view.validate();
    return write(view,{codec,operationId:'derived-delivered:'+derivedHash(ids),intent:{ids},mutate:state=>{
      assertCurrent();view.validate();for(const id of ids){const row=state.entries.find(e=>e.id===id);requireCcms(row&&accepts(row,view),'CCMS_USAGE_STALE','Delivered view was superseded');row.deliveredAt=new Date(now()).toISOString();}return {delivered:ids.length};}});
  }
  return Object.freeze({file,read,rows,put,delivered,accepts,baseId});
}
