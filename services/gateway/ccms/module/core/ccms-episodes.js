/** Deterministic Episode projection over the existing CCMS authority and card.
 * Host-bound receipts are inputs. This module cannot mint host capabilities,
 * approve candidates, execute tools, or maintain a second formal memory store. */
import crypto from 'node:crypto';
import {plain,string,ids,validateTime,requireCcms} from './ccms-contract.js';

const SCHEMA='ccms-episode-event';
const PHASES=['observed','planned','started','accepted','success','partial','failure','cancelled','unknown'];
const RESULTS={observed:['not_applicable'],planned:['not_applicable'],started:['unknown'],accepted:['unknown'],
  success:['success'],partial:['partial'],failure:['failure'],cancelled:['not_applicable','partial','unknown'],unknown:['unknown']};
const PERSPECTIVES={dialogue:['shared_dialogue'],report:['user_report','third_party_report'],tool:['tool_assistance'],task:['task_activity']};
const stable=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const copy=v=>structuredClone(v),unique=v=>[...new Set(v)],sorted=v=>[...v].sort();
const same=(a,b)=>stable(a)===stable(b);
const need=(ok,message)=>requireCcms(ok,'CCMS_EPISODE_INVALID',message);
const identity=e=>[e.roleId,e.scopeId,e.subjectId,e.domain,e.origin,e.runId??null];
export function episodeSemanticKey(taskId){string(taskId,'stable task ID',160);return 'episode:'+crypto.createHash('sha256').update(taskId).digest('hex').slice(0,40);}

function payload(raw){
  const v=plain(raw,'episode event');
  const allowed=['schema','version','eventId','taskId','kind','perspective','executorId','participants','phase','result','eventTime','quoteEvidenceIds','reportedSubjectIds','detail','replacesEvidenceId'];
  need(Object.keys(v).every(k=>allowed.includes(k)),'Unknown event field');
  need(v.schema===SCHEMA&&v.version===1,'Unknown event schema');
  need(PERSPECTIVES[v.kind]?.includes(v.perspective),'Unknown event kind/perspective');
  need(PHASES.includes(v.phase)&&RESULTS[v.phase].includes(v.result),'Phase and actual result disagree');
  if(['dialogue','report'].includes(v.kind))need(v.phase==='observed','Conversation receipt cannot declare tool/task completion');
  const p={schema:SCHEMA,version:1,eventId:string(v.eventId,'event ID'),taskId:string(v.taskId,'task ID',160),
    kind:v.kind,perspective:v.perspective,executorId:v.executorId===null?null:string(v.executorId,'actual executor'),
    participants:ids(v.participants,'actual participants',30),phase:v.phase,result:v.result,eventTime:validateTime(v.eventTime),
    quoteEvidenceIds:ids(v.quoteEvidenceIds??[],'original quotes',30),reportedSubjectIds:ids(v.reportedSubjectIds??[],'reported subjects',30),
    detail:string(v.detail??'','receipt detail',240,{empty:true}),replacesEvidenceId:v.replacesEvidenceId==null?null:string(v.replacesEvidenceId,'replaced evidence')};
  need(!p.executorId||p.participants.includes(p.executorId),'Executor absent from actual participants');
  need(!['dialogue','report'].includes(p.kind)||p.executorId===null,'Conversation receipt has no tool executor');
  if(p.kind==='report')need(p.quoteEvidenceIds.length>0,'A report needs the actual quoted message');
  if(p.kind==='tool')need(p.executorId!==null,'Tool receipt needs its actual executor');
  return p;
}

/** Pure encoding helper for a trusted host adapter. Encoding grants no trust.
 * The adapter must bind this exact text using its actual task/tool receipt. */
export function encodeEpisodeEvent(event){const text=JSON.stringify(payload(event));string(text,'encoded event',4000);return text;}

function eventOf(e){
  need(['task','tool'].includes(e.kind)&&e.taskId,'Episode input is not a host-bound task/tool receipt');
  let raw;try{raw=JSON.parse(e.text);}catch{need(false,'Receipt payload is not structured event data');}
  const p=payload(raw);
  need(p.eventId===e.sourceId&&p.taskId===e.taskId,'Receipt/event task identity differs');
  need((p.kind==='tool'?'tool':'task')===e.kind,'Bound source kind differs');
  need(same(sorted(p.participants),sorted(e.participants))&&p.result===e.result&&same(p.eventTime,e.eventTime),'Bound receipt facts differ');
  need(e.participants.includes(e.roleId),'Actual role participation was not recorded');
  need(p.quoteEvidenceIds.every(id=>e.lineageIds.includes(id)),'Original quote must remain in the source lineage');
  return {...p,evidenceId:e.id,sourceId:e.sourceId,speakerId:e.speakerId,roleId:e.roleId,scopeId:e.scopeId,subjectId:e.subjectId,
    origin:e.origin,domain:e.domain,runId:e.runId,receivedAt:e.receivedAt,lineageIds:[...e.lineageIds]};
}
function recognized(e){
  if(!['task','tool'].includes(e.kind))return false;
  try{return JSON.parse(e.text)?.schema===SCHEMA;}catch{return false;}
}
function latest(events){
  if(!events.length)return {phase:'unknown',result:'unknown',evidenceId:null};
  if(events.length===1)return {phase:events[0].phase,result:events[0].result,evidenceId:events[0].evidenceId};
  if(events.some(e=>e.eventTime.precision!=='instant'))return {phase:'unknown',result:'unknown',evidenceId:null};
  const ordered=[...events].sort((a,b)=>Date.parse(b.eventTime.value)-Date.parse(a.eventTime.value));
  const top=ordered.filter(e=>Date.parse(e.eventTime.value)===Date.parse(ordered[0].eventTime.value));
  if(top.some(e=>e.phase!==top[0].phase||e.result!==top[0].result))return {phase:'unknown',result:'unknown',evidenceId:null};
  return {phase:top[0].phase,result:top[0].result,evidenceId:top[0].evidenceId};
}
const phaseLabel={observed:'实际观察',planned:'已计划',started:'已发起',accepted:'已受理，结果未定',success:'已达到目标',
  partial:'部分进展',failure:'失败',cancelled:'已取消',unknown:'结果未知'};

function project(taskId,events,evidence){
  need(events.length>0&&events.length<=40,'Episode requires 1–40 actual receipt events');
  need(events.every(e=>e.taskId===taskId),'Different task IDs cannot be joined');
  const first=events[0];need(events.every(e=>same(identity(e),identity(first))),'Events belong to different memory contexts');
  const map=new Map(events.map(e=>[e.evidenceId,e])),replaced=new Map();
  for(const event of events)if(event.replacesEvidenceId){
    const previous=map.get(event.replacesEvidenceId);
    need(previous&&previous.kind===event.kind&&previous.evidenceId!==event.evidenceId,'Correction needs its original receipt of the same kind');
    need(!replaced.has(previous.evidenceId),'Competing corrections need review');replaced.set(previous.evidenceId,event.evidenceId);
  }
  for(const event of events){const seen=new Set();let id=event.evidenceId;while(replaced.has(id)){need(!seen.has(id),'Cyclic receipt corrections');seen.add(id);id=replaced.get(id);}}
  const timeline=[...events].sort((a,b)=>{
    const ta=Date.parse(a.eventTime.precision==='instant'?a.eventTime.value:a.receivedAt),tb=Date.parse(b.eventTime.precision==='instant'?b.eventTime.value:b.receivedAt);
    return ta-tb||a.evidenceId.localeCompare(b.evidenceId);
  }).map(e=>({...copy(e),status:replaced.has(e.evidenceId)?'corrected':'current',correctedBy:replaced.get(e.evidenceId)??null,
    orderingBasis:e.eventTime.precision==='instant'?'event_time':'receipt_display_only'}));
  const current=timeline.filter(e=>e.status==='current'),taskState=latest(current.filter(e=>e.kind==='task')),toolState=latest(current.filter(e=>e.kind==='tool'));
  const quotes=new Map(evidence.map(e=>[e.id,e]));
  for(const e of events)for(const id of e.quoteEvidenceIds)need(quotes.has(id),'Original quoted message missing');
  const reports=current.filter(e=>e.kind==='report').map(e=>({evidenceId:e.evidenceId,reportedBy:e.speakerId,perspective:e.perspective,
    reportedSubjectIds:[...e.reportedSubjectIds],actuallyParticipatedInReportedActivity:false,quoteEvidenceIds:[...e.quoteEvidenceIds]}));
  const toolCounts=Object.fromEntries(PHASES.map(phase=>[phase,current.filter(e=>e.kind==='tool'&&e.phase===phase).length]));
  const eventsText=['success','partial','failure','cancelled','accepted','started','planned','unknown'].filter(k=>toolCounts[k]).map(k=>`${phaseLabel[k]}${toolCounts[k]}次`).join('、');
  const origin=first.origin==='real'?'真实记录':first.origin==='simulation'?'模拟记录':first.origin==='roleplay'?'角色故事':'转述记录';
  // The authoritative task ID stays in structured evidence. A short display
  // label does not leak arbitrary source IDs or trip normal secret redaction.
  // Map each hex nibble to a-p: retain 48 display bits without account-like digit runs.
  const label=crypto.createHash('sha256').update(taskId).digest('hex').slice(0,12)
    .replace(/[0-9a-f]/g,d=>'abcdefghijklmnop'[Number.parseInt(d,16)]);
  const text=`${origin}；任务 #${label}。实际对话 ${current.filter(e=>e.kind==='dialogue').length} 次；收到转述 ${reports.length} 次（不表示参与转述中的活动）。${eventsText?'工具：'+eventsText+'。':''}任务整体：${phaseLabel[taskState.phase]}。${replaced.size?'有明确回执纠错，旧回执仅留时间线。':''}`;
  string(text,'deterministic episode summary',600);
  return {taskId,...Object.fromEntries(['roleId','scopeId','subjectId','origin','domain','runId'].map(k=>[k,first[k]])),
    summary:text,timeline,reports,actualParticipants:unique(current.flatMap(e=>e.participants)),
    actualExecutors:unique(current.map(e=>e.executorId).filter(Boolean)),taskState,latestToolState:toolState,
    independentSourceCount:unique(events.flatMap(e=>e.lineageIds)).length,
    behavior:{suppressContinueSuggestion:taskState.phase==='success',hasUnfinishedTask:['planned','started','accepted','partial'].includes(taskState.phase),
      needsClarification:['unknown','failure'].includes(taskState.phase)},corrections:replaced.size};
}

export function createEpisodeService({kernel,getPolicy=()=>({automatic:true,episodes:true,behavior:true})}={}){
  const enabled=(behavior=false)=>{const p=getPolicy();if(!p||p.episodes!==true||(behavior?p.behavior!==true:p.automatic!==true))throw Object.assign(new Error('Episode '+(behavior?'behavior':'generation')+' is disabled'),{code:'CCMS_MODULE_DISABLED'});};
  for(const name of ['ingestEvidence','readEvidence','readCurrent','validateCandidate','storeCandidate','commitChange','validateUsage'])need(typeof kernel?.[name]==='function','Kernel capability unavailable: '+name);
  function current(token,taskId){
    const bundle=typeof kernel.readEpisodeState==='function'?kernel.readEpisodeState(token,{taskId}):
      kernel.readCurrent(token,{semanticKey:episodeSemanticKey(taskId),limit:2,maxChars:2000});
    const records=bundle.records.filter(r=>r.ccms?.semanticKey===episodeSemanticKey(taskId));
    need(records.length<=1,'Task is ambiguous across readable contexts');
    if(records.length)need(records[0].ccms.type==='Episode','Task key belongs to another memory type');
    return {...bundle,records};
  }
  function inputs(token,taskId,eventEvidenceIds){
    ids(eventEvidenceIds,'event evidence',40);need(eventEvidenceIds.length>0,'No event evidence');
    const raw=kernel.readEvidence(token,{evidenceIds:eventEvidenceIds}).evidence,events=raw.map(eventOf);
    const allIds=unique([...eventEvidenceIds,...events.flatMap(e=>e.quoteEvidenceIds)]);ids(allIds,'episode sources',100);
    const all=kernel.readEvidence(token,{evidenceIds:allIds}).evidence;
    return {projection:project(taskId,events,all),evidenceIds:allIds};
  }
  function continuedInputs(token,taskId,eventEvidenceIds,bundle){
    ids(eventEvidenceIds,'new event evidence',40);
    if(typeof kernel.readEpisodeEvidence==='function'){
      const current=kernel.readEpisodeEvidence(token,{taskId}).evidence.map(e=>e.id);
      need(eventEvidenceIds.every(id=>current.includes(id)),'Requested receipt was withdrawn or is outside this exact task');
      return inputs(token,taskId,current);
    }
    const old=bundle.records[0],prior=old?kernel.readEvidence(token,{evidenceIds:old.ccms.evidenceIds}).evidence.filter(recognized).map(e=>e.id):[];
    return inputs(token,taskId,unique([...prior,...eventEvidenceIds]));
  }
  function plan(token,taskId,input,bundle,{summary=input.projection.summary,mode='deterministic'}={}){
    string(summary,'episode summary',600);const old=bundle.records[0];
    if(old&&old.text===summary&&same(sorted(old.ccms.evidenceIds),sorted(input.evidenceIds)))return {status:'unchanged',mode,
      projection:copy(input.projection),revisionId:old.id,revision_token:bundle.revision_token,candidate:null};
    const proposal={operation:old?'REFINE':'CREATE',type:'Episode',text:summary,semanticKey:episodeSemanticKey(taskId),
      evidenceIds:input.evidenceIds,targetRevisionId:old?.id??null,meaning:'representation_only',reason:mode==='deterministic'?'bounded actual event timeline':'unverified narrative draft'};
    const candidate=kernel.validateCandidate(token,proposal);
    need(candidate.status==='pending','Episode summary must stay in shadow until trusted review');
    return {status:'pending',mode,semanticsValidated:false,basis:mode==='deterministic'?'structured-bound-receipts':'unverified-generated-text',projection:copy(input.projection),candidate,revision_token:bundle.revision_token};
  }
  return Object.freeze({
    ingestEvent(token,{operationId,sourceId}){
      enabled();
      string(sourceId,'bound source ID');const receipt=kernel.ingestEvidence(token,{operationId,source:sourceId});
      // An invalid receipt remains a received evidence item, never an Episode.
      eventOf(kernel.readEvidence(token,{evidenceIds:[receipt.evidenceId]}).evidence[0]);return receipt;
    },
    prepare(token,{taskId,eventEvidenceIds}){enabled();const bundle=current(token,taskId),input=continuedInputs(token,taskId,eventEvidenceIds,bundle);return plan(token,taskId,input,bundle);},
    store(token,{operationId,prepared}){
      enabled();
      if(prepared?.status==='unchanged'){
        const valid=kernel.validateUsage(token,prepared.revision_token);need(valid.usedRevisions.includes(prepared.revisionId),'Unchanged revision was not actually read');
        return {status:'unchanged',revisionId:prepared.revisionId,written:false};
      }
      need(prepared?.status==='pending'&&prepared.candidate,'Prepared pending candidate required');
      return kernel.storeCandidate(token,{operationId,proposal:prepared.candidate});
    },
    commit(token,args){enabled();return kernel.commitChange(token,args);},
    readForBehavior(token,{taskId}){
      enabled(true);
      const bundle=current(token,taskId),record=bundle.records[0];
      if(!record)return {...bundle,summary:null,projection:null,behavior:{suppressContinueSuggestion:false,hasUnfinishedTask:false,needsClarification:false}};
      const evidence=kernel.readEvidence(token,{evidenceIds:record.ccms.evidenceIds}).evidence,events=evidence.filter(recognized).map(eventOf);
      const projection=events.length?project(taskId,events,evidence):null;
      const matching=!bundle.reconciliationRequired&&projection?.summary===record.text;
      if(!bundle.reconciliationRequired)kernel.validateUsage(token,bundle.revision_token);
      // A human correction must not be followed by returning the obsolete
      // derived summary/state as another current fact to a behavior consumer.
      return {...bundle,summary:record.text,projection:matching?projection:null,summaryMatchesReceipts:matching===true,
        timelineAvailability:matching?'available':'requires-reconciliation',
        behavior:matching?projection.behavior:{suppressContinueSuggestion:false,hasUnfinishedTask:false,needsClarification:true}};
    },
    validateBehavior(token,revisionToken){enabled(true);return kernel.validateUsage(token,revisionToken);},
    async proposeNarrative(token,{taskId,eventEvidenceIds,extractor}){
      enabled();
      need(typeof extractor==='function','Lazy narrative extractor required');
      const bundle=current(token,taskId),input=continuedInputs(token,taskId,eventEvidenceIds,bundle);
      const text=await extractor(copy({projection:input.projection,currentSummary:bundle.records[0]?.text??null}));
      enabled();
      string(text,'narrative candidate',600);
      if(!bundle.reconciliationRequired)kernel.validateUsage(token,bundle.revision_token);
      else need(same(bundle.records,current(token,taskId).records),'Reviewed Episode changed during narrative generation');
      const fresh=continuedInputs(token,taskId,eventEvidenceIds,bundle);
      need(same(input,fresh),'Evidence changed during narrative generation');
      return plan(token,taskId,fresh,bundle,{summary:text,mode:'model-shadow'});
    },
  });
}
