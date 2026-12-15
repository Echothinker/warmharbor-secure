/** CCMS data contracts. No storage, network or model calls. */
export const CCMS_POLICY = 'ccms-v1-20261125';
export const MEMORY_TYPES = Object.freeze(['Working','Episode','Fact','Procedure','SelfModel','Relation']);
export const CHANGE_TYPES = Object.freeze(['CREATE','REINFORCE','REFINE','SUPERSEDE','DISPUTE','RETRACT']);
export const CCMS_HARD_LIMITS = Object.freeze({evidence:20000,candidates:20000,operations:40000,records:2000,extractionTasks:1000});
const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
export function ccmsError(code,message){return Object.assign(new Error(message),{code});}
export function requireCcms(condition,code,message){if(!condition)throw ccmsError(code,message);}
const bad=message=>ccmsError('CCMS_INVALID',message);
export function plain(value,label='object'){
  if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw bad('Invalid '+label);
  return value;
}
export function string(value,label,max=256,{empty=false}={}){
  if(typeof value!=='string'||value.length>max||(!empty&&!value.trim())||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value))throw bad('Invalid '+label);
  return value;
}
export function ids(value,label,max=256){
  if(!Array.isArray(value)||value.length>max||new Set(value).size!==value.length)throw bad('Invalid '+label);
  return value.map(x=>string(x,label));
}
export function instant(value,label,{nullable=false}={}){
  if(nullable&&value===null)return null;
  string(value,label,40);
  const fields=/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?(?:Z|([+-])(\d\d):(\d\d))$/.exec(value);
  if(!fields)throw bad('Invalid '+label);
  const [year,month,day,hour,minute,second]=fields.slice(1,7).map(Number);
  const leap=year%4===0&&(year%100!==0||year%400===0);
  const days=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
  // Validate the stated local calendar before Date.parse can normalize it or
  // the explicit offset moves it into a different (legitimate) UTC date.
  if(month<1||month>12||day<1||day>days[month-1]||hour>23||minute>59||second>59||
    (fields[8]&&(Number(fields[9])>23||Number(fields[10])>59))||!Number.isFinite(Date.parse(value)))throw bad('Invalid '+label);
  return new Date(value).toISOString();
}
const enumValue=(v,values,label)=>{if(!values.includes(v))throw bad('Invalid '+label);return v;};
const nonnegative=(v,label)=>{if(!Number.isSafeInteger(v)||v<0)throw bad('Invalid '+label);return v;};
const copy=v=>structuredClone(v);
function freeze(v){if(v&&typeof v==='object'){Object.freeze(v);for(const x of Object.values(v))freeze(x);}return v;}
export function validateTime(raw){
  const v=plain(raw,'event time');
  const precision=enumValue(v.precision,['instant','day','month','year','unknown'],'time precision');
  const value=v.value===null?null:string(v.value,'event time',64);
  if(precision==='instant')instant(value,'event time');
  if(precision==='unknown'&&value!==null)throw bad('Unknown time cannot have invented value');
  if(precision!=='unknown'&&value===null)throw bad('Known precision needs a value');
  const patterns={day:/^\d{4}-\d\d-\d\d$/,month:/^\d{4}-\d\d$/,year:/^\d{4}$/};
  if(patterns[precision]&&!patterns[precision].test(value))throw bad('Invalid imprecise event time');
  if(precision==='day'&&(!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value))throw bad('Invalid calendar date');
  if(precision==='month'&&(Number(value.slice(5))<1||Number(value.slice(5))>12))throw bad('Invalid calendar month');
  return {value,precision,timeZone:v.timeZone===null?null:string(v.timeZone,'time zone',100)};
}
function location(v){
  const origin=enumValue(v.origin,['real','simulation','roleplay','reported'],'origin');
  const runId=v.runId==null?null:string(v.runId,'simulation/story run');
  if(['simulation','roleplay'].includes(origin)&&!runId)throw bad('Simulation/story needs a bound run identity');
  return {
    roleId:string(v.roleId,'role'),scopeId:string(v.scopeId,'scope'),subjectId:string(v.subjectId,'subject'),
    domain:string(v.domain,'domain',100),origin,runId
  };
}
export function validateEvidence(raw){
  const v=plain(raw,'evidence');
  const kind=enumValue(v.kind,['message','tool','task','summary','confirmation'],'source kind');
  return {
    id:string(v.id,'evidence id'),...location(v),
    platform:enumValue(v.platform,['qq','bili','pet','shared'],'platform'),
    conversationId:string(v.conversationId,'conversation'),speakerId:string(v.speakerId,'speaker'),private:v.private===true,
    isOwner:v.isOwner===true,direct:v.direct===true,contextId:v.contextId==null?null:string(v.contextId,'source session/task context'),
    messageId:string(v.messageId,'message id'),sourceId:string(v.sourceId,'source id'),
    text:string(v.text,'source text',4000),receivedAt:instant(v.receivedAt,'received time'),
    eventTime:validateTime(v.eventTime),lineageIds:ids(v.lineageIds,'lineage',100),
    locator:string(v.locator,'source locator',1000,{empty:true}),
    kind,...(kind==='confirmation'?{confirmsRevisionId:string(v.confirmsRevisionId,'confirmed legacy revision')}:{}),
    taskId:v.taskId===null?null:string(v.taskId,'task id'),
    result:enumValue(v.result,['not_applicable','success','failure','partial','unknown'],'result'),
    participants:ids(v.participants,'participants',100)
  };
}
export function validateRecordCcms(raw){
  if(raw===undefined)return undefined;
  const v=plain(raw,'record ccms');
  if(v.schemaVersion!==1)throw bad('Unknown record CCMS schema');
  const out={schemaVersion:1,...location(v),type:enumValue(v.type,MEMORY_TYPES,'memory type'),
    semanticKey:string(v.semanticKey,'semantic key',160),evidenceIds:ids(v.evidenceIds,'evidence ids',100),lineageIds:ids(v.lineageIds,'lineages',100),
    epistemicStatus:enumValue(v.epistemicStatus,['supported','disputed','retracted','unverified'],'epistemic status'),
    validFrom:instant(v.validFrom,'valid from',{nullable:true}),validTo:instant(v.validTo,'valid to',{nullable:true}),
    timePrecision:enumValue(v.timePrecision,['instant','day','month','year','unknown'],'time precision'),
    historicalMeaning:enumValue(v.historicalMeaning,['current','past_valid','was_wrong','representation_only','retracted'],'historical meaning'),
    contextId:v.contextId==null?null:string(v.contextId,'working context'),
    confidenceBasis:enumValue(v.confidenceBasis??'unrated',['unrated','human_review','direct_self_report','bounded_host_policy'],'confidence basis'),
    recordedAt:instant(v.recordedAt,'recorded at'),revisedAt:instant(v.revisedAt,'revised at'),policyVersion:string(v.policyVersion,'policy version')};
  if(out.confidenceBasis==='bounded_host_policy'){
    const policy=plain(v.policyAuthorization,'bounded policy authorization');
    if(out.type!=='SelfModel'||!out.semanticKey.startsWith('growth:v1:')||policy.policyId!=='growth-v1')throw bad('Invalid bounded growth provenance');
    out.policyAuthorization={policyId:policy.policyId,generation:nonnegative(policy.generation,'policy generation')};
  }else if(v.policyAuthorization!==undefined)throw bad('Policy provenance cannot masquerade as human review');
  if(out.validFrom&&out.validTo&&Date.parse(out.validTo)<Date.parse(out.validFrom))throw bad('Reversed validity interval');
  return out;
}
export function validateStoredCandidate(raw){
  const v=plain(raw,'candidate');
  return {id:string(v.id,'candidate id'),...location(v),operation:enumValue(v.operation,CHANGE_TYPES,'operation'),
    type:enumValue(v.type,MEMORY_TYPES,'memory type'),text:string(v.text,'candidate text',600,{empty:v.operation==='RETRACT'}),
    semanticKey:string(v.semanticKey,'semantic key',160),evidenceIds:ids(v.evidenceIds,'candidate sources',100),
    targetRevisionId:v.targetRevisionId===null?null:string(v.targetRevisionId,'target revision'),
    reason:string(v.reason,'reason',600,{empty:true}),meaning:enumValue(v.meaning,['correct_error','changed_now','representation_only'],'change meaning'),
    effectiveAt:instant(v.effectiveAt,'effective time',{nullable:true}),
    createdAt:instant(v.createdAt,'candidate created'),baseDeletionEpoch:nonnegative(v.baseDeletionEpoch,'deletion epoch'),
    status:enumValue(v.status,['pending','eligible','deferred','rejected','committed'],'candidate status'),policyVersion:string(v.policyVersion,'policy version')};
}
export function validateCardCcms(raw){
  if(raw===undefined)return undefined;
  const v=plain(raw,'card ccms');
  if(v.schemaVersion!==1)throw bad('Unknown card CCMS schema');
  const out={schemaVersion:1,roleId:string(v.roleId,'card role'),sequence:nonnegative(v.sequence,'sequence'),evidence:{},candidates:{},operations:{},...(v.extractionTasks===undefined?{}:{extractionTasks:{}})};
  for(const [name,validate] of [['evidence',validateEvidence],['candidates',validateStoredCandidate],['operations',validateReceipt],...(v.extractionTasks===undefined?[]:[['extractionTasks',validateExtractionTask]])]){
    const map=plain(v[name],name);
    if(Object.keys(map).length>CCMS_HARD_LIMITS[name])throw bad('CCMS ledger exceeds hard limit');
    for(const [id,value]of Object.entries(map)){
      string(id,'map id');if(['__proto__','prototype','constructor'].includes(id))throw bad('Reserved map id');
      const item=validate(value);if(item.id!==id)throw bad('CCMS map identity mismatch');
      if(item.roleId!==undefined&&item.roleId!==out.roleId)throw bad('CCMS role mismatch');
      out[name][id]=item;
    }
  }
  return out;
}
export function validateExtractionTask(raw){
  const v=plain(raw,'extraction task'),status=enumValue(v.status,['queued','running','staged','completed','cancelled','failed'],'extraction status');
  const leaseId=v.leaseId===null?null:string(v.leaseId,'extraction lease',100),leaseOwner=v.leaseOwner===null?null:string(v.leaseOwner,'extraction worker',100);
  const leaseUntil=instant(v.leaseUntil,'lease until',{nullable:true});
  if(['running','staged'].includes(status)&&(!leaseId||!leaseOwner||!leaseUntil))throw bad('Active extraction task lacks a lease');
  if([leaseId,leaseOwner,leaseUntil].some(x=>x===null)&&[leaseId,leaseOwner,leaseUntil].some(x=>x!==null))throw bad('Incomplete extraction lease');
  const attempt=nonnegative(v.attempt,'extraction attempt');if(attempt>5)throw bad('Extraction attempts exhausted');
  return {id:string(v.id,'extraction task id'),...location(v),contextId:v.contextId===null?null:string(v.contextId,'extraction context'),
    roleEpoch:nonnegative(v.roleEpoch,'extraction role epoch'),evidenceIds:ids(v.evidenceIds,'task evidence',100),sourceIds:ids(v.sourceIds,'task sources',100),
    baseDeletionEpoch:nonnegative(v.baseDeletionEpoch,'task deletion epoch'),baseContinuityStamp:string(v.baseContinuityStamp,'task continuity',100),
    policyVersion:string(v.policyVersion,'task policy',100),policyHash:string(v.policyHash,'task policy hash',64),extractorVersion:string(v.extractorVersion,'extractor version',80),
    createdAt:instant(v.createdAt,'task creation'),updatedAt:instant(v.updatedAt,'task update'),status,attempt,leaseId,leaseOwner,leaseUntil,
    candidateIds:ids(v.candidateIds,'task candidates',20),operationIds:ids(v.operationIds,'task operations',100),errorCode:v.errorCode===null?null:string(v.errorCode,'task error code',100),
    ...(v.budgetReceipt===undefined?{}:{budgetReceipt:validateExtractionBudget(v.budgetReceipt)})};
}
export function validateExtractionBudget(value){
  if(value===null)return null;const v=plain(value,'extraction budget receipt'),usage=v.usage===null?null:plain(v.usage,'extraction usage');
  const allowed=new Set(['cacheMiss','cacheHit','cacheWrite','output','uncachedInputTokens','inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens']);
  if(usage){if(!Object.keys(usage).length||Object.keys(usage).some(k=>!allowed.has(k)))throw bad('Unknown provider usage fields');for(const n of Object.values(usage))nonnegative(n,'provider token count');}
  return {requestId:string(v.requestId,'budget request',240),model:string(v.model,'budget model',200),usage:usage?{...usage}:null};
}
function validateReceipt(raw){
  const v=plain(raw,'operation receipt');
  if(v.persisted!==true)throw bad('Uncommitted operation receipt');
  return {id:string(v.id,'operation id'),fingerprint:string(v.fingerprint,'intent fingerprint',64),
    sequence:nonnegative(v.sequence,'receipt sequence'),kind:string(v.kind,'receipt kind',40),
    evidenceId:v.evidenceId===null?null:string(v.evidenceId,'receipt evidence'),
    candidateId:v.candidateId===null?null:string(v.candidateId,'receipt candidate'),
    revisionId:v.revisionId===null?null:string(v.revisionId,'receipt revision'),
    memoryId:v.memoryId===null?null:string(v.memoryId,'receipt memory'),
    ...(v.taskId===undefined?{}:{taskId:string(v.taskId,'receipt task')}),committedAt:instant(v.committedAt,'committed time'),persisted:v.persisted===true};
}

/** A capability is minted only from a host resolver, never from model JSON. */
export function createCcmsAuthority({resolveTrustedContext,assertCurrentContext}){
  if(typeof resolveTrustedContext!=='function'||typeof assertCurrentContext!=='function')throw bad('Trusted host adapter required');
  const owned=new WeakMap();
  function resolve(token){
    const context=token&&typeof token==='object'?owned.get(token):null;
    if(!context)throw ccmsError('CCMS_CONTEXT_INVALID','Untrusted memory context');
    if(assertCurrentContext(context)===false)throw ccmsError('CCMS_CONTEXT_STALE','Role or permission changed');
    return context;
  }
  return Object.freeze({
    capture(handle){
      const v=plain(resolveTrustedContext(handle),'host context');
      const context={...location(v),roleDir:string(v.roleDir,'role directory',2000),epoch:nonnegative(v.epoch,'role epoch'),
        platform:enumValue(v.platform,['qq','bili','pet','shared'],'platform'),conversationId:string(v.conversationId,'conversation'),
        speakerId:string(v.speakerId,'speaker'),private:v.private===true,isOwner:v.isOwner===true,direct:v.direct===true,
        contextId:v.contextId==null?null:string(v.contextId,'session/task context'),readScopes:ids(v.readScopes,'read scopes',100),
        permissions:ids(v.permissions,'permissions',30),approvedCandidates:ids(v.approvedCandidates??[],'approved candidates',100),
        manualTargets:ids(v.manualTargets??[],'manual targets',100),sources:[]};
      if(!Array.isArray(v.sources)||v.sources.length>100)throw bad('Invalid bound sources');
      context.sources=v.sources.map(source=>{
        const s=plain(source,'bound source');
        for(const key of ['speakerId','subjectId'])if(s[key]!==undefined&&s[key]!==context[key])throw bad('Bound source identity differs from host context');
        return validateEvidence({...s,...location(context),platform:context.platform,conversationId:context.conversationId,
          speakerId:context.speakerId,private:context.private,isOwner:context.isOwner,direct:context.direct,contextId:context.contextId,id:s.id??s.sourceId,subjectId:context.subjectId});
      });
      if(new Set(context.sources.map(s=>s.sourceId)).size!==context.sources.length)throw bad('Duplicate bound source');
      const token=Object.freeze({});owned.set(token,freeze(copy(context)));resolve(token);return token;
    },
    resolve
  });
}

export function normalizeProposal(raw){
  const v=plain(raw,'proposal');
  const allowed=new Set(['operation','type','text','semanticKey','evidenceIds','targetRevisionId','reason','meaning','effectiveAt']);
  for(const key of Object.keys(v))if(!allowed.has(key))throw ccmsError('CCMS_SELF_SIGNED','Candidate cannot declare '+key);
  const operation=enumValue(v.operation,CHANGE_TYPES,'operation');
  return {operation,type:enumValue(v.type,MEMORY_TYPES,'memory type'),text:string(v.text??'','candidate text',600,{empty:operation==='RETRACT'}),
    semanticKey:string(v.semanticKey,'semantic key',160),evidenceIds:ids(v.evidenceIds,'evidence ids',100),
    targetRevisionId:v.targetRevisionId==null?null:string(v.targetRevisionId,'target revision'),
    reason:string(v.reason??'','reason',600,{empty:true}),meaning:enumValue(v.meaning??'representation_only',['correct_error','changed_now','representation_only'],'change meaning'),
    effectiveAt:v.effectiveAt==null?null:instant(v.effectiveAt,'effective time')};
}
