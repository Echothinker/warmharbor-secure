/** One authority: existing card.records/history; candidates never recall directly. */
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import {createEmptyCard,loadMemoryCard,makeMemoryRecord,replaceMemoryReferences,withMemoryTransaction} from './memory-card.js';
import {withMemoryLock} from './memory-storage.js';
import {readBarrier as defaultBarrier} from './memory-revocation.js';
import {CCMS_POLICY,CCMS_HARD_LIMITS,ccmsError,requireCcms,plain,string,ids,instant,
  normalizeProposal,validateCardCcms,validateRecordCcms,validateEvidence,validateStoredCandidate,validateExtractionTask,validateExtractionBudget} from './ccms-contract.js';
import {dryRunLegacyMigration,legacyRevisionFingerprint,legacyCreatedAtIsValid} from './ccms-migration.js';
import {GROWTH_POLICY,GROWTH_LIMITS,GROWTH_FIELDS,growthSemanticKey,validateBoundedGrowthCandidate} from './ccms-growth.js';

const clone=v=>structuredClone(v);
const unique=v=>[...new Set(v)];
const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
function stable(v){return JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);}
const hash=v=>crypto.createHash('sha256').update(typeof v==='string'?v:stable(v)).digest('hex');
const fail=(code,message)=>{throw ccmsError(code,message);};
const identity=v=>[v.roleId,v.scopeId,v.subjectId,v.domain,v.origin,v.runId??null];
const sameIdentity=(a,b)=>identity(a).every((x,i)=>x===identity(b)[i]);
const rootOf=r=>r.rootId||r.id;
const sourceId=s=>'ev_'+hash([s.roleId,s.scopeId,s.domain,s.origin,s.runId??null,s.sourceId]).slice(0,40);
export const evidenceIdForSource=sourceId;

export function createCcmsKernel({paths,roleId,authority,readBarrier=defaultBarrier,config={},now=Date.now,growthPolicyVerifier=null}){
  string(roleId,'kernel role');
  requireCcms(authority&&typeof authority.resolve==='function','CCMS_CONTEXT_INVALID','Trusted authority required');
  requireCcms(typeof readBarrier==='function','CCMS_INVALID','Deletion barrier required');
  const limits={evidence:4000,candidates:4000,operations:12000,records:2000,extractionTasks:1000,...config.limits};
  for(const [k,v]of Object.entries(limits))requireCcms(Number.isSafeInteger(v)&&v>0&&v<=CCMS_HARD_LIMITS[k],'CCMS_INVALID','Invalid capacity '+k);
  const used=new WeakMap(),prepared=new WeakMap();
  function context(token,permission){
    const c=authority.resolve(token);
    requireCcms(c.roleId===roleId,'CCMS_CONTEXT_STALE','Kernel belongs to another role');
    const canonical=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
    requireCcms(canonical(path.join(c.roleDir,'memory'))===canonical(paths.dir),'CCMS_CONTEXT_STALE','Kernel memory path differs from trusted role directory');
    if(permission)requireCcms(c.permissions.includes(permission),'CCMS_FORBIDDEN','Missing memory permission: '+permission);
    return c;
  }
  const clock=()=>instant(new Date(now()).toISOString(),'current time');
  function gate({evidenceIds=[],memoryIds=[],operationId,expectedEpoch}={}){
    const b=readBarrier(paths,{roleId});
    requireCcms(b&&Number.isSafeInteger(b.epoch)&&b.epoch>=0&&['idle','completed','running'].includes(b.status),'CCMS_BARRIER_INVALID','Invalid deletion state');
    for(const key of ['revokedEvidenceIds','revokedMemoryIds','revokedOperationIds'])ids(b[key],key,1000000);
    requireCcms(b.status!=='running','CCMS_ERASING','Memory erasure is in progress');
    if(expectedEpoch!==undefined)requireCcms(expectedEpoch===b.epoch,'CCMS_DELETION_CONFLICT','Candidate deletion epoch is stale');
    for(const [list,check]of [[b.revokedEvidenceIds,evidenceIds],[b.revokedMemoryIds,memoryIds],[b.revokedOperationIds,operationId?[operationId]:[]]]){
      const banned=new Set(list);requireCcms(!check.some(id=>banned.has(id)),'CCMS_REVOKED','Memory or source has been erased');
    }
    return b;
  }
  function ledger(card){
    if(!card.ccms)card.ccms={schemaVersion:1,roleId,sequence:0,evidence:{},candidates:{},operations:{}};
    card.ccms=validateCardCcms(card.ccms);
    requireCcms(card.ccms.roleId===roleId,'CCMS_CORRUPT','Card belongs to another role');
    for(const r of [...card.records,...card.history])if(r.ccms){
      requireCcms(r.ccms.roleId===roleId,'CCMS_CORRUPT','Record role mismatch');
      for(const id of r.ccms.evidenceIds)requireCcms(own(card.ccms.evidence,id),'CCMS_CORRUPT','Record evidence is missing');
    }
    return card.ccms;
  }
  function visible(c,item){return item.roleId===roleId&&c.readScopes.includes(item.scopeId)&&item.domain===c.domain&&item.origin===c.origin&&(item.runId??null)===(c.runId??null);}
  function capacity(l,name){requireCcms(Object.keys(l[name]).length<limits[name],'CCMS_CAPACITY',name+' capacity reached; no evidence was discarded');}
  function rawCard(card){return fs.existsSync(paths.json)?JSON.parse(fs.readFileSync(paths.json,'utf8')):card;}
  function writing(token,operationId,kind,intent,action){
    string(operationId,'operation ID');requireCcms(!['__proto__','prototype','constructor'].includes(operationId),'CCMS_INVALID','Reserved operation ID');
    const initial=context(token);
    const fingerprint=hash({kind,intent,identity:identity(initial)});
    return withMemoryLock(paths,()=>{
      const c=context(token),barrier=gate({operationId});
      const card=loadMemoryCard(paths)||createEmptyCard(now());
      if(!card.ccms){
        const raw=rawCard(card),review=dryRunLegacyMigration(raw,{roleId});
        requireCcms(review.canCommitFirstLedger&&raw.records.length===card.records.length,'CCMS_MIGRATION_BLOCKED','Review legacy data before the first ledger write; no default time or lost rows were persisted');
      }
      const l=ledger(card),old=l.operations[operationId];
      if(old){
        requireCcms(old.fingerprint===fingerprint,'CCMS_OPERATION_CONFLICT','Operation ID was already used with another intent');
        gate({operationId,evidenceIds:old.evidenceId?[old.evidenceId]:[],memoryIds:[old.memoryId,old.revisionId].filter(Boolean)});
        if(old.taskId)gate({operationId:old.taskId});
        return {...clone(old),replayed:true};
      }
      capacity(l,'operations');const time=clock();
      return withMemoryTransaction(paths,card,config.memoryConfig??{},Date.parse(time),()=>{
        const result=action({card,l,c,barrier,time});
        gate({operationId,expectedEpoch:barrier.epoch});context(token);
        l.sequence++;
        const receipt={id:operationId,fingerprint,sequence:l.sequence,kind,
          evidenceId:result.evidenceId??null,candidateId:result.candidateId??null,
          revisionId:result.revisionId??null,memoryId:result.memoryId??null,...(result.taskId?{taskId:result.taskId}:{}),committedAt:time,persisted:true};
        l.operations[operationId]=receipt;card.updatedAt=time;
        return clone(receipt);
      });
    });
  }
  function reading(token,fn){
    context(token,'read');return withMemoryLock(paths,()=>{
      const c=context(token,'read'),b=gate(),card=loadMemoryCard(paths)||createEmptyCard(now());
      return fn({c,b,card,l:ledger(card)});
    });
  }
  function continuity({c,b,card}){
    const relation=r=>({id:r.id,rootId:rootOf(r),revision:r.revision||1,supersedes:r.supersedes||null,supersededBy:r.supersededBy||null,
      lifecycle:r.revisionStatus||'active',epistemicStatus:r.ccms?.epistemicStatus??'legacy_unverified',
      scopeId:r.ccms?.scopeId??null,subjectId:r.ccms?.subjectId??null,domain:r.ccms?.domain??null,origin:r.ccms?.origin??null,runId:r.ccms?.runId??null});
    const ordered=rows=>rows.map(relation).sort((a,z)=>a.id.localeCompare(z.id));
    const history=ordered(card.history.filter(r=>!r.ccms||visible(c,r.ccms)));
    const states=ordered(card.records.filter(r=>!r.ccms||(visible(c,r.ccms)&&r.ccms.epistemicStatus!=='supported')));
    const stamp='ccms-continuity-v1:'+hash({roleId,epoch:c.epoch,contextId:c.contextId,scopeId:c.scopeId,
      readScopes:[...c.readScopes].sort(),domain:c.domain,origin:c.origin,runId:c.runId,
      policyVersion:CCMS_POLICY,permissions:[...c.permissions].sort(),deletionEpoch:b.epoch,history,states});
    return {stamp,deletionEpoch:b.epoch,policyVersion:CCMS_POLICY,availability:'available'};
  }
  const taskPolicy=()=>hash({autoCommit:config.autoCommit===true,autoKeys:config.autoKeys??[],autoStateKeys:config.autoStateKeys??[],policy:CCMS_POLICY});
  const taskStamp=s=>continuity({...s,c:{...s.c,permissions:['read'],readScopes:[s.c.scopeId]}}).stamp;
  function extractionTask(s,id,{leaseId,checkVersion=true}={}){
    s={...s,b:s.b??s.barrier};
    const t=s.l.extractionTasks?.[id];requireCcms(t&&visible(s.c,t)&&sameIdentity(t,s.c),'CCMS_SCOPE','Unknown extraction task');
    requireCcms(t.roleEpoch===s.c.epoch&&t.contextId===s.c.contextId,'CCMS_CONTEXT_STALE','Extraction role or context changed');
    gate({operationId:id,evidenceIds:t.evidenceIds,expectedEpoch:t.baseDeletionEpoch});
    const es=sources(s.l,s.c,t.evidenceIds);
    requireCcms(stable(unique(es.map(e=>e.sourceId)).sort())===stable([...t.sourceIds].sort()),'CCMS_CORRUPT','Extraction source references changed');
    if(leaseId!==undefined)requireCcms(t.leaseId===leaseId&&Date.parse(t.leaseUntil)>Date.parse(s.time??clock()),'CCMS_TASK_LEASE','Extraction lease is stale');
    if(checkVersion){requireCcms(t.policyHash===taskPolicy(),'CCMS_TASK_POLICY','Extraction policy changed');requireCcms(t.baseContinuityStamp===taskStamp(s),'CCMS_TASK_STALE','Knowledge changed while extraction was pending');}
    return t;
  }
  function sources(l,c,evidenceIds){
    requireCcms(evidenceIds.length>0,'CCMS_SOURCE_REQUIRED','Evidence is required');
    return evidenceIds.map(id=>{
      const e=l.evidence[id];requireCcms(e&&visible(c,e),'CCMS_SCOPE','Evidence is missing or outside permitted scope');
      gate({evidenceIds:[id,...e.lineageIds]});return e;
    });
  }
  function target(card,c,id){
    const r=card.records.find(x=>x.id===id);
    requireCcms(r&&r.ccms&&visible(c,r.ccms),'CCMS_STALE_VERSION','Target is not a visible current verified version');
    gate({memoryIds:[r.id,rootOf(r)],evidenceIds:r.ccms.evidenceIds});return r;
  }
  const episodeKey=taskId=>'episode:'+hash(taskId).slice(0,40);
  function episodeReceipt(e){
    if(!['task','tool'].includes(e.kind)||!e.taskId)return false;
    try{return JSON.parse(e.text)?.schema==='ccms-episode-event';}catch{return false;}
  }
  function episodeEvidence({card,l,c,b,barrier},taskId=null,encodedOnly=true){
    const revoked=new Set((b??barrier).revokedEvidenceIds);
    // Withdrawal retains history, not permission to reconstruct that history
    // as a new current Episode on the next scheduler wake.
    for(const r of card.history)if(r.ccms?.type==='Episode'&&r.ccms.epistemicStatus==='retracted'&&sameIdentity(r.ccms,c))
      for(const id of [...r.ccms.evidenceIds,...r.ccms.lineageIds])revoked.add(id);
    const rows=Object.values(l.evidence).filter(e=>visible(c,e)&&sameIdentity(e,c)&&
      ['task','tool'].includes(e.kind)&&e.taskId&&(!encodedOnly||episodeReceipt(e))&&
      (taskId===null||e.taskId===taskId)&&![e.id,...e.lineageIds].some(id=>revoked.has(id)))
      .sort((a,z)=>a.receivedAt.localeCompare(z.receivedAt)||a.id.localeCompare(z.id));
    return rows.length?sources(l,c,rows.map(e=>e.id)):[];
  }
  // Keys describe a proposition; they cannot waive its actual task receipts.
  // Quote/message sources remain attached but are not task outcome receipts.
  function episodeComplete(s,evidenceIds){
    const events=sources(s.l,s.c,evidenceIds).filter(e=>['task','tool'].includes(e.kind)&&e.taskId);
    return unique(events.map(e=>e.taskId)).every(taskId=>{
      const current=episodeEvidence(s,taskId,false).map(e=>e.id).sort();
      requireCcms(current.length<=40,'CCMS_CAPACITY','Episode has too many task receipts; no receipt was discarded');
      const supplied=events.filter(e=>e.taskId===taskId).map(e=>e.id).sort();
      return stable(current)===stable(supplied);
    });
  }
  function episodeCurrent(s,record){
    if(record.ccms?.type!=='Episode')return true;
    // Selection may read another permitted scope/subject; inspect that exact
    // record identity, never merge another reader identity's task receipts.
    const c={...s.c,...Object.fromEntries(['roleId','scopeId','subjectId','domain','origin','runId'].map(k=>[k,record.ccms[k]]))};
    return episodeComplete({...s,c},record.ccms.evidenceIds);
  }
  function growthEvidence({l,c,b,barrier,card},limit=GROWTH_LIMITS.evidence,time=clock()){
    requireCcms(Number.isInteger(limit)&&limit>0&&limit<=GROWTH_LIMITS.evidence,'CCMS_INVALID','Growth evidence read exceeds bounded capacity');
    const revoked=new Set((b??barrier).revokedEvidenceIds),since=Date.parse(time)-GROWTH_LIMITS.windowMs;
    // A manual RETRACT keeps its evidence for history. That same evidence is
    // not a fresh policy authorization on the next chat; a new independent
    // explicit preference may still establish another bounded habit.
    for(const r of card.history)if(r.ccms?.type==='SelfModel'&&r.ccms.semanticKey.startsWith('growth:v1:')&&r.ccms.epistemicStatus==='retracted'&&visible(c,r.ccms)&&sameIdentity(c,r.ccms))
      for(const id of [...r.ccms.evidenceIds,...r.ccms.lineageIds])revoked.add(id);
    const rows=Object.values(l.evidence).filter(e=>visible(c,e)&&sameIdentity(e,c)&&e.kind==='message'&&e.direct&&e.speakerId===e.subjectId&&
      e.eventTime.precision==='instant'&&Date.parse(e.eventTime.value)>=since&&![e.id,...e.lineageIds].some(id=>revoked.has(id)))
      .sort((a,z)=>Date.parse(z.eventTime.value)-Date.parse(a.eventTime.value)||a.id.localeCompare(z.id)).slice(0,limit);
    return rows.length?sources(l,c,rows.map(e=>e.id)):[];
  }
  function growthSnapshot(s,candidateId,time=clock()){
    const {card,l,c}=s,b=s.b??s.barrier,p=l.candidates[candidateId];
    requireCcms(p&&visible(c,p)&&sameIdentity(c,p)&&p.status==='pending','CCMS_CANDIDATE_CLOSED','Growth policy requires its current pending candidate');
    requireCcms(c.approvedCandidates.length===0&&c.manualTargets.length===0,'CCMS_FORBIDDEN','Automatic policy cannot inherit manual authorization');
    gate({expectedEpoch:p.baseDeletionEpoch,evidenceIds:p.evidenceIds});
    const fresh=candidate(card,l,c,b,pProposal(p),time);
    requireCcms(fresh.id===p.id,'CCMS_STALE_VERSION','Growth candidate changed');
    const old=p.operation==='CREATE'?null:target(card,c,p.targetRevisionId);
    const recent=growthEvidence(s,GROWTH_LIMITS.evidence,time);
    const evidence=sources(l,c,unique([...p.evidenceIds,...(old?.ccms.evidenceIds??[])]));
    const checked=validateBoundedGrowthCandidate({candidate:p,record:old,evidence,recentEvidence:recent,at:Date.parse(time)});
    return {policyId:GROWTH_POLICY,candidateId:p.id,expiresAt:checked.expiresAt,
      fingerprint:hash({candidate:pProposal(p),identity:identity(c),roleEpoch:c.epoch,contextId:c.contextId,
        permissions:[...c.permissions].sort(),readScopes:[...c.readScopes].sort(),deletionEpoch:b.epoch,
        current:old?{id:old.id,text:old.text,ccms:old.ccms}:null,evidence,recent})};
  }
  function exactSelfStatement(proposal,es,c){
    if(es.some(e=>e.speakerId!==e.subjectId||e.subjectId!==c.subjectId||e.kind!=='message'||e.origin!=='real'))return false;
    if(!['Fact','Working','Relation'].includes(proposal.type))return false;
    if(!(config.autoKeys??[]).includes(proposal.semanticKey))return false;
    // Deliberately narrow: unsupported or ambiguous language stays pending.
    if(!es.some(e=>e.text.trim()===proposal.text.trim()))return false;
    if(/[“”「」『』"?？]|如果|假如|玩笑|不|没|他说|她说|据说|扮演|模拟|希望|也许|可能|除非/.test(proposal.text))return false;
    const preference=/^我(?:喜欢|偏好)([^，,。.!！？?;；:：\n]{1,32})[。.]?$/.exec(proposal.text);
    const schedule=/^我(?:现在)?每周[一二三四五六日天]发布(?:作品)?[。.]?$/.test(proposal.text);
    const key=preference?'self:preference:'+preference[1]:(schedule?'self:publishing_weekday':null);
    if(!key||key!==proposal.semanticKey)return false;
    if(['CREATE','REINFORCE'].includes(proposal.operation))return true;
    return proposal.operation==='SUPERSEDE'&&proposal.meaning==='changed_now'&&proposal.effectiveAt!==null&&
      es.some(e=>e.eventTime.precision==='instant'&&Date.parse(e.eventTime.value)===Date.parse(proposal.effectiveAt))&&
      (config.autoStateKeys??[]).includes(proposal.semanticKey);
  }
  function automaticTargetAllowed(old,proposal,evidence){
    if(!old||old.ccms.epistemicStatus==='supported')return true;
    // Replaying support already present is a no-op; new support is not an
    // authorized ruling on an existing dispute or other non-supported state.
    return proposal.operation==='REINFORCE'&&proposal.text===old.text&&
      evidence.every(e=>e.lineageIds.every(id=>old.ccms.lineageIds.includes(id)));
  }
  function candidate(card,l,c,b,raw,time){
    const p=normalizeProposal(raw),es=sources(l,c,p.evidenceIds),e=es[0];
    requireCcms(p.type!=='Episode'||config.episodesEnabled!==false||p.operation==='RETRACT','CCMS_MODULE_DISABLED','Episode generation is disabled; history and explicit correction remain available');
    requireCcms(es.every(x=>sameIdentity(x,e))&&sameIdentity(e,c),'CCMS_SCOPE','Evidence and proposed subject/scope disagree');
    let old=null;
    if(p.operation==='CREATE'){
      requireCcms(p.targetRevisionId===null,'CCMS_INVALID','CREATE cannot target a revision');
      requireCcms(!card.records.some(r=>r.ccms&&sameIdentity(r.ccms,e)&&r.ccms.semanticKey===p.semanticKey),'CCMS_DUPLICATE','Existing cognition must be updated explicitly');
    }else{
      old=target(card,c,p.targetRevisionId);
      requireCcms(sameIdentity(old.ccms,e)&&old.ccms.semanticKey===p.semanticKey,'CCMS_SCOPE','Target and evidence disagree');
      requireCcms(old.ccms.type===p.type,'CCMS_TYPE_CHANGE','Memory type changes require explicit review outside this operation');
      if(p.operation==='REINFORCE')requireCcms(p.text===old.text,'CCMS_INVALID','REINFORCE cannot change the proposition');
    }
    if(p.meaning==='changed_now')requireCcms(p.operation==='SUPERSEDE','CCMS_INVALID','Changed-now applies to SUPERSEDE');
    if(p.operation==='SUPERSEDE')requireCcms(['changed_now','correct_error'].includes(p.meaning),'CCMS_INVALID','SUPERSEDE needs explicit temporal meaning');
    if(p.meaning==='changed_now'&&p.effectiveAt&&old?.ccms.validFrom)requireCcms(Date.parse(p.effectiveAt)>=Date.parse(old.ccms.validFrom),'CCMS_TIME_CONFLICT','Late old evidence cannot replace a newer state');
    if(p.type==='Episode')requireCcms(es.some(x=>(x.kind==='task'||x.kind==='tool')&&x.taskId&&x.participants.includes(roleId)),'CCMS_EPISODE_UNPROVEN','Personal episode needs actual participation evidence');
    if(p.type==='Episode'&&p.operation!=='RETRACT')requireCcms(
      episodeComplete({card,l,c,b},unique([...p.evidenceIds,...(old?.ccms.evidenceIds??[])])),
      'CCMS_EPISODE_STALE','Episode must include every current receipt for each involved task and exact identity');
    if(p.type==='Episode'&&/成功|完成|succeed|completed/i.test(p.text))requireCcms(es.some(x=>(x.kind==='task'||x.kind==='tool')&&x.result==='success'),'CCMS_OUTCOME_CONFLICT','Claimed success lacks a successful actual receipt');
    if(p.type==='Procedure')requireCcms(es.some(x=>x.kind==='tool'&&x.result==='success'&&x.taskId),'CCMS_PROCEDURE_UNPROVEN','Verified procedure needs a successful tool receipt');
    if(p.type==='Working')requireCcms(c.contextId&&es.every(x=>x.contextId===c.contextId),'CCMS_WORKING_CONTEXT','Working memory needs the actual session/task boundary');
    const value={...p,...Object.fromEntries(['roleId','scopeId','subjectId','domain','origin','runId'].map(k=>[k,e[k]])),
      id:'cand_'+hash([p,identity(e),b.epoch]).slice(0,32),createdAt:time,baseDeletionEpoch:b.epoch,
      status:exactSelfStatement(p,es,c)&&automaticTargetAllowed(old,p,es)?'eligible':'pending',policyVersion:CCMS_POLICY};
    return validateStoredCandidate(value);
  }
  function apply(card,l,c,p,operationId,time){
    const es=sources(l,c,p.evidenceIds);let old=p.operation==='CREATE'?null:target(card,c,p.targetRevisionId);
    const manual=c.approvedCandidates.includes(p.id);
    requireCcms(manual||(config.autoCommit===true&&p.status==='eligible'),'CCMS_PENDING_REVIEW','Shadow or ambiguous candidate needs trusted review');
    const fresh=candidate(card,l,c,gate({expectedEpoch:p.baseDeletionEpoch}),pProposal(p),time);
    requireCcms(fresh.id===p.id,'CCMS_STALE_VERSION','Candidate identity changed');
    const automatic=config.autoCommit===true&&p.status==='eligible'&&fresh.status==='eligible'&&automaticTargetAllowed(old,p,es);
    requireCcms(manual||automatic,'CCMS_PENDING_REVIEW','Shadow or ambiguous candidate needs trusted review');
    return change(card,l,c,p,old,es,operationId,time);
  }
  function change(card,l,c,p,old,es,operationId,time,policyAuthorization=null){
    const evidenceIds=unique([...(old?.ccms.evidenceIds??[]),...p.evidenceIds]);
    const lineageIds=unique(evidenceIds.flatMap(id=>l.evidence[id].lineageIds));
    if(old&&p.operation==='REINFORCE'&&lineageIds.every(id=>old.ccms.lineageIds.includes(id))){
      return {revisionId:old.id,memoryId:rootOf(old)};
    }
    requireCcms(evidenceIds.length<=100&&lineageIds.length<=100,'CCMS_CAPACITY','Cognition evidence capacity reached');
    const id='mem_'+hash([roleId,operationId,old?.id??p.semanticKey]).slice(0,28);
    requireCcms(![...card.records,...card.history].some(r=>r.id===id),'CCMS_ID_CONFLICT','Revision ID already exists');
    let next;
    if(!old){
      requireCcms(card.records.length<limits.records,'CCMS_CAPACITY','Record capacity reached');
      const e=es[0];
      next=makeMemoryRecord({source:'ccms',sourceId:e.id,platform:e.platform,scope:e.platform,
        text:p.text,speaker:e.speakerId,groupId:e.conversationId,private:e.private,isPrivate:e.private,isOwner:e.isOwner,direct:e.direct,
        createdAt:e.eventTime.precision==='instant'?e.eventTime.value:e.receivedAt},config.memoryConfig??{},Date.parse(time));
      requireCcms(next,'CCMS_INVALID','Empty record after existing privacy redaction');
      Object.assign(next,{id,rootId:id,revision:1,supersedes:'',revisionStatus:'active'});
    }else{
      next={...clone(old),id,rootId:rootOf(old),revision:(old.revision||1)+1,supersedes:old.id,revisionStatus:'active',
        correctedAt:time,correctionSource:policyAuthorization?'bounded-growth-policy':manualKind(c,p),correctionSourceId:operationId,fullArchivedAt:''};
      // Keep original event, privacy, importance, pin and decay/protection fields.
      const sanitized=makeMemoryRecord({text:p.text||old.text,scope:old.scope,platform:old.platform},config.memoryConfig??{},Date.parse(time));
      requireCcms(sanitized,'CCMS_INVALID','Empty revised content');
      if(p.operation!=='DISPUTE'&&p.operation!=='RETRACT'){next.text=sanitized.text;next.title=sanitized.title;}
      const historical=p.operation==='SUPERSEDE'?(p.meaning==='changed_now'?'past_valid':'was_wrong'):
        (p.operation==='RETRACT'?'retracted':'representation_only');
      const prev={...clone(old),revisionStatus:'superseded',supersededBy:id,supersededAt:time,
        ccms:{...old.ccms,historicalMeaning:historical,validTo:p.meaning==='changed_now'?p.effectiveAt:old.ccms.validTo}};
      card.history.push(prev);card.records=card.records.filter(r=>r.id!==old.id);
    }
    const e=es[0],base=old?.ccms;
    next.ccms=validateRecordCcms({schemaVersion:1,roleId,scopeId:p.scopeId,subjectId:p.subjectId,domain:p.domain,origin:p.origin,runId:p.runId,
      type:p.type,semanticKey:p.semanticKey,evidenceIds,lineageIds,
      epistemicStatus:p.operation==='DISPUTE'?'disputed':p.operation==='RETRACT'?'retracted':'supported',
      validFrom:p.meaning==='changed_now'?p.effectiveAt:(base&&p.meaning==='representation_only'?base.validFrom:(base?.validFrom??(e.eventTime.precision==='instant'?e.eventTime.value:null))),
      validTo:p.meaning==='representation_only'?(base?.validTo??null):null,
      timePrecision:p.meaning==='changed_now'?(p.effectiveAt?'instant':'unknown'):(base?.timePrecision??e.eventTime.precision),
      historicalMeaning:p.operation==='RETRACT'?'retracted':'current',contextId:p.type==='Working'?c.contextId:null,
      confidenceBasis:policyAuthorization?'bounded_host_policy':manualKind(c,p)==='trusted-manual'?'human_review':'direct_self_report',
      ...(policyAuthorization?{policyAuthorization}:{}),
      recordedAt:base?.recordedAt??time,revisedAt:time,policyVersion:CCMS_POLICY});
    if(p.operation==='RETRACT'){next.revisionStatus='deleted';card.history.push(next);if(old)replaceMemoryReferences(card,old.id,'');}
    else{card.records.push(next);if(old)replaceMemoryReferences(card,old.id,next.id);}
    return {revisionId:next.id,memoryId:rootOf(next)};
  }
  function pProposal(p){return Object.fromEntries(['operation','type','text','semanticKey','evidenceIds','targetRevisionId','reason','meaning','effectiveAt'].map(k=>[k,p[k]]));}
  function manualKind(c,p){return c.approvedCandidates.includes(p.id)||c.manualTargets.includes(p.targetRevisionId)?'trusted-manual':'limited-self-report';}
  function select({c,card,l,b},{subjectId,semanticKey,asOf,query,revisionIds,maxChars=6000,limit=30}={},forReconciliation=false){
    if(subjectId!==undefined)string(subjectId,'subject filter');
    if(semanticKey!==undefined)string(semanticKey,'semantic key filter',160);
    if(asOf!==undefined)instant(asOf,'historical time');
    if(query!==undefined)string(query,'query',400,{empty:true});
    if(revisionIds!==undefined)ids(revisionIds,'revision IDs',100);
    requireCcms(Number.isInteger(limit)&&limit>0&&limit<=100&&Number.isInteger(maxChars)&&maxChars>0&&maxChars<=20000,'CCMS_INVALID','Invalid read bounds');
    const exclusions=[],selected=[],evs=new Map(),currentAt=asOf?null:Date.parse(clock());let chars=0;
    for(const r of [...card.records,...(asOf?card.history:[])]){
      const meta=r.ccms;
      if(!meta){exclusions.push({id:r.id,reason:'legacy_unverified'});continue;}
      if(!visible(c,meta)||(subjectId&&meta.subjectId!==subjectId))continue;
      if(semanticKey!==undefined&&meta.semanticKey!==semanticKey)continue;
      if(meta.type==='Working'&&meta.contextId!==c.contextId){exclusions.push({id:r.id,reason:'working_context_ended'});continue;}
      if(r.clarity==='forgotten'&&!query&&!revisionIds&&!semanticKey&&!asOf){exclusions.push({id:r.id,reason:'decayed'});continue;}
      if(revisionIds&&!revisionIds.includes(r.id))continue;
      if(meta.epistemicStatus!=='supported'){exclusions.push({id:r.id,reason:meta.epistemicStatus});continue;}
      const isCurrent=card.records.includes(r);
      if(!isCurrent&&meta.historicalMeaning!=='past_valid')continue;
      if(asOf){
        if(!meta.validFrom||(!isCurrent&&!meta.validTo)){exclusions.push({id:r.id,reason:'time_unknown'});continue;}
        const t=Date.parse(asOf);if(t<Date.parse(meta.validFrom)||(meta.validTo&&t>=Date.parse(meta.validTo)))continue;
      }else{
        if(meta.validFrom&&currentAt<Date.parse(meta.validFrom)){exclusions.push({id:r.id,reason:'not_yet_valid'});continue;}
        if(meta.validTo&&currentAt>=Date.parse(meta.validTo)){exclusions.push({id:r.id,reason:'expired'});continue;}
      }
      try{gate({memoryIds:[r.id,rootOf(r)],evidenceIds:[...meta.evidenceIds,...meta.lineageIds]});}
      catch(error){if(error.code==='CCMS_REVOKED'){exclusions.push({id:r.id,reason:'revoked'});continue;}throw error;}
      if(isCurrent&&!forReconciliation&&!episodeCurrent({c,card,l,b},r)){
        exclusions.push({id:r.id,reason:'episode_receipts_changed'});continue;
      }
      if(query&&!r.text.toLowerCase().includes(query.toLowerCase()))continue;
      if(selected.length>=limit||chars+r.text.length>maxChars){exclusions.push({id:r.id,reason:'budget'});continue;}
      const evidence=sources(l,c,meta.evidenceIds);for(const e of evidence)evs.set(e.id,{id:e.id,messageId:e.messageId,sourceId:e.sourceId,speakerId:e.speakerId,subjectId:e.subjectId,receivedAt:e.receivedAt,eventTime:clone(e.eventTime),origin:e.origin,domain:e.domain,lineageIds:clone(e.lineageIds),locator:e.locator});
      selected.push(clone(r));chars+=r.text.length;
    }
    if(revisionIds)for(const id of revisionIds)if(!selected.some(r=>r.id===id)&&!exclusions.some(e=>e.id===id))exclusions.push({id,reason:'not_current_or_unknown'});
    const token=Object.freeze({});
    used.set(token,{roleId,roleEpoch:c.epoch,identity:identity(c),scopes:[...c.readScopes],policy:CCMS_POLICY,deletionEpoch:b.epoch,
      refs:selected.map(r=>({id:r.id,rootId:rootOf(r),fingerprint:hash([r.text,r.ccms]),historical:!card.records.some(x=>x.id===r.id)})),
      evidenceIds:[...evs.keys()],evidenceHashes:Object.fromEntries([...evs.keys()].map(id=>[id,hash(l.evidence[id])])),asOf});
    return {records:selected,evidence_refs:[...evs.values()],revision_token:token,availability:'available',exclusions,
      reconciliationRequired:forReconciliation&&selected.some(r=>!episodeCurrent({c,card,l,b},r))};
  }
  function validateUsed({c,card,l,b},usageToken){
    const previous=usageToken&&typeof usageToken==='object'?used.get(usageToken):null;
    requireCcms(previous,'CCMS_USAGE_INVALID','Unknown or restored usage token; rebuild memory bundle');
    const checkedAt=clock(),currentAt=Date.parse(checkedAt);
    requireCcms(c.epoch===previous.roleEpoch&&stable(identity(c))===stable(previous.identity),'CCMS_USAGE_STALE','Role or permission changed');
    for(const ref of previous.refs){
      const records=ref.historical?card.history:card.records;
      const r=records.find(x=>x.id===ref.id);
      requireCcms(r&&visible(c,r.ccms)&&hash([r.text,r.ccms])===ref.fingerprint,'CCMS_USAGE_STALE','Used memory revision changed');
      requireCcms(r.ccms.type!=='Working'||r.ccms.contextId===c.contextId,'CCMS_USAGE_STALE','Working session/task ended');
      if(ref.currentOnly||previous.asOf===undefined)requireCcms((!r.ccms.validFrom||currentAt>=Date.parse(r.ccms.validFrom))&&(!r.ccms.validTo||currentAt<Date.parse(r.ccms.validTo)),
        'CCMS_USAGE_STALE','Used memory is outside its validity window');
      gate({memoryIds:[ref.id,ref.rootId],evidenceIds:r.ccms.evidenceIds});
      requireCcms(ref.historical||episodeCurrent({c,card,l,b},r),'CCMS_USAGE_STALE','Episode received newer task evidence; review the complete timeline');
    }
    sourcesForUsage(l,c,previous.evidenceIds);
    for(const id of previous.evidenceIds)requireCcms(hash(l.evidence[id])===previous.evidenceHashes[id],'CCMS_USAGE_STALE','Used evidence changed');
    return {valid:true,checkedAt,usedRevisions:previous.refs.map(x=>x.id)};
  }
  return Object.freeze({
    ingestEvidence(token,{operationId,source}){
      const c=context(token,'ingest'),key=typeof source==='string'?source:plain(source,'source').sourceId;
      const bound=c.sources.find(x=>x.sourceId===key);requireCcms(bound,'CCMS_SOURCE_CONFLICT','Source was not bound by trusted host');
      if(typeof source==='object')for(const [k,v]of Object.entries(source))requireCcms(stable(v)===stable(bound[k]),'CCMS_SOURCE_CONFLICT','Source differs from actual host event');
      gate({evidenceIds:[sourceId(bound),...bound.lineageIds]});
      return writing(token,operationId,'ingest',bound,({l,c})=>{
        const id=sourceId(bound);gate({evidenceIds:[id,...bound.lineageIds]});
        let lineages=[id];
        if(bound.kind==='summary'||bound.lineageIds.length){
          requireCcms(bound.lineageIds.length>0,'CCMS_SOURCE_REQUIRED','Summary needs original sources');
          lineages=unique(sources(l,c,bound.lineageIds).flatMap(e=>e.lineageIds));
        }
        const evidence=validateEvidence({...bound,id,lineageIds:lineages}),existing=l.evidence[id];
        if(existing)requireCcms(stable(existing)===stable(evidence),'CCMS_SOURCE_CONFLICT','Stable source identity has conflicting content');
        else{capacity(l,'evidence');l.evidence[id]=evidence;}
        return {evidenceId:id};
      });
    },
    queueExtraction(token,{operationId,evidenceIds,extractorVersion}){
      const c=context(token,'ingest');ids(evidenceIds,'task evidence',100);string(extractorVersion,'extractor version',80);
      const normalized=[...evidenceIds].sort(),taskId='extract_'+hash([identity(c),c.contextId,normalized,extractorVersion]).slice(0,40);
      return writing(token,operationId,'queueExtraction',{evidenceIds:normalized,extractorVersion},s=>{
        const es=sources(s.l,s.c,normalized);requireCcms(es.every(e=>sameIdentity(e,s.c)),'CCMS_SCOPE','Extraction subjects cannot be merged');
        gate({operationId:taskId});s.l.extractionTasks??={};
        if(s.l.extractionTasks[taskId]){extractionTask(s,taskId,{checkVersion:false});return {taskId};}
        capacity(s.l,'extractionTasks');
        requireCcms(Object.values(s.l.extractionTasks).filter(t=>['queued','running','staged'].includes(t.status)).length<32,'CCMS_TASK_QUEUE_FULL','Extraction queue is full');
        s.l.extractionTasks[taskId]=validateExtractionTask({id:taskId,...Object.fromEntries(['roleId','scopeId','subjectId','domain','origin','runId','contextId'].map(k=>[k,s.c[k]])),
          roleEpoch:s.c.epoch,evidenceIds:normalized,sourceIds:unique(es.map(e=>e.sourceId)).sort(),baseDeletionEpoch:s.barrier.epoch,
          baseContinuityStamp:taskStamp({...s,b:s.barrier}),policyVersion:CCMS_POLICY,policyHash:taskPolicy(),extractorVersion,
          createdAt:s.time,updatedAt:s.time,status:'queued',attempt:0,leaseId:null,leaseOwner:null,leaseUntil:null,candidateIds:[],operationIds:[operationId],errorCode:null});
        return {taskId};
      });
    },
    readExtractionTasks(token,{taskIds=null,status=null,limit=100}={}){
      if(taskIds!==null)ids(taskIds,'task ids',100);if(status!==null)requireCcms(['queued','running','staged','completed','cancelled','failed'].includes(status),'CCMS_INVALID','Unknown extraction status');
      requireCcms(Number.isInteger(limit)&&limit>=1&&limit<=100,'CCMS_INVALID','Invalid extraction result limit');
      return reading(token,s=>({tasks:Object.values(s.l.extractionTasks??{}).filter(t=>visible(s.c,t)&&(!taskIds||taskIds.includes(t.id))&&(!status||t.status===status)).slice(0,limit).map(clone),availability:'available'}));
    },
    claimExtraction(token,{operationId,taskId,leaseId,leaseOwner,leaseUntil}){
      context(token,'propose');string(taskId,'task id');string(leaseId,'lease id',100);string(leaseOwner,'lease owner',100);leaseUntil=instant(leaseUntil,'lease until');
      return writing(token,operationId,'claimExtraction',{taskId,leaseId,leaseOwner,leaseUntil},s=>{
        const t=extractionTask(s,taskId),at=Date.parse(s.time),until=Date.parse(leaseUntil);
        requireCcms(['queued','running','staged'].includes(t.status)&&t.attempt<5,'CCMS_TASK_CLOSED','Extraction task cannot be reclaimed');
        requireCcms(!t.leaseUntil||Date.parse(t.leaseUntil)<=at,'CCMS_TASK_BUSY','Extraction task is still owned by another worker');
        requireCcms(until>at&&until<=at+900000,'CCMS_TASK_LEASE','Invalid extraction lease deadline');
        requireCcms(!Object.values(s.l.extractionTasks??{}).some(other=>other.id!==taskId&&['running','staged'].includes(other.status)&&Date.parse(other.leaseUntil)>at),'CCMS_TASK_BUSY','This role already has a live extraction worker');
        t.status=t.status==='staged'?'staged':'running';t.attempt++;t.leaseId=leaseId;t.leaseOwner=leaseOwner;t.leaseUntil=leaseUntil;t.updatedAt=s.time;t.errorCode=null;t.operationIds.push(operationId);
        return {taskId};
      });
    },
    extractionSnapshot(token,{taskId,leaseId}){
      context(token,'propose');return reading(token,s=>{const t=extractionTask(s,taskId,{leaseId});requireCcms(t.status==='running','CCMS_TASK_CLOSED','Extraction was already staged');return {evidence:clone(sources(s.l,s.c,t.evidenceIds)),records:select(s).records,baseDeletionEpoch:s.b.epoch};});
    },
    finishExtraction(token,{operationId,taskId,leaseId,proposals,budgetReceipt=null}){
      context(token,'propose');requireCcms(Array.isArray(proposals)&&proposals.length<=20,'CCMS_INVALID','Invalid extraction proposals');
      const normalized=proposals.map(normalizeProposal),budget=validateExtractionBudget(budgetReceipt);
      return writing(token,operationId,'finishExtraction',{taskId,leaseId,proposals:normalized,budgetReceipt:budget},s=>{
        const t=extractionTask(s,taskId,{leaseId});requireCcms(t.status==='running','CCMS_TASK_CLOSED','Extraction result was already staged');
        requireCcms(normalized.every(p=>p.evidenceIds.every(id=>t.evidenceIds.includes(id))),'CCMS_SOURCE_CONFLICT','Extractor used evidence outside its actual task');
        const proposed=normalized.map(p=>candidate(s.card,s.l,s.c,s.barrier,p,s.time));
        for(const p of proposed)if(!own(s.l.candidates,p.id)){capacity(s.l,'candidates');s.l.candidates[p.id]=p;}
        t.candidateIds=unique(proposed.map(p=>p.id));t.status='staged';t.updatedAt=s.time;t.budgetReceipt=budget;t.operationIds.push(operationId);return {taskId};
      });
    },
    commitExtractionCandidate(token,{operationId,taskId,leaseId,candidateId}){
      const c=context(token,'commit');requireCcms(c.approvedCandidates.length===0&&c.manualTargets.length===0,'CCMS_FORBIDDEN','Automatic extraction cannot restore manual authorization');
      return writing(token,operationId,'commitExtraction',{taskId,leaseId,candidateId},s=>{
        const t=extractionTask(s,taskId,{leaseId});requireCcms(t.status==='staged'&&t.candidateIds.includes(candidateId),'CCMS_TASK_CLOSED','Candidate is not owned by this staged task');
        const p=s.l.candidates[candidateId];requireCcms(p&&p.status!=='committed'&&p.status!=='rejected','CCMS_CANDIDATE_CLOSED','Candidate is already closed');
        const result=apply(s.card,s.l,s.c,p,operationId,s.time);p.status='committed';t.updatedAt=s.time;t.operationIds.push(operationId);t.baseContinuityStamp=taskStamp({...s,b:s.barrier});
        return {...result,candidateId,taskId};
      });
    },
    closeExtraction(token,{operationId,taskId,leaseId,status,errorCode=null}){
      context(token,'propose');requireCcms(['completed','cancelled','failed'].includes(status),'CCMS_INVALID','Invalid extraction completion status');
      if(errorCode!==null)string(errorCode,'task error code',100);
      return writing(token,operationId,'closeExtraction',{taskId,leaseId,status,errorCode},s=>{
        const t=extractionTask(s,taskId,{leaseId,checkVersion:false});requireCcms(['running','staged'].includes(t.status),'CCMS_TASK_CLOSED','Extraction is already closed');
        if(status==='completed')requireCcms(t.status==='staged','CCMS_TASK_CLOSED','Unprocessed extraction cannot be completed');
        t.status=status;t.errorCode=errorCode;t.updatedAt=s.time;t.leaseId=null;t.leaseOwner=null;t.leaseUntil=null;t.operationIds.push(operationId);return {taskId};
      });
    },
    invalidateExtraction(token,{operationId,taskId,errorCode}){
      context(token,'propose');requireCcms(['CCMS_TASK_STALE','CCMS_TASK_POLICY'].includes(errorCode),'CCMS_INVALID','Only proven task obsolescence can be terminated without a lease');
      return writing(token,operationId,'invalidateExtraction',{taskId,errorCode},s=>{
        const t=extractionTask(s,taskId,{checkVersion:false});
        requireCcms(['queued','running','staged'].includes(t.status),'CCMS_TASK_CLOSED','Extraction task is already terminal');
        requireCcms(!t.leaseUntil||Date.parse(t.leaseUntil)<=Date.parse(s.time),'CCMS_TASK_BUSY','A live worker still owns the task');
        const obsolete=errorCode==='CCMS_TASK_POLICY'?t.policyHash!==taskPolicy():t.baseContinuityStamp!==taskStamp({...s,b:s.barrier});
        requireCcms(obsolete,'CCMS_TASK_CURRENT','Current task cannot be invalidated as obsolete');
        for(const id of t.candidateIds){const p=s.l.candidates[id];if(p&&['pending','eligible'].includes(p.status))p.status='deferred';}
        t.status='failed';t.errorCode=errorCode;t.updatedAt=s.time;t.leaseId=null;t.leaseOwner=null;t.leaseUntil=null;t.operationIds.push(operationId);return {taskId};
      });
    },
    async proposeChanges(token,{evidenceIds,extractor}){
      context(token,'propose');requireCcms(typeof extractor==='function','CCMS_INVALID','A lazy extractor is required');
      ids(evidenceIds,'evidence ids',100);
      const snapshot=reading(token,({l,c,b,card})=>({evidence:clone(sources(l,c,evidenceIds)),
        records:select({l,c,b,card}).records,baseDeletionEpoch:b.epoch}));
      const proposals=await extractor(clone(snapshot));context(token,'propose');
      gate({evidenceIds,expectedEpoch:snapshot.baseDeletionEpoch});
      requireCcms(Array.isArray(proposals)&&proposals.length<=20,'CCMS_INVALID','Invalid extractor result');
      return proposals.map(p=>this.validateCandidate(token,p));
    },
    validateCandidate(token,proposal){
      context(token,'propose');return reading(token,({card,l,c,b})=>{
        const p=candidate(card,l,c,b,proposal,clock()),view=Object.freeze(clone(p));
        prepared.set(view,{candidate:p,identity:identity(c)});return view;
      });
    },
    storeCandidate(token,{operationId,proposal}){
      const c=context(token,'propose'),bound=proposal&&typeof proposal==='object'?prepared.get(proposal):null;
      requireCcms(bound&&stable(bound.identity)===stable(identity(c)),'CCMS_UNPREPARED','Use the candidate returned by this kernel validation');
      const normalized=pProposal(bound.candidate);
      return writing(token,operationId,'candidate',normalized,({card,l,c,barrier,time})=>{
        gate({expectedEpoch:bound.candidate.baseDeletionEpoch,evidenceIds:bound.candidate.evidenceIds});
        const p=candidate(card,l,c,barrier,normalized,time);
        requireCcms(p.id===bound.candidate.id,'CCMS_STALE_VERSION','Prepared candidate changed');
        if(!own(l.candidates,p.id)){capacity(l,'candidates');l.candidates[p.id]=p;}
        return {candidateId:p.id};
      });
    },
    commitChange(token,{operationId,candidateId}){
      context(token,'commit');string(candidateId,'candidate ID');
      return writing(token,operationId,'commit',{candidateId},({card,l,c,time})=>{
        const p=l.candidates[candidateId];requireCcms(p&&visible(c,p),'CCMS_SCOPE','Unknown or inaccessible candidate');
        requireCcms(p.status!=='rejected','CCMS_CANDIDATE_REJECTED','A rejected proposal needs new evidence or a new edited proposal');
        requireCcms(p.status!=='committed','CCMS_ALREADY_COMMITTED','Candidate already committed');
        gate({expectedEpoch:p.baseDeletionEpoch,evidenceIds:p.evidenceIds});
        const result=apply(card,l,c,p,operationId,time);p.status='committed';
        return {...result,candidateId};
      });
    },
    prepareGrowthPolicy(token,{candidateId}){
      context(token,'growthCommit');string(candidateId,'candidate ID');
      return reading(token,s=>Object.freeze(growthSnapshot(s,candidateId)));
    },
    commitBoundedGrowth(token,{operationId,candidateId,permit}){
      context(token,'growthCommit');string(candidateId,'candidate ID');
      requireCcms(typeof growthPolicyVerifier?.consume==='function','CCMS_GROWTH_POLICY','No trusted bounded-growth policy verifier');
      return writing(token,operationId,'commitGrowthPolicy',{candidateId,policyId:GROWTH_POLICY},s=>{
        const snapshot=growthSnapshot(s,candidateId,s.time);
        const policyAuthorization=growthPolicyVerifier.consume(permit,snapshot);
        const p=s.l.candidates[candidateId],old=p.operation==='CREATE'?null:target(s.card,s.c,p.targetRevisionId);
        const result=change(s.card,s.l,s.c,p,old,sources(s.l,s.c,p.evidenceIds),operationId,s.time,policyAuthorization);
        p.status='committed';return {...result,candidateId};
      });
    },
    reviewCandidate(token,{operationId,candidateId,action}){
      const c=context(token,'manualCorrect');
      requireCcms(['reject','defer'].includes(action),'CCMS_INVALID','Unknown candidate review action');
      requireCcms(c.approvedCandidates.includes(candidateId),'CCMS_FORBIDDEN','Review is not bound to this candidate');
      return writing(token,operationId,action==='reject'?'rejectCandidate':'deferCandidate',{candidateId},({l,c})=>{
        const p=l.candidates[candidateId];requireCcms(p&&visible(c,p),'CCMS_SCOPE','Unknown or inaccessible candidate');
        requireCcms(p.status!=='committed'&&p.status!=='rejected','CCMS_CANDIDATE_CLOSED','Review is already final; current facts require a revision');
        p.status=action==='reject'?'rejected':'deferred';
        return {candidateId};
      });
    },
    manualCorrect(token,{operationId,targetRevisionId,text,meaning,evidenceIds,effectiveAt=null}){
      const c=context(token,'manualCorrect');requireCcms(c.manualTargets.includes(targetRevisionId),'CCMS_FORBIDDEN','Manual authorization is not bound to this revision');
      requireCcms(['correct_error','changed_now'].includes(meaning),'CCMS_INVALID','Explicit correction meaning required');
      const intent={targetRevisionId,text,meaning,evidenceIds,effectiveAt};
      return writing(token,operationId,'manualCorrect',intent,({card,l,c,barrier,time})=>{
        const old=target(card,c,targetRevisionId);
        const p=candidate(card,l,c,barrier,{operation:'SUPERSEDE',type:old.ccms.type,text,semanticKey:old.ccms.semanticKey,
          evidenceIds,targetRevisionId,reason:'trusted manual correction',meaning,effectiveAt},time);
        requireCcms(text!==old.text,'CCMS_INVALID','Correction did not change content');
        return change(card,l,c,p,old,sources(l,c,p.evidenceIds),operationId,time);
      });
    },
    previewLegacy(token){
      context(token,'manualCorrect');
      return reading(token,({card,b})=>{
        const review=dryRunLegacyMigration(rawCard(card),{roleId}),loaded=new Map([...card.records,...card.history].map(r=>[r.id,r]));
        for(const entry of review.entries)if(loaded.has(entry.revisionId)){
          entry.rawFingerprint=entry.fingerprint;entry.fingerprint=legacyRevisionFingerprint(loaded.get(entry.revisionId));entry.fingerprintBasis='loaded_revision';
        }
        return {...review,deletionEpoch:b.epoch};
      });
    },
    adoptLegacy(token,{operationId,legacyRevisionId,expectedLegacyFingerprint,expectedDeletionEpoch,evidenceIds,type,semanticKey,text}){
      const c=context(token,'manualCorrect');
      requireCcms(c.manualTargets.includes(legacyRevisionId),'CCMS_FORBIDDEN','Legacy confirmation is not bound to this revision');
      string(legacyRevisionId,'legacy revision');string(expectedLegacyFingerprint,'legacy fingerprint',64);
      requireCcms(/^[a-f0-9]{64}$/.test(expectedLegacyFingerprint)&&Number.isSafeInteger(expectedDeletionEpoch)&&expectedDeletionEpoch>=0,'CCMS_INVALID','A current migration preview is required');
      string(semanticKey,'semantic key',160);ids(evidenceIds,'confirmation evidence',100);
      const intent={legacyRevisionId,expectedLegacyFingerprint,expectedDeletionEpoch,evidenceIds,type,semanticKey,text};
      return writing(token,operationId,'adoptLegacy',intent,({card,l,c,time})=>{
        gate({expectedEpoch:expectedDeletionEpoch,memoryIds:[legacyRevisionId],evidenceIds});
        const old=card.records.find(r=>r.id===legacyRevisionId);
        requireCcms(old&&!old.ccms,'CCMS_STALE_VERSION','Only a current unverified legacy revision can be adopted');
        requireCcms(legacyRevisionFingerprint(old)===expectedLegacyFingerprint,'CCMS_STALE_VERSION','Reviewed legacy content changed; refresh the preview');
        const raw=rawCard(card),original=raw.records.find(r=>r.id===legacyRevisionId);
        requireCcms(original&&legacyCreatedAtIsValid(original),'CCMS_MIGRATION_BLOCKED','Unknown original creation time must not be replaced with confirmation time');
        const es=sources(l,c,evidenceIds),content=string(text??old.text,'confirmed content',600).trim();
        requireCcms(es.every(e=>sameIdentity(e,c)),'CCMS_MIGRATION_MAPPING','Confirmation sources must belong to the explicitly selected subject and scope');
        const confirmation=es.find(e=>e.kind==='confirmation'&&e.confirmsRevisionId===legacyRevisionId&&e.text.trim()===content&&
          c.sources.some(bound=>bound.kind==='confirmation'&&bound.sourceId===e.sourceId&&bound.confirmsRevisionId===legacyRevisionId));
        requireCcms(confirmation,'CCMS_CONFIRMATION_REQUIRED','A newly bound UI confirmation of this content and revision is required');
        requireCcms(!old.private||c.private,'CCMS_MIGRATION_MAPPING','Adoption cannot widen a known private record');
        requireCcms(!card.records.some(r=>r.ccms&&sameIdentity(r.ccms,c)&&r.ccms.semanticKey===semanticKey),'CCMS_DUPLICATE','The selected cognition already has a current version');
        if(type==='Working')requireCcms(c.contextId,'CCMS_WORKING_CONTEXT','Working memory needs an actual session/task');
        if(type==='Episode')requireCcms(es.some(e=>(e.kind==='task'||e.kind==='tool')&&e.taskId&&e.participants.includes(roleId)),'CCMS_EPISODE_UNPROVEN','Personal episode requires actual participation evidence');
        if(type==='Episode'&&/成功|完成|succeed|completed/i.test(content))requireCcms(es.some(e=>(e.kind==='task'||e.kind==='tool')&&e.result==='success'),'CCMS_OUTCOME_CONFLICT','Claimed success requires a successful actual receipt');
        if(type==='Procedure')requireCcms(es.some(e=>e.kind==='tool'&&e.result==='success'&&e.taskId),'CCMS_PROCEDURE_UNPROVEN','A verified procedure requires a successful actual receipt');
        const clean=makeMemoryRecord({text:content,scope:old.scope,platform:old.platform},config.memoryConfig??{},Date.parse(time));
        requireCcms(clean,'CCMS_INVALID','Confirmed content is empty after existing privacy redaction');
        const id='mem_'+hash([roleId,operationId,legacyRevisionId]).slice(0,28);
        requireCcms(![...card.records,...card.history].some(r=>r.id===id),'CCMS_ID_CONFLICT','Adopted revision ID already exists');
        const next={...clone(old),id,rootId:rootOf(old),revision:(old.revision||1)+1,supersedes:old.id,supersededBy:'',revisionStatus:'active',
          text:clean.text,title:clean.title,detail:'',botReply:'',source:'manual-adoption',sourceId:confirmation.sourceId,
          originalSource:old.originalSource||old.source,originalSourceId:old.originalSourceId||old.sourceId,
          correctedAt:time,correctionSource:'trusted-legacy-confirmation',correctionSourceId:operationId,fullArchivedAt:'',
          private:old.private||c.private,
          ccms:validateRecordCcms({schemaVersion:1,roleId,subjectId:c.subjectId,scopeId:c.scopeId,domain:c.domain,origin:c.origin,runId:c.runId,
            type,semanticKey,evidenceIds:[...evidenceIds],lineageIds:unique(es.flatMap(e=>e.lineageIds)),epistemicStatus:'supported',
            validFrom:confirmation.receivedAt,validTo:null,timePrecision:'instant',historicalMeaning:'current',contextId:type==='Working'?c.contextId:null,
            confidenceBasis:'human_review',recordedAt:confirmation.receivedAt,revisedAt:time,policyVersion:CCMS_POLICY})};
        card.history.push({...clone(old),revisionStatus:'superseded',supersededBy:id,supersededAt:time});
        card.records=card.records.filter(r=>r.id!==old.id);card.records.push(next);replaceMemoryReferences(card,old.id,id);
        return {revisionId:id,memoryId:rootOf(next),evidenceId:confirmation.id};
      });
    },
    readCurrent(token,options={}){return reading(token,s=>select(s,options));},
    // Review-only view: an old approved summary can be inspected/refined, but
    // its token still fails validateUsage while its receipt set is incomplete.
    readEpisodeState(token,{taskId}){
      string(taskId,'episode task',160);
      return reading(token,s=>select(s,{semanticKey:episodeKey(taskId),limit:2,maxChars:2000},true));
    },
    readEvidence(token,{evidenceIds}){
      ids(evidenceIds,'evidence ids',100);
      return reading(token,({l,c})=>({evidence:evidenceIds.length?clone(sources(l,c,evidenceIds)):[],availability:'available'}));
    },
    readEpisodeEvidence(token,{taskId=null,limit=40,afterTaskId=null}={}){
      if(taskId!==null)string(taskId,'episode task',160);
      if(afterTaskId!==null)string(afterTaskId,'episode cursor',160);
      requireCcms(Number.isInteger(limit)&&limit>=1&&limit<=40,'CCMS_INVALID','Episode read exceeds bounded capacity');
      return reading(token,s=>{
        const rows=episodeEvidence(s,taskId);
        if(taskId!==null){requireCcms(rows.length<=limit,'CCMS_CAPACITY','Episode has too many receipts; no receipt was discarded');return {evidence:clone(rows),availability:'available'};}
        const all=unique(rows.map(e=>e.taskId)).sort().filter(id=>afterTaskId===null||id>afterTaskId).filter(id=>{
          const current=rows.filter(e=>e.taskId===id).map(e=>e.id).sort(),key=episodeKey(id);
          const complete=p=>p.type==='Episode'&&sameIdentity(p,s.c)&&p.semanticKey===key&&
            stable(p.evidenceIds.filter(eid=>episodeReceipt(s.l.evidence[eid]??{})&&s.l.evidence[eid].taskId===id).sort())===stable(current);
          // A reviewed rejection/defer is not undone by background recovery.
          return !Object.values(s.l.candidates).some(p=>complete(p)&&(['rejected','deferred'].includes(p.status)||p.baseDeletionEpoch===s.b.epoch))&&
            !s.card.records.some(r=>r.ccms&&complete(r.ccms));
        });
        const taskIds=all.slice(0,limit);return {taskIds,hasMore:all.length>limit,nextTaskId:all.length>limit?taskIds.at(-1):null,availability:'available'};
      });
    },
    readGrowthEvidence(token,{limit=GROWTH_LIMITS.evidence}={}){
      return reading(token,s=>({evidence:clone(growthEvidence(s,limit)),availability:'available'}));
    },
    readGrowthState(token,{subjectId,scopeId,usageTokens=[]}){
      string(subjectId,'growth subject');string(scopeId,'growth scope');
      requireCcms(Array.isArray(usageTokens)&&usageTokens.length<=4,'CCMS_INVALID','Invalid growth usage set');
      // One authoritative snapshot and lock for the three bounded fields. This
      // retains every old usage check, without reloading the card per field.
      return reading(token,s=>{
        for(const usage of usageTokens)validateUsed(s,usage);
        const scoped={...s,c:{...s.c,readScopes:s.c.readScopes.includes(scopeId)?[scopeId]:[]}};
        const bundles=Object.keys(GROWTH_FIELDS).map(field=>({field,...select(scoped,{semanticKey:growthSemanticKey(field),subjectId,limit:100,maxChars:20000})}));
        const evidenceIds=unique(bundles.flatMap(b=>b.records.flatMap(r=>r.ccms.evidenceIds)));
        return {bundles,evidence:evidenceIds.length?clone(sources(s.l,scoped.c,evidenceIds)):[],availability:'available'};
      });
    },
    continuityState(token){
      return reading(token,continuity);
    },
    retrieve(token,options={}){return reading(token,s=>select(s,options));},
    resolveForPrompt(token,options={}){return reading(token,s=>select(s,options));},
    // A persisted history row carries references, never a restorable capability.
    // Rebind them to this current snapshot and preserve the original token.
    resolveHistoryUsage(token,args){
      plain(args,'history usage');
      requireCcms(Object.keys(args).every(k=>['usageToken','histories','includeEpisodes'].includes(k)),'CCMS_INVALID','History cannot declare an asOf or authority');
      const {usageToken,histories,includeEpisodes=true}=args;
      requireCcms(Array.isArray(histories)&&histories.length<=200&&typeof includeEpisodes==='boolean','CCMS_CAPACITY','History capacity exceeded');
      for(const h of histories){plain(h,'history references');requireCcms(Object.keys(h).every(k=>['revisionIds','evidenceIds'].includes(k)),'CCMS_INVALID','Unknown history metadata');ids(h.revisionIds,'history revisions',100);ids(h.evidenceIds,'history evidence',100);}
      const wanted=unique(histories.flatMap(h=>h.revisionIds)),eids=unique(histories.flatMap(h=>h.evidenceIds));
      requireCcms(wanted.length<=100&&eids.length<=100,'CCMS_CAPACITY','History reference capacity exceeded; nothing was truncated');
      return reading(token,s=>{
        validateUsed(s,usageToken);const previous=used.get(usageToken);
        const current=select(s,{revisionIds:wanted,limit:100,maxChars:20000}),available=new Map(current.records
          .filter(r=>includeEpisodes||r.ccms.type!=='Episode').map(r=>[r.id,r]));
        const evidence=new Map();
        for(const id of eids){try{evidence.set(id,sources(s.l,s.c,[id])[0]);}catch(e){if(!['CCMS_SCOPE','CCMS_REVOKED'].includes(e.code))throw e;}}
        const accepted=histories.flatMap((h,i)=>h.revisionIds.every(id=>available.has(id))&&h.evidenceIds.every(id=>evidence.has(id))?[i]:[]);
        const refs=new Map(previous.refs.map(r=>[r.id,clone(r)])),hashes={...previous.evidenceHashes};
        const fresh=used.get(current.revision_token),freshRefs=new Map(fresh.refs.map(r=>[r.id,r]));
        for(const i of accepted){
          for(const id of histories[i].revisionIds){
            refs.set(id,{...freshRefs.get(id),currentOnly:true});
            for(const eid of available.get(id).ccms.evidenceIds)hashes[eid]=fresh.evidenceHashes[eid];
          }
          for(const id of histories[i].evidenceIds)hashes[id]=hash(evidence.get(id));
        }
        requireCcms(refs.size<=100&&Object.keys(hashes).length<=100,'CCMS_CAPACITY','Combined conversation usage exceeds capacity; nothing was truncated');
        const next=Object.freeze({});used.set(next,{...previous,refs:[...refs.values()],evidenceIds:Object.keys(hashes),evidenceHashes:hashes});
        return {revision_token:next,accepted,revisionIds:[...refs.keys()],evidenceIds:Object.keys(hashes)};
      });
    },
    validateUsage(token,usageToken){
      const previous=usageToken&&typeof usageToken==='object'?used.get(usageToken):null;
      requireCcms(previous,'CCMS_USAGE_INVALID','Unknown or restored usage token; rebuild memory bundle');
      return reading(token,s=>validateUsed(s,usageToken));
    }
  });
  function sourcesForUsage(l,c,evidenceIds){if(evidenceIds.length)sources(l,c,evidenceIds);}
}
