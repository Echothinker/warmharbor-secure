/** Pure schema checks for exact runtime artifacts. No path discovery or writes.
 * Unknown text fields are not promoted to protected metadata by filename. */
import {requireCcms} from './ccms-contract.js';
import {purposeStateHash} from './ccms-qq-purpose.js';
import {createPurposeState,normalizeQqPurposeActivity} from './purpose-engine.js';
import {derivedHash,DERIVED_CHANGE_TEXTS} from './ccms-derived-views.js';
const need=(ok,message)=>requireCcms(ok,'CCMS_INVENTORY_INVALID',message);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
function keys(v,allowed,label){need(object(v)&&Object.keys(v).every(k=>allowed.includes(k)),'Unsupported '+label+' schema');}
const number=v=>typeof v==='number'&&Number.isFinite(v);
const id=v=>typeof v==='string'&&v.length<=240&&/^[a-zA-Z0-9_.:@+\/-]*$/.test(v);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const date=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\d$/.test(v);
const instant=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v)&&Number.isFinite(Date.parse(v));
const category=v=>['qq','bili','other'].includes(v);
const stateStatus=v=>['reserved','started','uncertain','settled','cancelled'].includes(v);
const request=v=>typeof v==='string'&&(/^(?:pet-complete:[a-f0-9-]{36}:\d+|ccms-extract:extract_[a-f0-9]{40}|derived:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}:[0-2])$/.test(v));
function numericFields(v,names){for(const k of names)if(own(v,k))need(number(v[k]),'Non-numeric accounting field '+k);}
function pair(v){keys(v,['cost','tokens'],'accounting pair');need(number(v.cost)&&number(v.tokens),'Invalid accounting pair');}
function amounts(v){keys(v,['cny','tokens'],'budget limits');need([v.cny,v.tokens].every(n=>n===null||number(n)),'Invalid budget limits');}
function buckets(v){keys(v,['cacheMiss','cacheHit','cacheWrite','output','reasoning'],'usage buckets');need(Object.values(v).every(number),'Invalid usage buckets');}
function heartbeat(v){keys(v,['ownerId','pid','at','atUTC','revoked'],'collector heartbeat');need(id(v.ownerId)&&number(v.pid)&&number(v.at)&&instant(v.atUTC)&&typeof v.revoked==='boolean','Invalid collector heartbeat');}
function reservation(v){
 keys(v,['requestId','category','ceiling','model','accounting','fingerprint','status','createdAtUTC','billingDay','startedAtUTC','uncertainAtUTC','actual','exceededCeiling','settledAtUTC','receipt'],'reservation');
 need(request(v.requestId)&&category(v.category)&&id(v.model)&&v.accounting==='external'&&hex(v.fingerprint)&&stateStatus(v.status),'Unrecognized reservation identity');
 amounts(v.ceiling);need(instant(v.createdAtUTC)&&date(v.billingDay),'Invalid reservation date');
 for(const k of ['startedAtUTC','uncertainAtUTC','settledAtUTC'])if(own(v,k))need(instant(v[k]),'Invalid reservation timestamp');
 if(own(v,'actual')&&v.actual!==null)pair(v.actual);if(own(v,'exceededCeiling'))need(typeof v.exceededCeiling==='boolean','Invalid exceeded flag');
 if(own(v,'receipt')){
  keys(v.receipt,['fingerprint','result'],'settlement receipt');need(hex(v.receipt.fingerprint),'Invalid settlement fingerprint');
  const r=v.receipt.result;keys(r,['requestId','status','actual','exceededCeiling','committed','duplicate'],'settlement result');
  need(r.requestId===v.requestId&&stateStatus(r.status)&&typeof r.exceededCeiling==='boolean'&&typeof r.committed==='boolean'&&typeof r.duplicate==='boolean','Invalid settlement result');if(r.actual!==null)pair(r.actual);
 }
}
export function validateBudgetErasureMetadata(name,v){
 if(name==='token-budget.json'){
  keys(v,['version','updatedAt','limits'],'budget settings');need(v.version===1&&number(v.updatedAt),'Invalid budget settings');keys(v.limits,['qq','bili','other','total'],'budget scopes');Object.values(v.limits).forEach(amounts);return true;
 }
 if(name==='token-usage-daily.json'){
  keys(v,['day','at','source','qq','bili','other','total','sessions','publicationRevision'],'daily usage');need(date(v.day)&&number(v.at)&&v.source==='surfcore-plugin','Unrecognized daily usage source');
  for(const k of ['qq','bili','other','total'])pair(v[k]);need(object(v.sessions)&&Object.entries(v.sessions).every(([k,x])=>id(k)&&category(x)),'Invalid daily session categories');numericFields(v,['publicationRevision']);return true;
 }
 need(name==='token-usage-state.json','Unknown budget artifact');
 keys(v,['version','day','updatedAt','categories','sessions','_budget'],'budget state');need(v.version===1&&(v.day===null||date(v.day))&&number(v.updatedAt),'Invalid budget state header');
 keys(v.categories,['qq','bili','other'],'budget categories');Object.values(v.categories).forEach(pair);need(object(v.sessions),'Invalid session usage table');
 for(const [sid,s]of Object.entries(v.sessions)){
  need(id(sid),'Invalid session accounting identity');keys(s,['category','createdAt','lastSeenAt','seen','dayTokens','dayCost','lastSeq','model','preset','title','needsBackfill'],'accounting session');
  need((s.category===null||category(s.category))&&(s.model==null||id(s.model))&&(s.preset==null||id(s.preset)),'Invalid accounting session identity');
  // Session titles can contain the original conversation. Only the literal
  // title emitted by the CCMS billing writer (or no title) is body-free.
  need(s.title==null||s.title===''||s.title==='CCMS external request','Session title requires a dedicated content eraser');
  numericFields(s,['createdAt','lastSeenAt','dayTokens','dayCost','lastSeq']);buckets(s.seen);if(own(s,'needsBackfill'))need(typeof s.needsBackfill==='boolean','Invalid backfill flag');
 }
 if(v._budget){const b=v._budget;keys(b,['version','collectorRevision','billingTimeZone','budgetKnown','collectorReady','publication','reservations','heartbeat','haltReason'],'budget coordination');
  need(b.version===1&&number(b.collectorRevision)&&id(b.billingTimeZone)&&typeof b.budgetKnown==='boolean'&&typeof b.collectorReady==='boolean','Invalid budget coordination');
  keys(b.publication,['phase','atUTC','revision'],'budget publication');need(['uninitialized','pending','ready'].includes(b.publication.phase),'Invalid publication phase');if(own(b.publication,'atUTC'))need(instant(b.publication.atUTC),'Invalid publication timestamp');numericFields(b.publication,['revision']);
  need(object(b.reservations)&&Object.keys(b.reservations).length<=4096,'Invalid reservations');for(const [rid,r]of Object.entries(b.reservations)){need(hex(rid),'Invalid reservation key');reservation(r);}
  if(b.heartbeat)heartbeat(b.heartbeat);if(own(b,'haltReason'))need(b.haltReason==='Actual provider usage exceeded the reserved request ceiling; review required','Unrecognized budget halt text');
 }
 return true;
}
export function validatePetHostErasureMetadata(v){
 keys(v,['version','baseUrl','token','api','pluginVersion','updatedAt'],'pet host');
 let url;try{url=new URL(v.baseUrl);}catch{}
 need(v.version===1&&url&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash&&
  typeof v.token==='string'&&/^[a-f0-9]{32,80}$/.test(v.token)&&v.api==='/dsh-surfcore/pet-api'&&id(v.pluginVersion)&&instant(v.updatedAt),'Invalid pet host metadata');return true;
}
const ids=v=>Array.isArray(v)&&v.length<=100&&new Set(v).size===v.length&&v.every(x=>typeof x==='string'&&x&&x.length<=256);
/** Only the actual source-bound M7 cache. Payload belongs to the whole row;
 * metadata/receipts cannot carry arbitrary retained prose. */
export function validateDerivedErasureState(v,{roleId,evidenceIds,revisionIds}){
 keys(v,['version','roleId','entries','_state'],'derived view');
 need(v.version===1&&v.roleId===roleId&&Array.isArray(v.entries)&&v.entries.length<=256,'Invalid derived view owner/header');
 const meta=v._state;keys(meta,['version','roleId','ownershipStatus','sequence','operations'],'derived state metadata');
 need(meta.version===1&&meta.roleId===roleId&&meta.ownershipStatus==='verified'&&Number.isSafeInteger(meta.sequence)&&meta.sequence>=0&&object(meta.operations)&&Object.keys(meta.operations).length<=10000,'Invalid derived commit metadata');
 const viewId=x=>typeof x==='string'&&/^dv_[a-f0-9]{40}$/.test(x);
 for(const [id,receipt]of Object.entries(meta.operations)){
  keys(receipt,['intent','result'],'derived receipt');need(hex(id)&&hex(receipt.intent),'Invalid derived operation digest');
  const r=receipt.result;
  if(own(r??{},'stored')){keys(r,['id','stored'],'derived store receipt');need(viewId(r.id)&&r.stored===true,'Invalid derived store result');}
  else{keys(r,['delivered'],'derived delivery receipt');need(Number.isSafeInteger(r.delivered)&&r.delivered>=1&&r.delivered<=256,'Invalid derived delivery result');}
 }
 const seen=new Set(),slots=new Set();
 for(const e of v.entries){
  keys(e,['id','kind','slot','roleId','roleEpoch','scopeId','generatedAt','sourceFingerprint','personaHash','sourceHashes','ccms','payload','payloadHash','deliveredAt'],'derived row');
  need(viewId(e.id)&&!seen.has(e.id)&&['agent','insight','diary','change'].includes(e.kind)&&e.roleId===roleId&&Number.isSafeInteger(e.roleEpoch)&&e.roleEpoch>=0,'Invalid derived row identity');seen.add(e.id);
  need(typeof e.scopeId==='string'&&/^qq:(?:private|group):\d{1,20}$/.test(e.scopeId)&&instant(e.generatedAt)&&(e.deliveredAt===null||instant(e.deliveredAt)),'Invalid derived context/time');
  const slotOk=e.kind==='change'?e.slot==='continuity'||/^maintenance:\d{1,17}$/.test(e.slot):e.kind==='diary'?/^diary:\d{4}-\d\d-\d\d$/.test(e.slot):e.slot===e.kind;
  const slot=JSON.stringify([e.scopeId,e.kind,e.slot]);need(slotOk&&!slots.has(slot),'Unknown/duplicate derived slot');slots.add(slot);
  need(hex(e.sourceFingerprint)&&hex(e.personaHash)&&object(e.payload)&&Buffer.byteLength(JSON.stringify(e.payload),'utf8')<=32000&&e.payloadHash===derivedHash(e.payload),'Invalid derived body/hash');
  const c=e.ccms;keys(c,['version','continuityStamp','revisionIds','evidenceIds'],'derived provenance');
  need(c.version===1&&typeof c.continuityStamp==='string'&&/^ccms-continuity-v1:[a-f0-9]{64}$/.test(c.continuityStamp)&&ids(c.revisionIds)&&ids(c.evidenceIds),'Invalid derived provenance');
  need(c.revisionIds.every(id=>revisionIds.has(id))&&c.evidenceIds.every(id=>evidenceIds.has(id)),'Derived source absent from registered lineage');
  need(object(e.sourceHashes)&&Object.keys(e.sourceHashes).length===c.evidenceIds.length&&c.evidenceIds.every(id=>hex(e.sourceHashes[id])),'Invalid derived source hashes');
  if(e.kind==='change'){
   keys(e.payload,['notify','text'],'derived metadata notice');need(c.revisionIds.length===0&&c.evidenceIds.length===0&&typeof e.payload.notify==='boolean'&&Object.values(DERIVED_CHANGE_TEXTS).includes(e.payload.text),'Unknown source-free derived text');
  }else need(c.evidenceIds.length>0,'Derived body requires original evidence');
 }
 return true;
}
export function validatePurposeErasureState(v,{evidenceIds,revisionIds}){
 keys(v,[...Object.keys(createPurposeState(0)),'ccmsPurpose','ccmsInactive','qqActivity'],'purpose');need(v.version===createPurposeState(0).version&&date(v.day),'Invalid purpose header');
 if(own(v,'qqActivity')){try{normalizeQqPurposeActivity(v.qqActivity);}catch{need(false,'Invalid QQ purpose activity metadata');}}
 for(const key of ['history'])need(Array.isArray(v[key])&&v[key].length===0,'Unmapped purpose history');
 for(const key of ['lastPurpose','lastText','lastEmotionText','lastGoalId'])need(v[key]==='','Unmapped purpose output text');
 for(const key of ['goals','observations','pending'])need(Array.isArray(v[key])&&v[key].length<=200,'Invalid purpose cache');
 numericFields(v,['countToday','lastRunAt','lastAttemptAt','lastSentAt','nextFireAt','attempts','drivesAt','lastMaterialCount','lastCandidateCount']);
 keys(v.drives,Object.keys(createPurposeState(0).drives),'purpose drives');need(id(v.lastOutcome)&&id(v.lastEmotion)&&Object.values(v.drives).every(number),'Invalid purpose scheduling/drive metadata');
 if(v.lastSkip!==null){keys(v.lastSkip,['at','reason'],'purpose skip');need(number(v.lastSkip.at)&&id(v.lastSkip.reason),'Unmapped purpose skip text');}
 if(v.ccmsInactive!=null){const old=v.ccmsInactive;keys(old,['reason','at','goals','observations','pending'],'inactive purpose');need(old.reason==='unversioned-purpose-material'&&instant(old.at)&&['goals','observations','pending'].every(k=>Array.isArray(old[k])&&old[k].length===0),'Inactive purpose contains unmapped text');}
 const c=v.ccmsPurpose;
 if(c==null){need(['goals','observations','pending'].every(k=>v[k].length===0),'Unversioned purpose cache');return 'empty';}
 keys(c,['version','continuityStamp','revisionIds','evidenceIds','sourceEvidenceId','personaHash','stateHash'],'purpose provenance');
 need(c.version===1&&typeof c.continuityStamp==='string'&&/^ccms-continuity-v1:[a-f0-9]{64}$/.test(c.continuityStamp)&&hex(c.personaHash)&&c.stateHash===purposeStateHash(v)&&ids(c.revisionIds)&&ids(c.evidenceIds)&&c.sourceEvidenceId==null,'Invalid purpose provenance');
 need(c.revisionIds.every(x=>revisionIds.has(x))&&c.evidenceIds.every(x=>evidenceIds.has(x)),'Purpose sources absent from registered lineage');
 need(c.revisionIds.length+c.evidenceIds.length>0||['goals','observations','pending'].every(k=>v[k].length===0),'Purpose content has no bound source');return 'derived';
}
