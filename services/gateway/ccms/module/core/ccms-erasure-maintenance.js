/** Trusted host maintenance orchestration. No process killer, model or network.
 * The registered writers are cooperative host components, not an OS sandbox. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {createMemoryErasureCoordinator} from './memory-erasure.js';
import {writeTextAtomic} from './memory-storage.js';
import {readMemoryRevocations} from './memory-revocation.js';
import {checkedFile,sha} from './memory-erasure-files.js';
import {ERASURE_HOST_RECEIPT} from './ccms-erasure-inventory.js';
import {requireCcms} from './ccms-contract.js';

const need=(ok,message,code='CCMS_MAINTENANCE')=>requireCcms(ok,code,message);
const json=v=>JSON.stringify(v);
const same=(a,b)=>json(a)===json(b);
const clone=v=>structuredClone(v);
function freeze(v){if(v&&typeof v==='object'){Object.freeze(v);for(const x of Object.values(v))freeze(x);}return v;}
const roleKey=r=>({id:r.id,dir:path.resolve(r.dir),epoch:r.epoch});
const quiescent=s=>s?.stopped===true&&s.drained===true&&s.outstanding===0&&s.failed!==true&&!s.error;

/** Adapter for petPurpose and extraction worker stop/status/start contracts.
 * A late/unknown stop does not produce a successful synthetic drain receipt. */
export function serviceMaintenanceWriter({id,instanceId,service}={}){
  need(service&&['stop','status','start'].every(k=>typeof service[k]==='function'),'Service lacks a real maintenance lifecycle');
  return Object.freeze({id,instanceId,
    pause:args=>service.stop(args),
    drain:args=>typeof service.drain==='function'?service.drain(args):service.stop(args),
    check:()=>service.status(),
    async resume(){await service.start();const s=service.status();return {resumed:s?.stopped===false};},
  });
}

export function createErasureMaintenance({getRole,authorize,inventory,expectedWriters,getConfig=()=>({}),
  now=Date.now,monotonicNow=()=>performance.now(),timeoutMs=5000,leaseMs=60000}={}){
  need(typeof getRole==='function'&&typeof authorize==='function'&&typeof inventory?.discover==='function','Trusted host wiring required');
  need(Array.isArray(expectedWriters)&&expectedWriters.length>0&&expectedWriters.length<=100&&
    new Set(expectedWriters).size===expectedWriters.length&&expectedWriters.every(x=>typeof x==='string'&&x&&x.length<=100),'A nonempty actual writer registry is required');
  need(Number.isSafeInteger(timeoutMs)&&timeoutMs>=1&&timeoutMs<=60000&&Number.isSafeInteger(leaseMs)&&leaseMs>=1&&leaseMs<=600000,'Invalid maintenance deadline');
  const writers=new Map(),leases=new WeakMap(),previews=new WeakMap(),permits=new WeakMap();
  let phase='idle',activeLease=null,lastResult='none',outcomes=[];
  const time=()=>{const n=monotonicNow();need(Number.isFinite(n)&&n>=0,'Invalid monotonic clock');return n;};
  const role=()=>{const r=getRole();need(r&&typeof r.id==='string'&&r.id&&typeof r.dir==='string'&&path.isAbsolute(r.dir)&&Number.isSafeInteger(r.epoch)&&r.epoch>=0,'No actual role');return roleKey(r);};
  function allowed(request,description){need(authorize(request,freeze(clone(description)))===true,'Trusted maintenance approval required','CCMS_MAINTENANCE_DENIED');}
  function checks(){for(const writer of writers.values())need(quiescent(writer.check()),'Writer is not demonstrably quiescent: '+writer.id,'CCMS_MAINTENANCE_NOT_DRAINED');}
  function leaseState(lease,{allowExpired=false}={}){
    const state=leases.get(lease);need(state&&activeLease===lease&&!state.released,'Unknown/ended maintenance lease');
    need(same(role(),state.role),'Role/epoch changed during maintenance','CCMS_MAINTENANCE_STALE');
    if(!allowExpired)need(time()<state.deadline,'Maintenance lease expired','CCMS_MAINTENANCE_EXPIRED');
    checks();return state;
  }
  function controller(lease,discovered){
    const internal={};
    const core=createMemoryErasureCoordinator({paths:discovered.paths,managedSnapshots:discovered.managedSnapshots,
      managedFiles:discovered.managedFiles,unmanagedCopies:discovered.unmanagedCopies,config:getConfig(),now,
      authorize:context=>{if(context!==internal)return false;leaseState(lease);return true;}});
    return {core,internal};
  }
  function receiptPath(r){return checkedFile(path.join(r.dir,'memory'),path.join(r.dir,'memory',ERASURE_HOST_RECEIPT));}
  function saveReceipt(r,value){writeTextAtomic(receiptPath(r),json(value)+'\n');}
  function loadReceipt(r){
    const file=receiptPath(r);need(fs.statSync(file).size<=16*1024*1024,'Maintenance receipt exceeds limit');
    const value=JSON.parse(fs.readFileSync(file,'utf8'));
    need(value?.version===1&&same(value.role,r)&&typeof value.jobId==='string'&&value.jobId.startsWith('erase-')&&
      ['authorized','completed'].includes(value.phase)&&sha(json(value.manifest))===value.inventoryDigest,'Invalid maintenance recovery receipt');
    return value;
  }
  function checkPreview(request,lease,preview,action){
    const p=previews.get(preview);need(p&&p.lease===lease,'Unknown preview; prepare again');
    const state=leaseState(lease);allowed(request,{action,role:state.role,manifestDigest:preview.digest,wholeFiles:p.plan.wholeFiles,...(p.plan.cleanupRevoked?{cleanupRevoked:true}:{}),...(p.plan.relationshipEffects?{relationshipEffects:p.plan.relationshipEffects}:{})});
    need(same(getConfig(),p.config),'Memory configuration changed during maintenance');
    const fresh=inventory.discover({role:state.role,cleanupRevoked:p.plan.cleanupRevoked===true});
    need(fresh.complete&&fresh.digest===p.inventory.digest,'Inventory changed or contains blockers','CCMS_MAINTENANCE_INVENTORY_CHANGED');
    leaseState(lease);return p;
  }
  const result=(raw,discovered)=>freeze({jobId:raw.jobId,status:'completed',scope:'registered-roots-only',
    stoppedUse:'registered-writers-quiescent',online:'cleared',derived:discovered.managedFiles.length?'cleared':'none-registered',
    controlledBackups:discovered.managedSnapshots.length||discovered.managedFiles.some(x=>x.category==='backup')?'cleared':'none-registered',unmanagedCopies:clone(discovered.unmanagedCopies),
    unknownCopies:'unregistered exports and physical media are not certified',core:raw});
  async function bounded(work,deadline,signal){
    need(!signal.aborted&&time()<deadline,'Maintenance pause/drain cancelled or expired','CCMS_MAINTENANCE_TIMEOUT');
    let timer,abort;
    const stopped=new Promise((_,reject)=>{
      const fail=()=>reject(Object.assign(new Error('Maintenance pause/drain deadline'),{code:'CCMS_MAINTENANCE_TIMEOUT'}));
      timer=setTimeout(fail,Math.max(1,deadline-time()));abort=fail;signal.addEventListener('abort',abort,{once:true});
    });
    try{const value=await Promise.race([Promise.resolve().then(work),stopped]);need(!signal.aborted&&time()<deadline,'Late maintenance response','CCMS_MAINTENANCE_TIMEOUT');return value;}
    finally{clearTimeout(timer);signal.removeEventListener('abort',abort);}
  }
  return Object.freeze({
    registerWriter(writer){
      need(phase==='idle'&&!activeLease,'Writers must be registered before maintenance');
      need(writer&&expectedWriters.includes(writer.id)&&!writers.has(writer.id)&&typeof writer.instanceId==='string'&&writer.instanceId&&
        ['pause','drain','check','resume'].every(k=>typeof writer[k]==='function'),'Invalid, missing or duplicate actual writer');
      writers.set(writer.id,Object.freeze({...writer}));
    },
    async begin(request){
      allowed(request,{action:'begin-erasure-maintenance',role:role()});need(!activeLease&&phase!=='preparing','Maintenance is already active');
      const missing=expectedWriters.filter(id=>!writers.has(id));
      if(missing.length){phase='blocked';return {status:'blocked',lease:null,writers:missing.map(id=>({id,status:'missing'}))};}
      const captured=role(),deadline=time()+timeoutMs,aborter=new AbortController(),requestId=crypto.randomUUID();phase='preparing';outcomes=[];
      for(const writer of writers.values()){
        try{
          const args={role:freeze(clone(captured)),requestId,signal:aborter.signal,deadlineMs:deadline,timeoutMs:Math.max(0,Math.ceil(deadline-time()))};
          const paused=await bounded(()=>writer.pause(args),deadline,aborter.signal);need(paused?.stopped===true,'Writer has not stopped intake');
          const drained=await bounded(()=>writer.drain(args),deadline,aborter.signal);
          need(quiescent(drained)&&quiescent(writer.check()),'Writer still has pending/failed/unknown work','CCMS_MAINTENANCE_NOT_DRAINED');
          outcomes.push({id:writer.id,instanceId:writer.instanceId,status:'quiescent'});
        }catch(error){
          outcomes.push({id:writer.id,instanceId:writer.instanceId,status:error.code==='CCMS_MAINTENANCE_TIMEOUT'?'timeout':'failed',
            code:/^[A-Z0-9_]{1,80}$/.test(error.code??'')?error.code:'CCMS_MAINTENANCE_FAILED'});
          aborter.abort();
        }
      }
      if(outcomes.some(x=>x.status!=='quiescent')||!same(role(),captured)||time()>=deadline){phase='blocked';return {status:'blocked',lease:null,writers:clone(outcomes)};}
      try{checks();}catch{phase='blocked';return {status:'blocked',lease:null,writers:[...clone(outcomes),{id:'registry',status:'no-longer-quiescent'}]};}
      const lease=Object.freeze({}),state={role:captured,deadline:time()+leaseMs,released:false,requestId};
      leases.set(lease,state);activeLease=lease;phase='leased';lastResult='none';
      return {status:'quiescent',lease,writers:clone(outcomes),role:clone(captured),leaseDurationMs:leaseMs};
    },
    preview(request,{lease,memoryIds=[],evidenceIds=[],cleanupRevoked=false}){
      need(typeof cleanupRevoked==='boolean','Revoked-source cleanup must be explicit');
      const state=leaseState(lease);allowed(request,{action:'preview-erasure',role:state.role,memoryIds,evidenceIds,cleanupRevoked});
      const discovered=inventory.discover({role:state.role,cleanupRevoked});leaseState(lease);
      if(!discovered.complete)return freeze({status:'blocked',digest:discovered.digest,blockers:clone(discovered.unmanagedCopies),coverage:discovered.coverage,backupArtifacts:clone(discovered.backupArtifacts??[])});
      const {core,internal}=controller(lease,discovered),plan=core.preview(internal,{memoryIds,evidenceIds,cleanupRevoked});
      const final=inventory.discover({role:state.role,cleanupRevoked});need(final.complete&&final.digest===discovered.digest,'Inventory changed during preview');
      leaseState(lease);const digest=sha(json({role:state.role,inventory:discovered.digest,plan:plan.digest}));
      const view=freeze({status:'ready',id:plan.id,digest,role:clone(state.role),inventoryDigest:discovered.digest,
        targets:clone(plan.inventory),wholeFiles:clone(plan.wholeFiles),refs:clone(plan.refs),coverage:discovered.coverage,backupArtifacts:clone(discovered.backupArtifacts??[]),
        unknownCopies:'outside-registered-scope',...(plan.cleanupRevoked?{cleanupRevoked:true}:{}),...(plan.relationshipEffects?{relationshipEffects:clone(plan.relationshipEffects)}:{})});
      previews.set(view,{lease,inventory:discovered,plan,core,internal,config:clone(getConfig())});return view;
    },
    approve(request,{lease,preview,digest,wholeFiles}){
      const p=checkPreview(request,lease,preview,'approve-erasure');
      need(digest===preview.digest&&Array.isArray(wholeFiles)&&same([...wholeFiles].sort(),[...p.plan.wholeFiles].sort()),'Confirm the exact manifest and whole-file scope','CCMS_MAINTENANCE_SCOPE');
      const permit=Object.freeze({});permits.set(permit,{lease,preview,used:false});return permit;
    },
    execute(request,{lease,permit}){
      const grant=permits.get(permit);need(grant&&!grant.used&&grant.lease===lease,'Unknown/consumed erasure permit');
      const p=checkPreview(request,lease,grant.preview,'execute-erasure'),state=leaseState(lease);grant.used=true;lastResult='in-progress';
      const receipt={version:1,phase:'authorized',role:clone(state.role),jobId:p.plan.id,inventoryDigest:p.inventory.digest,
        manifest:clone(p.inventory.manifest),config:clone(p.config),coordinatorDigest:p.plan.digest,approvedManifestDigest:grant.preview.digest};
      try{
        saveReceipt(state.role,receipt);const raw=p.core.execute(p.internal,{planId:p.plan.id,digest:p.plan.digest});
        saveReceipt(state.role,{...receipt,phase:'completed'});lastResult='completed';return result(raw,p.inventory);
      }catch(error){lastResult='failed';throw error;}
    },
    resume(request,{lease}){
      const state=leaseState(lease),receipt=loadReceipt(state.role);
      allowed(request,{action:'approve-resume-erasure',role:state.role,jobId:receipt.jobId,manifestDigest:receipt.approvedManifestDigest});
      need(same(getConfig(),receipt.config),'Recovery memory configuration changed');
      const discovered=inventory.discover({role:state.role,mode:'resume'});
      need(discovered.complete&&discovered.digest===receipt.inventoryDigest,'Recovery inventory changed or contains blockers','CCMS_MAINTENANCE_INVENTORY_CHANGED');
      const jobFile=checkedFile(path.join(state.role.dir,'memory'),path.join(state.role.dir,'memory','memory-erasure-job.json'));
      const job=JSON.parse(fs.readFileSync(jobFile,'utf8'));need(job.id===receipt.jobId,'Host receipt belongs to another core job');
      leaseState(lease);const {core,internal}=controller(lease,discovered);lastResult='in-progress';
      try{const raw=core.resume(internal);saveReceipt(state.role,{...receipt,phase:'completed'});lastResult='completed';return result(raw,discovered);}
      catch(error){lastResult='failed';throw error;}
    },
    async release(request,{lease}){
      const state=leaseState(lease,{allowExpired:true});allowed(request,{action:'end-erasure-maintenance',role:state.role});
      const p={dir:path.join(state.role.dir,'memory')};need(readMemoryRevocations(p).pendingJobId===null&&lastResult!=='failed'&&lastResult!=='in-progress','Unfinished erasure must remain in maintenance');
      const file=receiptPath(state.role);if(fs.existsSync(file))need(loadReceipt(state.role).phase==='completed','Host recovery receipt is unresolved');
      const results=[],deadline=time()+timeoutMs,aborter=new AbortController();
      // Intake was registered first and paused first; reopen it last. A failed
      // worker restart must not leave live HTTP admission around paused writers.
      for(const w of [...writers.values()].reverse()){
        try{const value=await bounded(()=>w.resume({role:clone(state.role),signal:aborter.signal}),deadline,aborter.signal);need(value?.resumed===true,'Writer did not resume');results.push({id:w.id,status:'resumed'});}
        catch{results.push({id:w.id,status:'resume-failed'});break;}
      }
      if(results.some(x=>x.status==='resume-failed')){
        // Re-close every writer, including one that threw after partly starting.
        // Keep the lease so the operator can retry only after live checks pass.
        const stopDeadline=time()+timeoutMs,stopAborter=new AbortController();
        for(const w of writers.values()){
          try{const args={role:clone(state.role),signal:stopAborter.signal,deadlineMs:stopDeadline,timeoutMs:Math.max(0,Math.ceil(stopDeadline-time()))};
            await bounded(()=>w.pause(args),stopDeadline,stopAborter.signal);
            const stopped=await bounded(()=>w.drain(args),stopDeadline,stopAborter.signal);
            need(quiescent(stopped)&&quiescent(w.check()),'Writer remains live after failed resume');
          }catch{results.push({id:w.id,status:'pause-failed'});}
        }
        phase='blocked';return {status:phase,writers:results};
      }
      state.released=true;activeLease=null;phase='released';return {status:phase,writers:results};
    },
    status(){return freeze({phase,writers:clone(outcomes),lastResult,registered:[...writers.values()].map(w=>({id:w.id,instanceId:w.instanceId}))});},
  });
}
