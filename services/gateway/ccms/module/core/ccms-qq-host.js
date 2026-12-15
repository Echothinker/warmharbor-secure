/** QQ ingress/generation adapter. No QQ, model, timer scheduling or global state I/O. */
import crypto from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createCcmsHost} from './ccms-host.js';
import {readCcmsModulePolicy} from './ccms-module-policy.js';
import {QQ_TURN_FAMILY,qqTurnReceipt} from './ccms-host-episodes.js';
import {evidenceIdForSource} from './ccms-kernel.js';
import {requireCcms} from './ccms-contract.js';
import path from 'node:path';
import {loadMemoryCard,resolveMemoryCardPaths} from './memory-card.js';

const clone=value=>structuredClone(value);
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const qqId=value=>{const id=String(value??'');requireCcms(/^\d{1,20}$/.test(id),'CCMS_QQ_ID','Actual QQ ID is required');return id;};
export function qqMemoryScope(key){const m=/^(group|private):(\d{1,20})$/.exec(String(key));requireCcms(m,'CCMS_QQ_SCOPE','Actual QQ conversation is required');return `qq:${m[1]}:${m[2]}`;}

export function createCcmsQqHost({getRole,getConfig,getSelfId,isAllowed,now=Date.now,onExpire=()=>{},onQueueError=()=>{},onSessionUsage=()=>{},onSessionFailure=()=>{},onEpisode=()=>{}}){
  const handles=new WeakMap(),drafts=new Map(),active=new Map(),delivery=new AsyncLocalStorage(),bindings=new WeakMap(),ingressReceipts=new WeakMap(),sendReceipts=new WeakMap(),episodeScans=new Map();
  function context(key,{speakerId=getSelfId(),sources=[],direct=false}={}){
    const role=getRole(),id=qqId(speakerId),scopeId=qqMemoryScope(key),cfg=getConfig();
    requireCcms(isAllowed(key,id),'CCMS_QQ_DENIED','QQ ingress is no longer allowed');
    return {...role,scopeId,platform:'qq',conversationId:String(key),speakerId:'qq:'+id,subjectId:'qq:'+id,
      domain:'reality',origin:'real',runId:null,contextId:scopeId,private:key.startsWith('private:'),
      isOwner:id===String(cfg.ownerQQ??''),direct,readScopes:[scopeId],permissions:['read','ingest'],
      approvedCandidates:[],manualTargets:[],sources};
  }
  const host=createCcmsHost({getConfig,now,resolveTrustedContext:h=>handles.get(h),assertCurrentContext:c=>{
    const r=getRole();return r.roleId===c.roleId&&r.roleDir===c.roleDir&&r.epoch===c.epoch&&isAllowed(c.conversationId,(c.speakerId===c.roleId?c.subjectId:c.speakerId).slice(3));
  }});
  function channel(key,options){const h={};handles.set(h,context(key,options));return host.open(h);}
  function makeDraft(key){
    const ch=channel(key),bundle=ch.preparePrompt({maxChars:Math.min(20000,Math.max(300,Number(getConfig().socialV2?.memoryCardMaxChars)||1200))});
    const d={key,channel:ch,bundle,stamp:bundle.continuityStamp,checks:[]},c=context(key);
    bindings.set(d,{context:digest([c.roleId,path.resolve(c.roleDir),c.epoch,c.scopeId,c.subjectId,c.speakerId,c.domain,c.origin,c.runId,c.contextId,c.readScopes,c.permissions]),sessionId:null,phase:'settled',started:false,failure:null,preparationSlots:new Set(),actualContext:c});
    return d;
  }
  function validateDraft(d){requireCcms(d&&bindings.has(d)&&d.channel&&d.bundle,'CCMS_QQ_GENERATION','Missing QQ draft');requireCcms(!bindings.get(d).failure,'CCMS_QQ_HISTORY_STORAGE','QQ history checkpoint failed; rebuild this generation');d.channel.validatePrepared(d.bundle);for(const check of d.checks??[])check();return true;}
  function sessionMetadata(key,sessionId,d){
    requireCcms(d?.key===key&&typeof sessionId==='string'&&sessionId.length>0&&sessionId.length<=256,'CCMS_QQ_SCOPE','Actual session binding required');
    validateDraft(d);return {version:3,sessionId,context:bindings.get(d).context,phase:bindings.get(d).phase,provenance:clone(d.channel.provenance(d.bundle))};
  }
  function sessionSettled(sessionId,saved){
    if(!saved||typeof saved!=='object'||Array.isArray(saved)||Object.keys(saved).some(k=>!['version','sessionId','context','phase','provenance'].includes(k))||
      saved.version!==3||saved.phase!=='settled'||saved.sessionId!==sessionId||typeof saved.context!=='string'||!/^[a-f0-9]{64}$/.test(saved.context))return false;
    const p=saved.provenance,ids=v=>Array.isArray(v)&&v.length<=100&&v.every(id=>typeof id==='string'&&id.length>0&&id.length<=256)&&new Set(v).size===v.length;
    return !!p&&typeof p==='object'&&!Array.isArray(p)&&Object.keys(p).every(k=>['version','continuityStamp','revisionIds','evidenceIds'].includes(k))&&
      p.version===1&&typeof p.continuityStamp==='string'&&/^ccms-continuity-v1:[a-f0-9]{64}$/.test(p.continuityStamp)&&ids(p.revisionIds)&&ids(p.evidenceIds);
  }
  function poisonSessionUsage(d,error){
    const b=bindings.get(d);if(!b||b.failure)return;b.failure=error;
    if(drafts.get(d.key)===d)drafts.delete(d.key);
    const f=active.get(d.key);if(f?.d===d)finish(f);
    // Revoke locally before notifying the host: retirement I/O may itself fail.
    try{onSessionFailure(d.key,b.sessionId,error);}catch{}
  }
  function publishSessionUsage(d){
    const sid=bindings.get(d)?.sessionId;if(!sid)return;
    try{onSessionUsage(d.key,sid,sessionMetadata(d.key,sid,d));}
    catch(error){poisonSessionUsage(d,error);throw error;}
  }
  function draft(key){const store=delivery.getStore()?.drafts??drafts;let d=store.get(key);if(!d){d=makeDraft(key);store.set(key,d);bindings.get(d).preparationSlots.add(store);}try{validateDraft(d);}catch(error){store.delete(key);throw error;}return d;}
  function validateFrame(f){
    requireCcms(f&&active.get(f.key)===f&&!f.closed&&f.turn!==null,'CCMS_QQ_GENERATION','No live QQ generation');
    requireCcms(performance.now()<f.deadline,'CCMS_QQ_TIMEOUT','QQ generation expired');
    validateDraft(f.d);return true;
  }
  function finish(f){if(!f||f.closed)return;if(f.turn!==null&&!f.ending)captureEpisodeStage(f,'ended',{outcome:'cancelled'});f.closed=true;clearTimeout(f.timer);if(active.get(f.key)===f)active.delete(f.key);f.release();}
  function queued(ch,receipt){
    try{const task=ch.queueExtraction({evidenceIds:[receipt.evidenceId],extractorVersion:'bounded-v1'});
      return {...receipt,extraction:{queued:true,taskId:task.taskId,replayed:task.replayed===true}};}
    catch(e){onQueueError(e.code??'CCMS_EXTRACTION_QUEUE_FAILED');return {...receipt,extraction:{queued:false,errorCode:e.code??'CCMS_EXTRACTION_QUEUE_FAILED'}};}
  }

  function episodePolicy(){const p=readCcmsModulePolicy(getConfig());return p.automatic&&p.episodes;}
  function episodeNotice(key,value){try{onEpisode(Object.freeze({key,...value}));}catch{}return value;}
  function episodeFailure(key,phase,error,extra={}){return episodeNotice(key,{status:'failed',phase,errorCode:/^[A-Z0-9_]{1,80}$/.test(error?.code??'')?error.code:'CCMS_EPISODE_CAPTURE_FAILED',...extra});}
  function episodeChannel(key,d,sources=[]){
    const c=d?bindings.get(d)?.actualContext:context(key);requireCcms(c,'CCMS_QQ_GENERATION','Actual QQ context missing');
    const handle=Object.freeze({});handles.set(handle,{...c,speakerId:c.roleId,permissions:['read','ingest','propose'],sources});return host.open(handle);
  }
  function recoveryKey(key){const c=context(key);return digest([c.roleId,path.resolve(c.roleDir),c.epoch,c.scopeId,c.subjectId]);}
  function recoverEpisodes(key){
    if(!episodePolicy())return {status:'skipped',reason:'capture-disabled'};
    const id=recoveryKey(key),old=episodeScans.get(id)??{cursor:null,failures:[]};
    try{
      const result=episodeChannel(key).episodeRecover({family:QQ_TURN_FAMILY,limit:8,afterTaskId:old.cursor});
      const failures=[...old.failures,...result.failures].slice(0,40),complete=!result.hasMore;
      episodeScans.set(id,{cursor:result.hasMore?result.nextTaskId:null,failures:complete?[]:failures});
      if(episodeScans.size>32)episodeScans.delete(episodeScans.keys().next().value);
      return episodeNotice(key,{...result,failures,status:failures.length?'failed':complete?'complete':'partial',phase:'recovery'});
    }catch(error){return episodeFailure(key,'recovery',error);}
  }
  function captureEpisodeStage(f,stage,options={}){
    let evidenceId=null;
    try{
      validateFrame(f);if(!episodePolicy())return {status:'skipped',reason:'capture-disabled'};
      const e=f.episode,c=bindings.get(f.d).actualContext,signature=JSON.stringify(options),previous=e.stages.get(stage);
      requireCcms(!previous||previous.signature===signature,'CCMS_SOURCE_CONFLICT','Repeated QQ receipt changed');
      requireCcms(previous||e.stages.size<34,'CCMS_CAPACITY','QQ turn receipt bound reached');
      let row=previous;
      if(!row){
        const provenance=f.d.channel.provenance(f.d.bundle),lineageIds=[...new Set([...provenance.evidenceIds,...e.evidenceIds])];
        const source=qqTurnReceipt(c,{roleEpoch:c.epoch,sessionId:f.sessionId,turn:f.turn,generationId:e.id},stage,{...options,lineageIds});
        row={signature,source,channel:episodeChannel(f.key,f.d,[source])};e.stages.set(stage,row);
      }
      const receipt=row.channel.ingest(row.source.sourceId);evidenceId=receipt.evidenceId;e.evidenceIds.add(evidenceId);
      if(stage==='started'||stage.endsWith(':attempt'))return episodeNotice(f.key,{status:'captured',phase:stage,evidenceId,taskId:row.source.taskId});
      const result=row.channel.episodeRecover({taskId:row.source.taskId,family:QQ_TURN_FAMILY});
      return episodeNotice(f.key,{...result,status:result.failures.length?'failed':result.results[0]?.status??'pending',phase:stage,evidenceId,taskId:row.source.taskId});
    }catch(error){return episodeFailure(f?.key,stage,error,{evidenceId});}
  }
  function brandIngress(key,c,receipt){ingressReceipts.set(receipt,{key,roleId:c.roleId,roleDir:c.roleDir,epoch:c.epoch,evidenceId:receipt.evidenceId});return receipt;}
  function useIngress(d,receipt){
    validateDraft(d);const p=ingressReceipts.get(receipt),c=bindings.get(d).actualContext;
    requireCcms(p&&p.key===d.key&&p.roleId===c.roleId&&p.roleDir===c.roleDir&&p.epoch===c.epoch,'CCMS_QQ_SOURCE','Only the actual ingress receipt may bind the prompt');
    d.channel.evidence([p.evidenceId]);
    const result=d.channel.filterConversation(d.bundle,[{ccms:{version:1,continuityStamp:d.stamp,revisionIds:[],evidenceIds:[p.evidenceId]}}]);
    requireCcms(result.messages.length===1,'CCMS_USAGE_STALE','QQ input source is no longer current');return d;
  }
  function toolFrame(key,sessionId,turn){const f=active.get(key);requireCcms(f&&!f.ending&&f.sessionId===sessionId&&Number.isInteger(turn)&&f.turn===turn,'CCMS_QQ_GENERATION','No current tool generation');validateFrame(f);return f;}
  function noteToolCall(key,sessionId,callId,turn){
    try{const f=toolFrame(key,sessionId,turn);if(!episodePolicy())return;const id=String(callId??'');requireCcms(id&&id.length<=256,'CCMS_SOURCE_CONFLICT','Actual tool call ID required');
      if(!f.episode.tools.has(id)){requireCcms(f.episode.tools.size<16,'CCMS_CAPACITY','QQ tool receipt bound reached');f.episode.tools.set(id,{index:f.episode.tools.size+1,callIdHash:digest(id),finished:false});}
    }catch(error){episodeFailure(key,'tool-call',error);}
  }
  function noteToolResult(key,sessionId,callId,isError,turn){
    try{const f=toolFrame(key,sessionId,turn),row=f.episode.tools.get(String(callId??''));requireCcms(row,'CCMS_SOURCE_CONFLICT','Unpaired tool result');
      const outcome=isError===true?'failure':'accepted';if(row.finished){requireCcms(row.outcome===outcome,'CCMS_SOURCE_CONFLICT','Tool result changed');return {status:'duplicate'};}
      row.finished=true;row.outcome=outcome;return captureEpisodeStage(f,'tool:'+row.index,{outcome,callIdHash:row.callIdHash});
    }catch(error){return episodeFailure(key,'tool-result',error);}
  }
  function startEpisodeSend(key){
    const f=delivery.getStore()?.frame;if(!f||!episodePolicy())return null;
    requireCcms(f.key===key,'CCMS_QQ_SCOPE','Send destination differs from its actual generation');validateFrame(f);
    if(f.episode.sends>=8){episodeFailure(key,'send-capacity',{code:'CCMS_CAPACITY'});return null;}
    const ticket=Object.freeze({}),index=++f.episode.sends;sendReceipts.set(ticket,{f,index,finished:false});
    captureEpisodeStage(f,`send:${index}:attempt`);return ticket;
  }
  function finishEpisodeSend(ticket,response,error=null){
    if(ticket===null)return {status:'skipped'};
    const row=sendReceipts.get(ticket);requireCcms(row,'CCMS_QQ_GENERATION','Untrusted QQ send receipt');if(row.finished)return row.result;
    row.finished=true;
    const raw=response?.message_id,valid=(typeof raw==='string'||typeof raw==='number'&&Number.isSafeInteger(raw))&&/^-?[1-9]\d{0,19}$/.test(String(raw))&&String(raw).trim()===String(raw);
    const messageId=valid?String(raw):null,outcome=error?.code==='CCMS_QQ_PLATFORM_REJECTED'?'failure':!error&&messageId?'accepted':'unknown';
    return (row.result=captureEpisodeStage(row.f,`send:${row.index}:result`,{outcome,messageId:error?null:messageId}));
  }

  return Object.freeze({
    useIngress,recoverEpisodes,noteToolCall,noteToolResult,startEpisodeSend,finishEpisodeSend,
    managed(){if(getConfig().ccms?.enabled===true)return true;const role=getRole();return !!loadMemoryCard(resolveMemoryCardPaths(path.join(role.roleDir,'memory')))?.ccms;},
    draft,
    runPreparation(fn,d){
      const store=new Map(d?[[d.key,d]]:[]);if(d)bindings.get(d)?.preparationSlots.add(store);
      return delivery.run({frame:null,drafts:store},fn);
    },
    checkpoint(key){return draft(key);},
    takePreparation(key,prepared){
      // Move the exact read set/checks into one queued delivery. Re-sampling
      // here would detach already-built prompt text from its source guards.
      const d=prepared||draft(key);requireCcms(d.key===key,'CCMS_QQ_SCOPE','Draft conversation mismatch');validateDraft(d);
      // Explicit transfer may happen in another async preparation scope.
      // Detach every actual preparation slot, including seeded aliases.
      const slots=bindings.get(d).preparationSlots;
      for(const store of slots)if(store.get(key)===d)store.delete(key);
      slots.clear();
      return d;
    },
    checkDraft:validateDraft,
    addPreparationCheck(d,check){validateDraft(d);requireCcms(typeof check==='function','CCMS_INVALID','Trusted preparation check required');check();d.checks.push(check);},
    preparationProvenance(d){validateDraft(d);return clone(d.channel.provenance(d.bundle));},
    records(key,d=draft(key)){requireCcms(d.key===key,'CCMS_QQ_SCOPE','Draft conversation mismatch');validateDraft(d);
      const rows=d.bundle.records.length?d.channel.read({revisionIds:d.bundle.records.map(r=>r.id),limit:100}).records:[];
      requireCcms(rows.length===d.bundle.records.length,'CCMS_USAGE_STALE','Purpose inputs changed');validateDraft(d);return rows;},
    filter(key,rows,d=draft(key)){requireCcms(d.key===key,'CCMS_QQ_SCOPE','Draft conversation mismatch');validateDraft(d);
      const b=bindings.get(d),f=active.get(key);requireCcms(!b.started||(f?.d===d&&!f.ending),'CCMS_QQ_GENERATION','Cannot append history after this generation closes');
      const result=d.channel.filterConversation(d.bundle,rows).messages;publishSessionUsage(d);return result;},
    sessionMetadata,
    sessionSettled, // Structural lifecycle proof only; current references still require reuseSession.
    reuseSession(key,sessionId,saved,d=draft(key)){
      requireCcms(d.key===key,'CCMS_QQ_SCOPE','Draft conversation mismatch');validateDraft(d);
      if(!sessionSettled(sessionId,saved)||saved.context!==bindings.get(d).context)return false;
      return d.channel.filterConversation(d.bundle,[{ccms:saved.provenance}]).messages.length===1;
    },
    stamp(key,{derived=false,evidenceId=null}={}){
      if(derived){const f=delivery.getStore()?.frame??active.get(key);if(!f||f.key!==key)return null;validateFrame(f);return clone(f.d.channel.provenance(f.d.bundle));}
      const ch=channel(key),bundle=ch.preparePrompt({revisionIds:[]});if(evidenceId)ch.evidence([evidenceId]);
      return {version:1,continuityStamp:bundle.continuityStamp,revisionIds:[],evidenceIds:evidenceId?[evidenceId]:[],...(evidenceId?{sourceEvidenceId:evidenceId}:{})};
    },
    ingest(key,event,text,{direct=false}={}){
      if(getConfig().ccms?.enabled!==true)return {captured:false,reason:'disabled'};
      const messageId=String(event?.message_id??'');requireCcms(messageId&&messageId.length<=160,'CCMS_QQ_SOURCE','Actual message ID is required');
      const speakerId=qqId(event.user_id),sourceId='qq-message:'+qqMemoryScope(key)+':'+messageId;
      const [kind,destination]=String(key).split(':');
      requireCcms(kind==='private'?speakerId===destination:String(event.group_id??'')===destination,'CCMS_QQ_SOURCE','Actual QQ event and conversation differ');
      const source={sourceId,messageId,text:String(text),receivedAt:new Date(now()).toISOString(),
        eventTime:{value:null,precision:'unknown',timeZone:null},lineageIds:[],locator:`qq:${key}:${messageId}`,kind:'message',taskId:null,result:'not_applicable',participants:[]};
      const seconds=Number(event.time);if(Number.isFinite(seconds)&&seconds>0)source.eventTime={value:new Date(seconds*1000).toISOString(),precision:'instant',timeZone:'UTC'};
      const c=context(key,{speakerId,sources:[source],direct}),id=evidenceIdForSource({...c,sourceId});
      let prior;try{prior=channel(key,{speakerId}).evidence([id]).evidence[0];}catch(error){if(error.code!=='CCMS_SCOPE')throw error;}
      if(prior){
        requireCcms(prior.messageId===messageId&&prior.speakerId===c.speakerId&&prior.text===source.text&&JSON.stringify(prior.eventTime)===JSON.stringify(source.eventTime),'CCMS_SOURCE_CONFLICT','Repeated QQ message changed');
        return brandIngress(key,c,queued(channel(key,{speakerId,direct}),{captured:true,evidenceId:id,replayed:true}));
      }
      const receipt=channel(key,{speakerId,sources:[source],direct}).ingest(sourceId,{operationId:'qq-ingest:'+digest([c.roleId,c.scopeId,messageId])});
      return brandIngress(key,c,queued(channel(key,{speakerId,direct}),{captured:true,...receipt}));
    },
    async waitIdle(key,{timeoutMs=120000}={}){
      const f=active.get(key);if(!f)return;
      let timer;try{await Promise.race([f.done,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(new Error('QQ generation queue timed out'),{code:'CCMS_QQ_BUSY'})),timeoutMs);})]);}finally{clearTimeout(timer);}
    },
    begin(key,sessionId,d=draft(key),{timeoutMs=900000}={}){
      requireCcms(!active.has(key),'CCMS_QQ_BUSY','Only one QQ generation may be in flight');
      requireCcms(d.key===key&&typeof sessionId==='string'&&sessionId,'CCMS_QQ_GENERATION','Actual session is required');validateDraft(d);
      requireCcms(Number.isFinite(timeoutMs)&&timeoutMs>0&&timeoutMs<=900000,'CCMS_QQ_TIMEOUT','Invalid QQ deadline');
      const b=bindings.get(d);requireCcms(!b.started,'CCMS_QQ_GENERATION','A QQ draft can only start once');
      recoverEpisodes(key);b.started=true;b.sessionId=sessionId;b.phase='active';publishSessionUsage(d);
      let release;const done=new Promise(r=>release=r),f={key,sessionId,d,episode:{id:crypto.randomUUID(),stages:new Map(),evidenceIds:new Set(),tools:new Map(),sends:0},token:crypto.randomBytes(24).toString('hex'),turn:null,closed:false,ending:false,done,release,deadline:performance.now()+timeoutMs};
      f.timer=setTimeout(()=>{finish(f);onExpire(key,sessionId);},timeoutMs);f.timer.unref?.();active.set(key,f);if(drafts.get(key)===d)drafts.delete(key);return f;
    },
    bindTurn(key,sessionId,turn){const f=active.get(key);requireCcms(f&&f.sessionId===sessionId&&f.turn===null&&Number.isInteger(turn),'CCMS_QQ_GENERATION','Unexpected QQ turn');f.turn=turn;validateFrame(f);captureEpisodeStage(f,'started');return f;},
    end(key,sessionId,turn,reason=null){const f=active.get(key);requireCcms(f&&!f.ending&&f.sessionId===sessionId&&f.turn===turn,'CCMS_QQ_GENERATION','Unbound QQ turn end');validateFrame(f);f.ending=true;captureEpisodeStage(f,'ended',{outcome:['completed','cancelled','error'].includes(reason?.kind)?reason.kind:'unknown'});
      if(reason?.kind==='completed'){bindings.get(f.d).phase='settled';publishSessionUsage(f.d);}return f;},
    release:finish,
    cancel(key){finish(active.get(key));drafts.delete(key);},
    tokenValid(key,token){const f=active.get(key);if(!f||f.ending||f.token!==token)return false;try{return validateFrame(f);}catch{return false;}},
    frameForToken(token){for(const f of active.values())if(f.token===token){requireCcms(!f.ending,'CCMS_QQ_GENERATION','Turn has ended');validateFrame(f);return f;}throw Object.assign(new Error('No live generation token'),{code:'CCMS_QQ_GENERATION'});},
    runRequest(fn){return delivery.run({frame:null},fn);},
    bindRequest(token){const store=delivery.getStore();requireCcms(store,'CCMS_QQ_GENERATION','Missing request scope');store.frame=this.frameForToken(token);return store.frame;},
    runDelivery(f,fn){validateFrame(f);return delivery.run({frame:f},fn);},
    enterDelivery(f){validateFrame(f);const previous=delivery.getStore();delivery.enterWith({frame:f});return ()=>delivery.enterWith(previous??{frame:null});},
    captureDelivery(key){const f=delivery.getStore()?.frame;if(!f)return ()=>{};requireCcms(f.key===key,'CCMS_QQ_SCOPE','Reply destination differs from generation');return ()=>validateFrame(f);},
    requestFrame(){return delivery.getStore()?.frame??null;},
    provenance(f){validateFrame(f);return clone(f.d.channel.provenance(f.d.bundle));},
  });
}
