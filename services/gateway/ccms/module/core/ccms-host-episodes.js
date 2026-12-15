/** Trusted Host façade over the existing Episode/card transactions.
 * No approval issuer, model inference, raw tool output store, or parallel queue. */
import crypto from 'node:crypto';
import {createEpisodeService,encodeEpisodeEvent} from './ccms-episodes.js';
import {requireCcms,string} from './ccms-contract.js';

const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0,40);
export const PET_PROACTIVE_FAMILY='pet-proactive-v1';
export const PET_PROACTIVE_DETAILS=Object.freeze({
  started:'Role initiated a local publication attempt; client receipt and playback are unconfirmed.',
  saved:'Local history was saved and an event was buffered; client receipt and playback are unconfirmed.',
  unsaved:'Local history was not saved; an event was buffered; client receipt and playback are unconfirmed.',
});
const proactiveTask=/^pet-proactive:pet-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export const QQ_TURN_FAMILY='qq-turn-v1';
const qqTaskPattern=/^qq-turn:[a-f0-9]{40}$/;
const sameJson=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const exact=(re,value)=>typeof value==='string'&&re.exec(value)?.[0]===value;
const qqBindingKeys=['schema','roleEpoch','sessionId','turn','generationId','stage','messageId','callIdHash'];
function qqTaskId(context,b){return 'qq-turn:'+hash([context.roleId,context.scopeId,context.subjectId,context.domain,context.origin,context.runId??null,b.roleEpoch,b.sessionId,b.turn,b.generationId]);}
function qqStage(stage,outcome){
  const unknown={phase:'unknown',result:'unknown'};
  if(stage==='started')return {phase:'started',result:'unknown',detail:'The host started a QQ generation; business outcome and recipient observation are unconfirmed.'};
  if(stage==='ended'){
    if(outcome==='completed')return {phase:'accepted',result:'unknown',detail:'The host reported generation completion; business outcome and recipient observation are unconfirmed.'};
    if(outcome==='cancelled')return {phase:'cancelled',result:'unknown',detail:'The host reported generation cancellation; external effects and recipient observation are unconfirmed.'};
    if(outcome==='error')return {...unknown,detail:'The host reported a generation error; external effects and recipient observation are unconfirmed.'};
    return {...unknown,detail:'The host generation ended with an unknown outcome; no external success is confirmed.'};
  }
  if(exact(/^tool:(?:[1-9]|1[0-6])$/,stage))return outcome==='failure'
    ?{phase:'failure',result:'failure',detail:'A bound tool result reported failure; no raw tool output or external outcome is adopted.'}
    :{phase:'accepted',result:'unknown',detail:'A bound tool result was returned; external effects and business success are not verified.'};
  if(exact(/^send:[1-8]:attempt$/,stage))return {phase:'started',result:'unknown',detail:'The role started a platform message request; no platform response or recipient observation is confirmed.'};
  requireCcms(exact(/^send:[1-8]:result$/,stage),'CCMS_SOURCE_CONFLICT','Unknown QQ receipt stage');
  if(outcome==='accepted')return {phase:'accepted',result:'unknown',detail:'The platform returned a message identifier; recipient delivery, reading and playback are unconfirmed.'};
  if(outcome==='failure')return {phase:'failure',result:'failure',detail:'The platform explicitly rejected the message request; recipient observation is unconfirmed.'};
  return {...unknown,detail:'The message request has no confirmed platform receipt; external outcome is unknown and recovery must not resend.'};
}
function qqBinding(context,b){
  requireCcms(b&&Object.keys(b).every(k=>qqBindingKeys.includes(k))&&Object.keys(b).length===qqBindingKeys.length&&
    b.schema===QQ_TURN_FAMILY&&Number.isSafeInteger(b.roleEpoch)&&b.roleEpoch===context.epoch&&
    typeof b.sessionId==='string'&&b.sessionId.length>0&&b.sessionId.length<=256&&
    Number.isSafeInteger(b.turn)&&b.turn>=0&&exact(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,b.generationId)&&
    (b.messageId===null||exact(/^-?[1-9]\d{0,19}$/,b.messageId))&&
    (b.callIdHash===null||exact(/^[a-f0-9]{64}$/,b.callIdHash)), 'CCMS_SOURCE_CONFLICT','Malformed QQ generation receipt binding');
  qqStage(b.stage,'unknown');return b;
}
/** Encoding is not authority: only the private QQ host binds these sources. */
export function qqTurnReceipt(context,binding,stage,{outcome='unknown',messageId=null,callIdHash=null,lineageIds=[],at=new Date().toISOString()}={}){
  const b=qqBinding(context,{schema:QQ_TURN_FAMILY,roleEpoch:binding.roleEpoch,sessionId:binding.sessionId,turn:binding.turn,generationId:binding.generationId,stage,messageId,callIdHash});
  const taskId=qqTaskId(context,b),sourceId=taskId+':'+stage,kind=stage.startsWith('tool:')?'tool':'task',fact=qqStage(stage,outcome);
  const eventTime={value:at,precision:'instant',timeZone:'UTC'},participants=[context.roleId];
  return {sourceId,messageId:sourceId,kind,taskId,result:fact.result,participants,receivedAt:at,eventTime,lineageIds:[...new Set(lineageIds)],locator:JSON.stringify(b),
    text:encodeEpisodeEvent({schema:'ccms-episode-event',version:1,eventId:sourceId,taskId,kind,perspective:kind==='tool'?'tool_assistance':'task_activity',executorId:context.roleId,participants,...fact,eventTime,quoteEvidenceIds:[],reportedSubjectIds:[],replacesEvidenceId:null})};
}
function validateQqTask(context,taskId,evidence){
  requireCcms(exact(qqTaskPattern,taskId)&&evidence.some(e=>e.sourceId===taskId+':started'),'CCMS_SOURCE_CONFLICT','QQ task has no canonical start receipt');
  const stages=new Set(evidence.map(e=>e.sourceId));
  for(const e of evidence){
    let b,event;try{b=JSON.parse(e.locator);event=JSON.parse(e.text);}catch{}
    qqBinding(context,b);
    const outcomes=['unknown','completed','cancelled','error','accepted','failure'];
    const candidates=outcomes.map(outcome=>qqTurnReceipt(context,b,b.stage,{outcome,messageId:b.messageId,callIdHash:b.callIdHash,lineageIds:e.lineageIds,at:e.receivedAt}));
    const same=candidates.some(s=>['sourceId','messageId','kind','taskId','result','text','receivedAt','locator'].every(k=>s[k]===e[k])&&sameJson(s.eventTime,e.eventTime)&&sameJson(s.participants,e.participants));
    requireCcms(same&&e.taskId===taskId&&qqTaskId(context,b)===taskId&&e.speakerId===context.roleId&&e.platform==='qq'&&
      ['roleId','scopeId','subjectId','domain','origin','runId','conversationId','contextId'].every(k=>(e[k]??null)===(context[k]??null))&&
      (b.stage.startsWith('tool:')?b.callIdHash!==null:b.callIdHash===null)&&
      (b.stage.endsWith(':result')?(event.phase==='accepted')===(b.messageId!==null):b.messageId===null)&&
      (b.stage.endsWith(':result')?stages.has(taskId+':'+b.stage.replace(':result',':attempt')):true),
      'CCMS_SOURCE_CONFLICT','QQ recovery needs exact role-bound generation/platform receipts');
  }
}

export function createHostEpisodeChannel({kernel,token,context,check,getPolicy}) {
  const service=createEpisodeService({kernel,getPolicy});
  function guard(){check();const p=getPolicy();requireCcms(p?.automatic===true&&p.episodes===true,'CCMS_MODULE_DISABLED','Automatic Episode capture is disabled');}
  function project(taskId,family=null){
    guard();string(taskId,'episode task',160);
    const evidence=kernel.readEpisodeEvidence(token,{taskId}).evidence;
    if(family===PET_PROACTIVE_FAMILY||taskId.startsWith('pet-proactive:')){
      requireCcms(proactiveTask.test(taskId),'CCMS_SOURCE_CONFLICT','Unknown proactive task identity');
      const request=taskId.slice('pet-proactive:'.length);
      requireCcms(evidence.some(e=>e.sourceId===`${request}:proactive:started`),'CCMS_SOURCE_CONFLICT','Publication start receipt is unavailable');
      for(const e of evidence){
        let event;try{event=JSON.parse(e.text);}catch{}
        const stage=e.sourceId===`${request}:proactive:started`?'started':e.sourceId===`${request}:proactive:published`?'accepted':null;
        requireCcms(e.kind==='task'&&e.taskId===taskId&&e.speakerId===context.roleId&&
          ['roleId','scopeId','subjectId','domain','origin','runId'].every(k=>(e[k]??null)===(context[k]??null))&&
          e.participants?.length===1&&e.participants[0]===context.roleId&&stage&&
          event?.schema==='ccms-episode-event'&&event.version===1&&event.eventId===e.sourceId&&event.taskId===taskId&&
          event.kind==='task'&&event.perspective==='task_activity'&&event.executorId===context.roleId&&
          event.participants?.length===1&&event.participants[0]===context.roleId&&event.phase===stage&&event.result==='unknown'&&
          event.quoteEvidenceIds?.length===0&&event.reportedSubjectIds?.length===0&&event.replacesEvidenceId===null&&
          (stage==='started'?event.detail===PET_PROACTIVE_DETAILS.started:[PET_PROACTIVE_DETAILS.saved,PET_PROACTIVE_DETAILS.unsaved].includes(event.detail)),
          'CCMS_SOURCE_CONFLICT','Proactive recovery needs the actual role-bound local publication receipt');
      }
    }
    if(family===QQ_TURN_FAMILY||taskId.startsWith('qq-turn:'))validateQqTask(context,taskId,evidence);
    const ids=evidence.map(e=>e.id);
    requireCcms(ids.length>0,'CCMS_EPISODE_INVALID','No current receipts remain for this task');
    const prepared=service.prepare(token,{taskId,eventEvidenceIds:ids});guard();
    const result=service.store(token,{operationId:'episode-project:'+hash([context.roleId,context.scopeId,context.subjectId,context.domain,context.origin,context.runId,prepared.candidate?.id??prepared.revisionId]),prepared});
    guard();return {taskId,status:prepared.status,...result};
  }
  return Object.freeze({
    capture(sourceId,{operationId}={}){
      guard();string(sourceId,'episode source');
      const source=context.sources.find(s=>s.sourceId===sourceId);
      requireCcms(source&&['task','tool'].includes(source.kind)&&source.taskId,'CCMS_SOURCE_CONFLICT','A trusted bound task/tool receipt is required');
      const saved=service.ingestEvent(token,{operationId:operationId??'episode-ingest:'+hash([context.roleId,context.scopeId,context.domain,context.origin,context.runId,sourceId]),sourceId});
      guard();return {...project(source.taskId),evidenceId:saved.evidenceId,captured:true};
    },
    recover({taskId=null,limit=8,afterTaskId=null,family=null}={}){
      guard();requireCcms(Number.isInteger(limit)&&limit>0&&limit<=40,'CCMS_INVALID','Invalid Episode recovery batch');
      requireCcms(family===null||family===PET_PROACTIVE_FAMILY||family===QQ_TURN_FAMILY,'CCMS_INVALID','Unknown Episode recovery family');
      const batch=taskId===null?kernel.readEpisodeEvidence(token,{limit,afterTaskId}):{taskIds:[taskId],hasMore:false,nextTaskId:null};
      const results=[],failures=[];let skipped=0;
      for(const id of batch.taskIds){
        guard();
        // Keep the cursor/hasMore of the actual scanned batch. Filtering the
        // result afterwards would already have projected unrelated C1 tasks.
        if(family&&taskId===null&&!id.startsWith(family===QQ_TURN_FAMILY?'qq-turn:':'pet-proactive:')){skipped++;continue;}
        try{results.push(project(id,family));}catch(error){guard();failures.push({taskId:id,code:/^[A-Z0-9_]{1,80}$/.test(error.code??'')?error.code:'CCMS_EPISODE_CAPTURE_FAILED'});}
      }
      guard();return {results,failures,hasMore:batch.hasMore,nextTaskId:batch.nextTaskId,
        ...(family?{family,scanned:batch.taskIds.length,skipped,afterTaskId}: {})};
    },
  });
}
