/** Current relationship projection, not a second score ledger.
 * Coarse scope continuity intentionally pauses a projection after any scoped
 * correction/retraction. Raw scores and manual adjustments remain historical.
 */
import path from 'node:path';
import {createDerivedQqHost,derivedHash,derivedUserAllowed} from './ccms-derived-views.js';
import {requireCcms} from './ccms-contract.js';
import {assertCurrentRole} from './state-context.mjs';
import {resolveMemoryCardPaths} from './memory-card.js';
import {withMemoryLock} from './memory-storage.js';
const issued=new WeakMap(),clone=value=>structuredClone(value);
const unique=values=>[...new Set(values)];
const fail=(ok,message)=>requireCcms(ok,'CCMS_RELATION_SOURCE',message);
export const RELATION_REVIEW_TEXT='关系来源待复核，暂不把历史好感度或变化当作当前结论。原记录与手动调整仍保留。';

export function validateRelationProof(p){
  fail(p&&p.version===1&&p.kind==='ccms-relation-input-v1','Invalid relationship source proof');
  fail(Object.keys(p).every(k=>['version','kind','roleId','roleEpoch','scopeId','targetUserId','sourceIds','sourceHashes','inputHash','ccms'].includes(k)),'Unknown relationship proof field');
  fail(typeof p.roleId==='string'&&Number.isSafeInteger(p.roleEpoch)&&/^qq:(private|group):\d{1,20}$/.test(p.scopeId)&&/^\d{1,20}$/.test(p.targetUserId),'Invalid relationship identity');
  fail(p.ccms?.version===1&&/^ccms-continuity-v1:[a-f0-9]{64}$/.test(p.ccms.continuityStamp),'Invalid relationship continuity');
  fail(Object.keys(p.ccms).every(k=>['version','continuityStamp','revisionIds','evidenceIds'].includes(k)),'Unknown relationship continuity field');
  const ids=p.ccms.evidenceIds;
  fail(Array.isArray(ids)&&ids.length>0&&ids.length<=6&&unique(ids).length===ids.length&&ids.every(id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(p.sourceHashes?.[id]??'')),'Invalid complete classification input');
  fail(Array.isArray(p.ccms.revisionIds)&&p.ccms.revisionIds.length===0,'Relationship classifier did not read memory propositions');
  fail(Object.keys(p.sourceHashes).length===ids.length&&Array.isArray(p.sourceIds)&&p.sourceIds.length===ids.length&&p.sourceIds.every(id=>typeof id==='string'&&id.length>0),'Invalid source references');
  fail(/^[a-f0-9]{64}$/.test(p.inputHash),'Invalid classification input hash');return true;
}

/** Only a locally issued handle inside the memory→relationship critical section
 * can attach proof. Model parameters and persisted JSON are not write authority. */
export function relationMetadataForWrite(handle,context){
  const entry=issued.get(handle);fail(entry?.active===true,'Relationship proof needs its active source transaction');
  const p=entry.proof;fail(p.roleId===context.roleId&&p.roleEpoch===context.epoch&&p.targetUserId===String(context.subjectUserId),'Relationship write identity changed');
  fail(derivedHash(context.sourceIds)===derivedHash(p.sourceIds),'Relationship write omitted a classification source');
  entry.validate();return clone(p);
}

export function createRelationSourceGuard({context,getConfig}){
  const qq=createDerivedQqHost({context,getConfig}),paths=resolveMemoryCardPaths(path.join(context.roleDir,'memory'));
  function scoped(key,fn){assertCurrentRole(context);return qq.runPreparation(()=>fn(qq.checkpoint(key)));}
  const keyOf=p=>p.scopeId.slice(3);
  function checkProofs(proofs){
    assertCurrentRole(context);
    const groups=new Map();
    for(const p of proofs){validateRelationProof(p);fail(p.roleId===context.roleId&&p.roleEpoch===context.epoch,'Relationship role epoch changed');const key=keyOf(p);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(p);}
    fail(groups.size<=32,'Relationship scope capacity requires review');
    for(const [key,rows] of groups)scoped(key,draft=>{
      fail(rows.every(p=>p.ccms.continuityStamp===draft.bundle.continuityStamp),'Relationship scope continuity changed; conservative review required');
      const ids=unique(rows.flatMap(p=>p.ccms.evidenceIds)),fresh=new Map();
      for(let i=0;i<ids.length;i+=100)for(const e of draft.channel.evidence(ids.slice(i,i+100)).evidence)fresh.set(e.id,e);
      for(const p of rows)for(const id of p.ccms.evidenceIds){const e=fresh.get(id);fail(e&&e.scopeId===p.scopeId&&derivedUserAllowed(e.speakerId.slice(3),getConfig())&&derivedHash(e)===p.sourceHashes[id],'Relationship original source changed or is unavailable');}
      draft.channel.validatePrepared(draft.bundle);
    });
    return true;
  }
  function capture({key,evidenceIds,targetUserId,continuityStamp}){
    fail(Array.isArray(evidenceIds)&&evidenceIds.length>0&&evidenceIds.length<=6&&unique(evidenceIds).length===evidenceIds.length,'Classification needs one to six actual messages');
    return scoped(key,draft=>{
      fail(draft.bundle.continuityStamp===continuityStamp,'Relationship input was superseded');
      const evidence=draft.channel.evidence(evidenceIds).evidence;
      fail(evidence.at(-1)?.speakerId==='qq:'+String(targetUserId),'Relationship target differs from actual last speaker');
      fail(evidence.every(e=>e.kind==='message'&&e.origin==='real'&&e.domain==='reality'&&e.scopeId==='qq:'+key&&derivedUserAllowed(e.speakerId.slice(3),getConfig())),'Relationship source is not an allowed actual message');
      const lines=evidence.map(e=>`${e.speakerId}: ${e.text.slice(0,100)}`).join('\n');
      const input=`【会话】${key}\n【对象QQ】${targetUserId}\n【最近对话】\n${lines}`;
      const proof={version:1,kind:'ccms-relation-input-v1',roleId:context.roleId,roleEpoch:context.epoch,scopeId:'qq:'+key,targetUserId:String(targetUserId),
        sourceIds:evidence.map(e=>e.sourceId),sourceHashes:Object.fromEntries(evidence.map(e=>[e.id,derivedHash(e)])),inputHash:derivedHash(input),
        ccms:{version:1,continuityStamp,revisionIds:[],evidenceIds:[...evidenceIds]}};
      validateRelationProof(proof);const handle=Object.freeze({});const entry={proof,active:false,validate:()=>{draft.channel.validatePrepared(draft.bundle);return checkProofs([proof]);}};
      issued.set(handle,entry);entry.validate();return Object.freeze({handle,input,sourceIds:Object.freeze([...proof.sourceIds])});
    });
  }
  function commit(handle,fn){
    const entry=issued.get(handle);fail(entry&&entry.proof.roleId===context.roleId&&typeof fn==='function','Unknown relationship source transaction');
    return withMemoryLock(paths,()=>{entry.validate();entry.active=true;try{const result=fn();fail(!result?.then,'Relationship commit must be synchronous');return result;}finally{entry.active=false;}});
  }
  function review(store,userId,{reload}={}){
    assertCurrentRole(context);const id=String(userId),person=store.people?.[id],fingerprint=derivedHash(person??null);
    let availability='available',reason=null;
    try{
      if(person?.relationshipSourceErased)fail(false,'Relationship source was erased; historical aggregate remains inactive');
      if(person?.relationshipProofTruncated)fail(false,'Relationship history exceeded verifiable retention');
      const history=person?.history??[];fail(history.length<=200,'Relationship history requires review');
      for(const row of history)fail(row.relationSource?.targetUserId===id,'Historical relationship impact has no complete proof');
      checkProofs(history.map(row=>row.relationSource));
    }catch(error){availability='review_required';reason={code:error.code??'CCMS_RELATION_UNAVAILABLE',message:error.message};}
    const state=Object.freeze({availability,conservativeScopeInvalidation:true,...(reason?{reason}:{} )});
    const validate=()=>{
      assertCurrentRole(context);
      // A review notice carries no numerical relationship assertion.
      if(availability!=='available')return true;
      fail(typeof reload==='function','Current relationship delivery needs a fresh ledger reader');
      const current=reload();fail(derivedHash(current.people?.[id]??null)===fingerprint,'Relationship ledger changed after preparation');
      const now=review(current,id,{reload});fail(now.state.availability==='available','Relationship sources changed before delivery');return true;
    };
    return Object.freeze({state,validate});
  }
  return Object.freeze({capture,commit,review});
}
