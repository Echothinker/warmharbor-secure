/** Fixed role-QQ social formats. No source guessing, filesystem I/O or authority. */
import crypto from 'node:crypto';
import {requireCcms,instant} from './ccms-contract.js';
const need=(v,m)=>requireCcms(v,'CCMS_SOCIAL_UNVERIFIED',m);
export const socialHash=v=>crypto.createHash('sha256').update(JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x)).digest('hex');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
export const socialOperationId=operationId=>'social-op-sha256:'+sha(operationId);
// Integrity witness for the complete host-captured set, not a secret signature
// or a boundary against arbitrary same-process/disk code.
export function sealSocialProof(value){const {proofHash,...body}=value;return {...body,proofHash:socialHash(body)};}
const exact=(v,keys)=>{need(v&&typeof v==='object'&&!Array.isArray(v),'Object required');need(Object.keys(v).every(k=>keys.includes(k)),'Unknown social field');};
const str=(v,max=4000)=>need(typeof v==='string'&&v.length<=max,'Invalid social text');
const id=v=>need(typeof v==='string'&&v.length>0&&v.length<=256,'Invalid source identity');
const num=v=>need(Number.isFinite(v),'Invalid social number');
const integer=v=>need(Number.isSafeInteger(v)&&v>=0,'Invalid social sequence');
const hash=v=>need(typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),'Invalid source hash');
const unique=v=>{need(Array.isArray(v)&&new Set(v).size===v.length,'Duplicate references');return v;};
export function legacySocialIds(e){
 const group=e.scopeId.slice('qq:group:'.length),user=e.speakerId.slice(3),mid=e.messageId;
 const values=[['group:'+group,mid],[group,mid]];
 if(/^-?\d+$/.test(mid)&&Number.isSafeInteger(Number(mid))&&String(Number(mid))===mid)values.push([group,Number(mid)]);
 return [...new Set(values.map(([scope,raw])=>'source:'+sha(JSON.stringify([e.roleId,scope,user,raw,null,null]))))];
}
export function validateSocialProof(proof,{roleId,evidence={},revokedEvidenceIds=new Set()}={}){
 exact(proof,['version','kind','roleId','scopeId','roleEpoch','baseDeletionEpoch','continuityStamp','inputHash','refs','proofHash']);
 hash(proof.proofHash);need(sealSocialProof(proof).proofHash===proof.proofHash,'Complete input proof changed');
 need(proof.version===1&&proof.kind==='qq-social-input-v1'&&proof.roleId===roleId,'Missing complete role source proof');
 need(/^qq:group:\d{1,20}$/.test(proof.scopeId),'Only actual QQ group scope is supported');integer(proof.roleEpoch);integer(proof.baseDeletionEpoch);str(proof.continuityStamp,180);need(proof.continuityStamp.length>0,'Missing continuity');hash(proof.inputHash);
 need(Array.isArray(proof.refs)&&proof.refs.length>0&&proof.refs.length<=100,'Incomplete source set');
 unique(proof.refs.map(r=>r.evidenceId));
 for(const ref of proof.refs){
  exact(ref,['evidenceId','sourceId','sourceHash','legacyIds']);id(ref.evidenceId);id(ref.sourceId);hash(ref.sourceHash);
  need(/^ev_[a-f0-9]{40}$/.test(ref.evidenceId)&&ref.sourceId.startsWith('qq-message:'+proof.scopeId+':'),'Invalid canonical source');
  need(ref.evidenceId==='ev_'+socialHash([roleId,proof.scopeId,'reality','real',null,ref.sourceId]).slice(0,40),'Source identity does not match role/scope');
  need(unique(ref.legacyIds).length>=2&&ref.legacyIds.length<=3&&ref.legacyIds.every(x=>/^source:[a-f0-9]{64}$/.test(x)),'Invalid observation aliases');
  const e=evidence[ref.evidenceId];
  if(!e){need(revokedEvidenceIds.has(ref.evidenceId),'Source is absent or unknown');continue;}
  need(e.roleId===roleId&&e.scopeId===proof.scopeId&&e.domain==='reality'&&e.origin==='real'&&e.runId===null&&e.kind==='message'&&e.platform==='qq','Source scope/type differs');
  need(e.sourceId===ref.sourceId&&socialHash(e)===ref.sourceHash&&ref.sourceId==='qq-message:'+proof.scopeId+':'+e.messageId,'Source version changed');
  need(JSON.stringify(legacySocialIds(e).sort())===JSON.stringify([...ref.legacyIds].sort()),'Source alias differs from actual producer');
 }
 return proof;
}
const types=new Set(['member','relation','culture','lesson']);
function state(meta,roleId){
 exact(meta,['version','sequence','operations','roleId','ownershipStatus']);need(meta.version===1&&meta.roleId===roleId&&meta.ownershipStatus==='verified','Unverified social state');integer(meta.sequence);
 need(meta.operations&&typeof meta.operations==='object'&&!Array.isArray(meta.operations),'Invalid social receipts');
}
export function decodeSocialDocument(text,kind,identity){
 const rows=String(text).split('\n').filter(s=>s.trim()).map(s=>JSON.parse(s));let header=null;
 if(types.has(kind)){
  need(rows.length>0,'Missing social state header');exact(rows[0],['_ccmsState']);header=rows.shift()._ccmsState;state(header,identity.roleId);
 }
 for(const r of rows){
  const p=validateSocialProof(r.ccmsSource,identity),aliases=new Set(p.refs.flatMap(x=>x.legacyIds));
  if(types.has(kind)){
   exact(r,['id','type','roleId','group','subjectUserId','ownershipStatus','sourceIds','subject','topic','content','kind','confidence','observations','firstSeenAt','lastVerifiedAt','sources','conflicts','status','ccmsSource']);
   id(r.id);need(r.type===kind&&r.roleId===identity.roleId&&r.ownershipStatus==='verified'&&p.scopeId==='qq:group:'+r.group,'Row role/type/scope mismatch');
   need(/^\d{1,20}$/.test(r.subjectUserId),'Unknown social subject');for(const k of ['subject','topic','content'])str(r[k]);
   need(['fact','guess','impression'].includes(r.kind)&&['candidate','disputed','active','stale','overturned'].includes(r.status),'Invalid social classification');
   num(r.confidence);need(r.confidence>=0&&r.confidence<=1,'Invalid confidence');integer(r.observations);need(r.observations>0,'Missing observations');instant(r.firstSeenAt);instant(r.lastVerifiedAt);
   need(unique(r.sourceIds).length>0&&r.sourceIds.every(x=>aliases.has(x)),'Unbound quoted source');
   need(Array.isArray(r.sources)&&r.sources.length<=10&&Array.isArray(r.conflicts),'Invalid social detail');
   for(const s of r.sources){exact(s,['id','userId','at','quote']);need(aliases.has(s.id)&&s.userId===r.subjectUserId,'Unknown quote source');num(s.at);str(s.quote,4000);}
   for(const c of r.conflicts){exact(c,['at','sourceIds','content']);instant(c.at);need(unique(c.sourceIds).length>0&&c.sourceIds.every(x=>aliases.has(x)),'Conflict has no bound input');str(c.content);}
  }else if(kind==='raw'){
   exact(r,['id','at','time','uid','groupId','roleId','name','text','ccmsSource']);id(r.id);num(r.at);instant(r.time);str(r.name);str(r.text);need(r.roleId===identity.roleId&&p.scopeId==='qq:group:'+r.groupId&&p.refs.length===1,'Raw source scope differs');
   const e=identity.evidence?.[p.refs[0].evidenceId];if(e)need(e.messageId===r.id&&e.speakerId==='qq:'+r.uid&&e.text===r.text&&Date.parse(e.eventTime.value)===r.at&&Date.parse(r.time)===r.at,'Raw differs from actual evidence');
  }else if(kind==='observe'){
   exact(r,['at','groupId','roleId','userId','sourceId','sender','text','ccmsSource']);instant(r.at);str(r.sender);str(r.text);need(r.roleId===identity.roleId&&p.scopeId==='qq:group:'+r.groupId&&p.refs.length===1&&aliases.has(r.sourceId),'Observation source mismatch');
   const e=identity.evidence?.[p.refs[0].evidenceId];if(e)need(e.speakerId==='qq:'+r.userId&&e.text===r.text&&e.eventTime.value===r.at,'Observation differs from actual evidence');
  }else if(kind==='fragments'){
   exact(r,['kind','platform','threadId','parent','text','at','sender','ccmsSource']);need(r.kind==='reply-pair'&&r.platform==='qq-group'&&p.scopeId==='qq:group:'+r.threadId&&p.refs.length<=2,'Unsupported reply-pair');for(const k of ['parent','text','sender'])str(r[k]);instant(r.at);
   const texts=p.refs.map(x=>identity.evidence?.[x.evidenceId]?.text);if(!p.refs.some(x=>identity.revokedEvidenceIds?.has(x.evidenceId)))need(texts.includes(r.parent)&&texts.includes(r.text),'Pair has unbound text');
  }else need(false,'Unknown social format');
 }
 if(header){
  unique(rows.map(x=>x.id));const ids=new Set(rows.map(x=>x.id));
  for(const [op,value]of Object.entries(header.operations)){
   hash(op);exact(value,['intent','result']);hash(value.intent);exact(value.result,['id','action']);need(ids.has(value.result.id)&&['created','merged','disputed','duplicate'].includes(value.result.action),'Unknown or orphan social receipt');
  }
 }
 return {header,rows};
}
export function encodeSocialDocument(doc){return [...(doc.header?[{_ccmsState:doc.header}]:[]),...doc.rows].map(x=>JSON.stringify(x)).join('\n')+(doc.header||doc.rows.length?'\n':'');}
export function validateSocialCursor(value,kind,roleId){
 state(value._state,roleId);need(Object.keys(value._state.operations).length===0,'Unexpected cursor operation');
 if(kind==='cursor'){for(const [key,v]of Object.entries(value))if(key!=='_state'){need(/^\d{1,20}$/.test(key),'Unknown cursor content');num(v);need(v>=0,'Invalid cursor time');}}
 else{exact(value,['lastTs','lastSeq','updatedAt','_state']);integer(value.lastTs);integer(value.lastSeq);if(value.updatedAt!==undefined)instant(value.updatedAt);}
}
export function socialEffects(doc,refs){
 const ev=new Set(refs.evidenceIds),src=new Set(refs.sourceIds);const removed=doc.rows.filter(r=>r.ccmsSource.refs.some(e=>ev.has(e.evidenceId)||src.has(e.sourceId)||e.legacyIds.some(x=>src.has(x))));
 const ids=new Set(removed.map(r=>r.id).filter(Boolean));
 return {rows:removed,ids,sourceIds:[...new Set(removed.flatMap(r=>r.ccmsSource.refs.filter(e=>ev.has(e.evidenceId)||src.has(e.sourceId)||e.legacyIds.some(x=>src.has(x))).flatMap(e=>[e.sourceId,...e.legacyIds])))],
  operationIds:doc.header?Object.entries(doc.header.operations).filter(([,r])=>ids.has(r.result.id)).map(([key])=>'social-op-sha256:'+key):[]};
}
export function eraseSocialDocument(doc,refs){
 const effects=socialEffects(doc,refs),gone=new Set(effects.rows),header=doc.header?structuredClone(doc.header):null;
 if(header){for(const [key,r]of Object.entries(header.operations))if(effects.ids.has(r.result.id))delete header.operations[key];if(gone.size)header.sequence++;}
 return {header,rows:doc.rows.filter(r=>!gone.has(r))};
}
