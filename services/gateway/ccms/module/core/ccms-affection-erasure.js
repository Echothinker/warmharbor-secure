/** Exact relationship-source erasure, not score replay or a second ledger.
 * Unknown legacy bodies/receipts are blockers. No text enters the effect plan. */
import crypto from 'node:crypto';
import {validateRelationProof} from './ccms-relation-sources.mjs';
import {evidenceIdForSource} from './ccms-kernel.js';
import {requireCcms} from './ccms-contract.js';
const need=(ok,message)=>requireCcms(ok,'CCMS_AFFECTION_ERASURE',message);
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v,allowed)=>object(v)&&Object.keys(v).every(k=>allowed.includes(k));
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const identifier=s=>typeof s==='string'&&/^[a-zA-Z0-9_:-]{1,240}$/.test(s);
const user=s=>typeof s==='string'&&/^\d{1,20}$/.test(s);
const finite=n=>Number.isFinite(n);
const score=n=>finite(n)&&n>=0&&n<=100;
const unique=a=>Array.isArray(a)&&new Set(a).size===a.length;
const levels=['陌生','初识','认识','熟悉','亲近','特别亲近'];
const kinds=['positive_mild','positive_strong','shared_experience','mutual_understanding','minor_misunderstanding','serious_disrespect'];
export const AFFECTION_OWNER_NOTE='主人授权调整（操作与数值见结构字段）';
export const AFFECTION_ERASED_MESSAGE='关系来源已清除；保留的历史聚合值已停用，当前关系须复核。';
export function validRelationshipErasedMarker(v){return keys(v,['version','epoch'])&&v.version===1&&Number.isSafeInteger(v.epoch)&&v.epoch>=1;}

function sourceBinding(refs,{roleId,evidenceIds}){
  need(/^qq:(private|group):\d{1,20}$/.test(refs.scopeId),'Relationship source scope is unknown');
  need(unique(refs.evidenceIds)&&refs.evidenceIds.length>0&&refs.evidenceIds.length<=6&&Array.isArray(refs.sourceIds)&&refs.sourceIds.length===refs.evidenceIds.length,'Relationship source set is incomplete');
  for(let i=0;i<refs.evidenceIds.length;i++){
    const id=refs.evidenceIds[i],sourceId=refs.sourceIds[i];
    need(typeof sourceId==='string'&&sourceId.length>0&&sourceId.length<=256&&evidenceIds.has(id),'Relationship source is outside registered lineage');
    need(id===evidenceIdForSource({roleId,scopeId:refs.scopeId,domain:'reality',origin:'real',runId:null,sourceId}),'Relationship evidence/source alias binding differs');
  }
}
function resultShape(result,kind,row){
  if(kind==='event'){
    if(result.changed===false){need(keys(result,['changed','reason'])&&['blocked-or-missing','no-event','duplicate','capped','bound'].includes(result.reason),'Unknown non-scoring event receipt');return;}
    need(keys(result,['changed','delta','before','after','levelChanged','level'])&&result.changed===true&&finite(result.delta)&&score(result.before)&&score(result.after)&&typeof result.levelChanged==='boolean'&&levels.includes(result.level),'Unknown scoring receipt');
    if(row)need(result.delta===row.delta&&result.before===row.before&&result.after===row.after,'Relationship history and receipt differ');
  }else if(kind==='touch')need(keys(result,['changed','userId'])&&result.changed===true&&user(result.userId),'Unknown touch receipt');
  else need(keys(result,['ok','op','from','to','level'])&&result.ok===true&&['set','add','sub','reset'].includes(result.op)&&score(result.from)&&score(result.to)&&levels.includes(result.level),'Unknown adjustment receipt');
}

/** evidenceIds is the trusted current lineage plus explicitly admitted revoked
 * IDs during cleanup/recovery. Alias derivation verifies the original binding
 * even after the source body has already been erased from the core. */
export function validateAffectionErasureState(value,{roleId,evidenceIds}={}){
  need(typeof roleId==='string'&&roleId&&evidenceIds instanceof Set,'Trusted relationship identity/lineage required');
  need(keys(value,['version','people','_state'])&&value.version===1&&object(value.people)&&Object.keys(value.people).length<=10000,'Unknown relationship document');
  const meta=value._state;
  need(keys(meta,['version','roleId','ownershipStatus','sequence','operations','deletionEpoch'])&&meta.version===1&&meta.roleId===roleId&&meta.ownershipStatus==='verified'&&Number.isSafeInteger(meta.sequence)&&meta.sequence>=0&&object(meta.operations)&&Object.keys(meta.operations).length<=10000,'Unknown relationship ownership/receipt metadata');
  need(meta.deletionEpoch===undefined||(Number.isSafeInteger(meta.deletionEpoch)&&meta.deletionEpoch>=0),'Invalid relationship erasure generation');
  const rowsByOperation=new Map();
  for(const [id,p] of Object.entries(value.people)){
    need(user(id)&&keys(p,['userId','affection','level','interactionCount','lastInteractionAt','firstSeenAt','confidence','memories','history','ownerLog','blocked','relationshipProofTruncated','relationshipSourceErased'])&&p.userId===id,'Relationship person identity/schema differs');
    need(score(p.affection)&&levels.includes(p.level)&&Number.isSafeInteger(p.interactionCount)&&p.interactionCount>=0&&finite(p.lastInteractionAt)&&finite(p.firstSeenAt)&&finite(p.confidence)&&p.confidence>=0&&p.confidence<=1&&typeof p.blocked==='boolean','Relationship numerical metadata is invalid');
    need(Array.isArray(p.memories)&&p.memories.length===0,'Legacy relationship memories require a dedicated source adapter');
    need(p.relationshipProofTruncated===undefined||p.relationshipProofTruncated===false,'Truncated relationship history cannot prove receipt provenance');
    need(p.relationshipSourceErased===undefined||validRelationshipErasedMarker(p.relationshipSourceErased),'Invalid erased relationship marker');
    need(Array.isArray(p.history)&&p.history.length<=200&&Array.isArray(p.ownerLog)&&p.ownerLog.length<=100,'Relationship history exceeds verified bounds');
    for(const h of p.history){
      need(keys(h,['at','kind','delta','evidence','fp','before','after','sourceIds','operationId','relationSource'])&&finite(h.at)&&kinds.includes(h.kind)&&finite(h.delta)&&typeof h.evidence==='string'&&h.evidence.length<=160&&/^[a-f0-9]{16}$/.test(h.fp)&&score(h.before)&&score(h.after),'Unknown relationship history body');
      validateRelationProof(h.relationSource);const proof=h.relationSource;
      need(proof.roleId===roleId&&proof.roleEpoch>=0&&proof.targetUserId===id&&JSON.stringify(h.sourceIds)===JSON.stringify(proof.sourceIds),'Relationship proof owner/source differs');
      sourceBinding({scopeId:proof.scopeId,evidenceIds:proof.ccms.evidenceIds,sourceIds:proof.sourceIds},{roleId,evidenceIds});
      need(identifier(h.operationId)&&!rowsByOperation.has(h.operationId),'Relationship history lacks a unique operation');
      rowsByOperation.set(h.operationId,{row:h,userId:id});
      need(Object.hasOwn(meta.operations,hash(h.operationId)),'Relationship history receipt is missing');
    }
    for(const row of p.ownerLog){
      need(keys(row,['at','op','from','to','note'])&&finite(row.at)&&['set','add','sub','reset'].includes(row.op)&&score(row.from)&&score(row.to),'Unknown owner adjustment history');
      need([AFFECTION_OWNER_NOTE,'守卫：主人初始值自动纠正'].includes(row.note),'Unmapped owner note must remain blocked');
    }
  }
  for(const [key,r] of Object.entries(meta.operations)){
    need(/^[a-f0-9]{64}$/.test(key)&&keys(r,['intent','result','relationshipOperation'])&&/^[a-f0-9]{64}$/.test(r.intent)&&object(r.result),'Unknown operation receipt schema');
    const m=r.relationshipOperation;
    if(m!==undefined){
      need(keys(m,['version','roleId','operationId','kind','userId','scopeId','evidenceIds','sourceIds'])&&m.version===1&&m.roleId===roleId&&identifier(m.operationId)&&hash(m.operationId)===key&&['event','touch','owner-adjust'].includes(m.kind)&&user(m.userId)&&Object.hasOwn(value.people,m.userId),'Unknown operation provenance');
      sourceBinding(m,{roleId,evidenceIds});
      const row=rowsByOperation.get(m.operationId);
      if(row)need(row.userId===m.userId&&JSON.stringify(row.row.sourceIds)===JSON.stringify(m.sourceIds)&&JSON.stringify(row.row.relationSource.ccms.evidenceIds)===JSON.stringify(m.evidenceIds),'Receipt and event sources differ');
      if(m.kind==='event'&&r.result.changed===true)need(row,'Scoring receipt has no retained history');
      resultShape(r.result,m.kind,row?.row);
    }else{
      const found=[...rowsByOperation].find(([id])=>hash(id)===key);
      need(found,'Legacy operation receipt cannot be attributed precisely');
      resultShape(r.result,'event',found[1].row);
    }
  }
  return true;
}

export function collectAffectionErasureEffects(value,refs){
  const es=new Set(refs.evidenceIds??[]),ss=new Set(refs.sourceIds??[]),ops=new Set(refs.operationIds??[]),affected=new Map(),aliases=new Set();
  const hits=m=>ops.has(m.operationId)||(m.evidenceIds??[]).some(id=>es.has(id))||(m.sourceIds??[]).some(id=>ss.has(id));
  const add=(id,kind)=>{let p=affected.get(id);if(!p){p={userId:id,historyRows:0,receipts:0,aggregate:'retained-inactive',availability:'review_required'};affected.set(id,p);}p[kind]++;};
  for(const [id,p] of Object.entries(value.people))for(const h of p.history){
    const m={operationId:h.operationId,evidenceIds:h.relationSource.ccms.evidenceIds,sourceIds:h.sourceIds};
    if(hits(m)){ops.add(h.operationId);add(id,'historyRows');}
    for(let i=0;i<m.evidenceIds.length;i++)if(es.has(m.evidenceIds[i]))aliases.add(m.sourceIds[i]);
  }
  const removed=[];
  for(const [key,r] of Object.entries(value._state.operations)){
    const m=r.relationshipOperation;
    if(m){for(let i=0;i<m.evidenceIds.length;i++)if(es.has(m.evidenceIds[i]))aliases.add(m.sourceIds[i]);if(hits(m)){ops.add(m.operationId);removed.push(key);add(m.userId,'receipts');}}
    else if([...ops].some(id=>hash(id)===key)){
      removed.push(key);
      const owner=Object.entries(value.people).find(([,p])=>p.history.some(h=>hash(h.operationId)===key));
      if(owner)add(owner[0],'receipts');
    }
  }
  return {users:[...affected.values()].sort((a,b)=>a.userId.localeCompare(b.userId)),operationIds:[...ops].filter(id=>!new Set(refs.operationIds??[]).has(id)).sort(),sourceIds:[...aliases].sort(),receiptKeys:removed.sort()};
}

export function eraseAffectionReferences(value,refs,{epoch,identity}={}){
  validateAffectionErasureState(value,identity);need(Number.isSafeInteger(epoch)&&epoch>=1,'Invalid erasure generation');
  const effects=collectAffectionErasureEffects(value,refs),out=structuredClone(value),removed=new Set([...refs.operationIds,...effects.operationIds]);
  for(const u of effects.users){const p=out.people[u.userId];p.history=p.history.filter(h=>!removed.has(h.operationId));p.relationshipSourceErased={version:1,epoch};}
  for(const key of effects.receiptKeys)delete out._state.operations[key];
  out._state.deletionEpoch=epoch;
  // Sequence changes once per deletion generation, so legacy CAS snapshots
  // cannot re-publish old bodies even when this target had no matching row.
  if(value._state.deletionEpoch!==epoch)out._state.sequence++;
  validateAffectionErasureState(out,identity);
  return {value:out,effects:{users:effects.users,retainedHistoricalAggregates:true,currentProjection:'review_required-for-affected-users'}};
}
