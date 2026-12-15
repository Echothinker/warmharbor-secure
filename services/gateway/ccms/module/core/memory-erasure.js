/** Forward-only, explicitly scoped erasure of the existing memory store.
 * authorize and managed inventory are trusted host wiring, never model input.
 * This removes logical files; it is not physical-sector secure wiping. */
import {makeBackupMarker,validateBackupArtifact,withBackupArtifacts} from './ccms-backup-artifacts.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {loadMemoryCard,normalizeCard,normalizeMemoryCardConfig,resolveMemoryCardPaths,renderMemoryCard,renderFullMemoryCard,createEmptyFullStats} from './memory-card.js';
import {withMemoryLock,writeTextAtomic,validateMemoryStructure,diskStamp} from './memory-storage.js';
import {readMemoryRevocations,revocationPath,memoryGateError} from './memory-revocation.js';
import {expandErasureReferences,referenceSets,referencesErased,eraseCardReferences,eraseStructuredReferences,erasePurposeReferences} from './memory-erasure-data.js';
import {sha,checkedFile,fileHash,readJson,scanJsonLines,writePrepared,publishPrepared} from './memory-erasure-files.js';
import {validateAffectionErasureState,collectAffectionErasureEffects,eraseAffectionReferences} from './ccms-affection-erasure.js';
import {decodeSocialDocument,encodeSocialDocument,socialEffects,eraseSocialDocument,socialHash} from './ccms-social-erasure.js';

const fail=(code,message)=>{throw memoryGateError(code,message);};
const sorted=x=>[...new Set(x)].sort();
const json=value=>JSON.stringify(value,null,2)+'\n';
const safeId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(id);
const journalName='memory-erasure-job.json';

export function createMemoryErasureCoordinator({paths,authorize,managedSnapshots=[],managedFiles=[],unmanagedCopies=[],config={},now=()=>Date.now()}) {
  if(typeof authorize!=='function')throw TypeError('Erasure needs a trusted control-plane authorizer');
  const cfg=normalizeMemoryCardConfig(config),plans=new Map(),root=path.resolve(paths.dir);
  const groups=[{id:'online',root,paths:resolveMemoryCardPaths(root),category:'online'},...managedSnapshots.map(s=>({id:s.id,root:path.resolve(s.root),paths:resolveMemoryCardPaths(s.root),category:'backup'}))];
  const extras=managedFiles.map(f=>({...f,root:path.resolve(f.root),file:path.resolve(f.file)}));
  if(groups.some(g=>!safeId(g.id))||new Set(groups.map(g=>g.id)).size!==groups.length)throw TypeError('Invalid managed snapshot identity');
  for(const f of extras)if(!safeId(f.id)||!['json','jsonl','clear','purpose-json','affection-json','backup-marker','social-jsonl'].includes(f.format)||!['online','derived','backup'].includes(f.category)||['affection-json','social-jsonl'].includes(f.format)&&!safeId(f.roleId)||f.format==='social-jsonl'&&!['member','relation','culture','lesson','raw','observe','fragments'].includes(f.socialKind))throw TypeError('Unknown managed data format');
  const jobFile=checkedFile(root,path.join(root,journalName));
  for(const g of groups)checkedFile(g.root,g.paths.json);
  // Finite writer catalogue, not a disk walker. A CLI may create a new daily
  // file without changing an already-ingested Evidence; the card CAS alone
  // would not bind that path to the user's preview.
  function socialCatalogue(){
    const roleRoot=path.dirname(root),manifest=path.join(roleRoot,'character.json');
    if(path.basename(root)!=='memory'||!fs.existsSync(manifest))return '[]';
    const role=readJson(checkedFile(roleRoot,manifest));if(!safeId(role.id))fail('MEMORY_ERASE_PATH','角色目录归属无效');
    const dir=checkedFile(roleRoot,path.join(roleRoot,'social')),registered=new Set(extras.filter(t=>t.format==='social-jsonl').map(t=>t.file.toLowerCase())),shape=[];let count=0;
    const list=directory=>{
      checkedFile(roleRoot,directory);if(!fs.existsSync(directory)){shape.push([path.relative(roleRoot,directory),false]);return [];}
      shape.push([path.relative(roleRoot,directory),true]);if(!fs.statSync(directory).isDirectory())fail('MEMORY_ERASE_PATH','社交目录类型改变');
      const entries=fs.readdirSync(directory,{withFileTypes:true});count+=entries.length;if(count>2000)fail('MEMORY_ERASE_LIMIT','社交目录清单超过本次上限');return entries;
    };
    const file=(directory,e)=>{
      const target=checkedFile(roleRoot,path.join(directory,e.name)),temporary=/^(.*)\.erase-[a-f0-9-]{36}\.tmp$/.exec(e.name);
      if(temporary&&e.isFile()&&registered.has(path.join(directory,temporary[1]).toLowerCase()))return;
      if(!e.isFile()||!registered.has(target.toLowerCase()))fail('MEMORY_ERASE_CONFLICT','社交清单新增或存在未封存文件，请重新核对删除范围');
      shape.push(path.relative(roleRoot,target));
    };
    const subdirs=new Set(['raw','observe','lang-corpus-qqdb']);
    for(const e of list(dir))if(/^memories-(members|relations|culture|lessons)\.jsonl(?:\.|$)/.test(e.name))file(dir,e);
    for(const name of subdirs)for(const e of list(path.join(dir,name)))file(path.join(dir,name),e);
    return json(shape.sort((a,b)=>json(a).localeCompare(json(b))));
  }
  const capturedSocialCatalogue=socialCatalogue();
  const withLocks=fn=>{
    const ordered=[...groups].sort((a,b)=>a.root.toLowerCase().localeCompare(b.root.toLowerCase()));
    for(const g of ordered)checkedFile(g.root,g.paths.json);
    const backupRoots=[...new Set(extras.filter(t=>t.format==='backup-marker').map(t=>t.root))].sort();
    const run=()=>backupRoots.reduceRight((next,r)=>()=>withBackupArtifacts(r,next),()=>{
      if(socialCatalogue()!==capturedSocialCatalogue)fail('MEMORY_ERASE_CONFLICT','社交目录结构在预览后改变');
      // All supported social writers acquire this same memory lock before their
      // single-file state lock. A surviving inner lock means unfinished work;
      // it is never stolen or silently removed by erasure.
      for(const t of extras.filter(t=>t.format==='social-jsonl'))if(fs.existsSync(checkedFile(t.root,t.file+'.write-lock')))fail('MEMORY_ERASE_UNSETTLED','社交写锁尚未恢复，保留现场');
      return fn();
    })();
    return ordered.reduceRight((next,g)=>()=>withMemoryLock(g.paths,next),run)();
  };
  const allow=(context,request)=>{if(authorize(context,request)!==true)fail('MEMORY_ERASE_DENIED','没有本次删除范围的可信授权');};
  function inventory(skipJobId=null,recordedInventory=[]) {
    const targets=[];
    for(const g of groups) {
      for(const key of ['json','markdown','promptQq','promptBili','fullJsonl','fullStats','fullMarkdown','fullJson','inbox']) {
        const file=g.paths[key];if(key==='fullJson'||key==='inbox'){if(!fs.existsSync(file))continue;}
        targets.push({id:g.id+'-'+key,root:g.root,file,category:g.category,group:g.id,key});
      }
      targets.push({id:g.id+'-commit',root:g.root,file:path.join(g.root,'memory-card-commit.json'),category:g.category,group:g.id,key:'commit'});
      if(g.id!=='online')targets.push({id:g.id+'-revocations',root:g.root,file:revocationPath(g.paths),category:g.category,group:g.id,key:'revocations'});
      if(fs.existsSync(g.paths.inbox+'.1'))targets.push({id:g.id+'-inbox1',root:g.root,file:g.paths.inbox+'.1',category:g.category,group:g.id,key:'inbox'});
      // Older SurfCore migrations may have retained these source copies.
      if(fs.existsSync(g.root))for(const name of fs.readdirSync(g.root).sort())if(/^memory-card-full\.json\.legacy[-.]/.test(name))targets.push({id:g.id+'-legacy-'+sha(name).slice(0,12),root:g.root,file:path.join(g.root,name),category:g.category,group:g.id,key:'fullJson'});
      if(fs.existsSync(g.root))for(const name of fs.readdirSync(g.root).sort()) {
        const match=/^memory-(?:card[^/\\]*|inbox[^/\\]*)\.(\d+)\.[a-f0-9-]{36}\.tmp$/.exec(name);
        if(match) {
          try{process.kill(Number(match[1]),0);fail('MEMORY_ERASE_UNSETTLED','存在仍存活写者的记忆临时文件，请先停止并核对');}
          catch(error){if(error.code!=='ESRCH')throw error;}
          targets.push({id:g.id+'-orphan-'+sha(name).slice(0,12),root:g.root,file:path.join(g.root,name),category:g.category,format:'clear'});
        }
        if(g.id==='online'&&/^\.erasure-stage-erase-[a-f0-9-]{36}$/.test(name)&&name!=='.erasure-stage-'+skipJobId) {
          const directory=checkedFile(root,path.join(root,name));
          for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
            if(!entry.isFile()||!/^[a-zA-Z0-9_-]+\.data(?:\.erase-[a-f0-9-]{36}\.tmp)?$/.test(entry.name))fail('MEMORY_ERASE_UNSETTLED','旧删除暂存目录含未知文件，请保留现场核对');
            targets.push({id:'orphan-stage-'+sha(name+'/'+entry.name).slice(0,20),root,file:path.join(directory,entry.name),category:'derived',format:'clear'});
          }
        }
      }
    }
    targets.push(...extras);
    // Compatibility with earlier publication copies. On recovery keep the
    // sealed inventory unchanged; newly interrupted copies are verified and
    // removed by cleanup. A new preview includes all such controlled copies.
    for(const t of [...targets]) {
      if(!fs.existsSync(path.dirname(t.file)))continue;
      const prefix=path.basename(t.file)+'.erase-';
      for(const name of fs.readdirSync(path.dirname(t.file)).sort()) {
        if(!name.startsWith(prefix)||! /^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length)))continue;
        const file=path.join(path.dirname(t.file),name),id='orphan-publish-'+sha(file.toLowerCase()).slice(0,20);
        if(skipJobId&&!recordedInventory.some(row=>row.id===id))continue;
        targets.push({id,root:t.root,file,category:t.category,format:'clear'});
      }
    }
    const physical=new Set(),ids=new Set();for(const t of targets){checkedFile(t.root,t.file);const name=path.resolve(t.file).toLowerCase();if(physical.has(name)||ids.has(t.id))fail('MEMORY_ERASE_PATH','受控副本清单包含重复路径或标识');physical.add(name);ids.add(t.id);}
    return targets;
  }
  const descriptor=t=>({id:t.id,root:path.resolve(t.root),relative:path.relative(t.root,t.file).replaceAll('\\','/'),category:t.category,format:t.format??'core',group:t.group??null,key:t.key??null,...(['affection-json','social-jsonl'].includes(t.format)?{roleId:t.roleId}:{}),...(t.format==='social-jsonl'?{socialKind:t.socialKind}:{}),...(t.format==='backup-marker'?{backupKind:t.backupKind}:{})});
  const serialInventory=targets=>targets.map(t=>({...descriptor(t),hash:fileHash(t.file)}));
  const requestDigest=job=>sha(json(Object.fromEntries(['version','id','epoch','at','refs','inventory','unmanagedCopies',...(['relationshipEffects','cleanupRevoked'].filter(k=>Object.hasOwn(job,k)))].map(k=>[k,job[k]]))));
  function validateJob(job,state,targets) {
    const keys=['memoryIds','evidenceIds','sourceIds','operationIds','candidateIds'];
    if(job.version!==1||!safeId(job.id)||!Number.isSafeInteger(job.epoch)||job.epoch<1||!job.refs||!Array.isArray(job.inventory)||!Array.isArray(job.unmanagedCopies)||!Number.isFinite(Date.parse(job.at)))fail('MEMORY_ERASE_CORRUPT','删除作业元数据损坏');
    for(const k of keys)if(!Array.isArray(job.refs[k])||job.refs[k].length>1000000||new Set(job.refs[k]).size!==job.refs[k].length||job.refs[k].some(x=>typeof x!=='string'||!x||x.length>256))fail('MEMORY_ERASE_CORRUPT','删除引用清单损坏');
    if(!job.refs.memoryIds.length&&!job.refs.evidenceIds.length)fail('MEMORY_ERASE_CORRUPT','删除引用清单为空');
    const expected=state.pendingJobId?state.pendingRequestHash:state.lastRequestHash;
    if(!/^[a-f0-9]{64}$/.test(expected??'')||requestDigest(job)!==expected)fail('MEMORY_ERASE_CORRUPT','删除作业请求与独立屏障不一致');
    const recorded=job.inventory.map(({hash,...d})=>d);
    if(JSON.stringify(targets.map(descriptor))!==JSON.stringify(recorded))fail('MEMORY_ERASE_CONFLICT','受控副本路径或格式与作业不一致');
    for(const row of job.inventory)if(row.hash!==null&&!/^[a-f0-9]{64}$/.test(row.hash??''))fail('MEMORY_ERASE_CORRUPT','原文件版本清单损坏');
  }
  const assertInventory=(targets,expected)=>{if(JSON.stringify(serialInventory(targets))!==JSON.stringify(expected))fail('MEMORY_ERASE_CONFLICT','数据副本已变化，请重新预览删除范围');};
  function collectClosure(cards,selection) {
    let refs=expandErasureReferences(cards[0],[],selection),fingerprint='';
    for(let pass=0;pass<100;pass++) {
      if(JSON.stringify(refs)===fingerprint)return refs;
      fingerprint=JSON.stringify(refs);const matching=[];const sets=referenceSets(refs);
      for(const g of groups)scanJsonLines(g.paths.fullJsonl,r=>{if(referencesErased(r,sets))matching.push({id:r.id,rootId:r.rootId,sourceId:r.sourceId,originalSourceId:r.originalSourceId,ccms:r.ccms});});
      for(const card of cards)refs=expandErasureReferences(card,matching,refs);
      if(Object.values(refs).some(a=>a.length>1000000))fail('MEMORY_ERASE_LIMIT','删除范围超过本版本一次作业上限');
    }
    fail('MEMORY_ERASE_LIMIT','删除依赖闭包未在有限次数内收敛');
  }
  function relationIdentity(t,cards,state,includeRevoked=false){
    const ids=new Set(cards.flatMap(c=>Object.keys(c.ccms?.evidence??{})));
    if(includeRevoked)for(const id of state.evidenceIds)ids.add(id);
    return {roleId:t.roleId,evidenceIds:ids};
  }
  function socialIdentity(t,cards,state,includeRevoked=false){
    const evidence={};
    for(const card of cards)for(const [id,e]of Object.entries(card.ccms?.evidence??{})){
      if(evidence[id]&&socialHash(evidence[id])!==socialHash(e))fail('MEMORY_ERASE_CONFLICT','来源版本在受控主卡间不一致');evidence[id]=e;
    }
    return {roleId:t.roleId,evidence,revokedEvidenceIds:new Set(includeRevoked?state.evidenceIds:[])};
  }
  function relationshipClosure(targets,cards,state,selection,cleanupRevoked){
    let refs=collectClosure(cards,selection),effects=[];
    for(let pass=0;pass<100;pass++){
      const before=json(refs);effects=[];
      for(const t of targets.filter(t=>t.format==='affection-json')){
        const value=readJson(t.file);validateAffectionErasureState(value,relationIdentity(t,cards,state,cleanupRevoked));
        const e=collectAffectionErasureEffects(value,refs);
        refs.operationIds=sorted([...refs.operationIds,...e.operationIds]);refs.sourceIds=sorted([...refs.sourceIds,...e.sourceIds]);
        if(e.users.length)effects.push({target:t.id,users:e.users,retainedHistoricalAggregates:true,currentProjection:'review_required-for-affected-users'});
      }
      for(const t of targets.filter(t=>t.format==='social-jsonl')){
        const doc=decodeSocialDocument(fs.readFileSync(t.file,'utf8'),t.socialKind,socialIdentity(t,cards,state,cleanupRevoked)),e=socialEffects(doc,refs);
        refs.operationIds=sorted([...refs.operationIds,...e.operationIds]);refs.sourceIds=sorted([...refs.sourceIds,...e.sourceIds]);
      }
      refs=collectClosure(cards,refs);
      if(json(refs)===before)return {refs,relationshipEffects:effects};
    }
    fail('MEMORY_ERASE_LIMIT','关系删除依赖闭包未在有限次数内收敛');
  }
  function preview(context,{memoryIds=[],evidenceIds=[],cleanupRevoked=false}={}) {
    allow(context,{action:'preview-erasure',memoryIds,evidenceIds,cleanupRevoked});
    if(typeof cleanupRevoked!=='boolean')fail('MEMORY_ERASE_SCOPE','已撤回来源清理必须显式选择');
    if(!Array.isArray(memoryIds)||!Array.isArray(evidenceIds)||[...memoryIds,...evidenceIds].some(x=>typeof x!=='string'||!x||x.length>256)||!memoryIds.length&&!evidenceIds.length)fail('MEMORY_ERASE_SCOPE','请选择精确记忆或证据 ID');
    return withLocks(()=>{
      const state=readMemoryRevocations(paths);if(state.pendingJobId)fail('MEMORY_ERASING','已有未完成删除作业');
      const card=loadMemoryCard(paths);if(!card)fail('MEMORY_ERASE_SCOPE','不存在可删除的记忆卡');
      const cards=[card,...groups.slice(1).map(g=>{const c=loadMemoryCard(g.paths);if(!c)fail('MEMORY_ERASE_SCOPE','登记快照缺少主卡');return c;})];
      const known=new Set(cards.flatMap(c=>[...c.records,...(c.history??[])].map(r=>r.id)));
      for(const g of groups)scanJsonLines(g.paths.fullJsonl,r=>known.add(r.id));
      if(memoryIds.some(id=>!known.has(id))||evidenceIds.some(id=>!Object.hasOwn(card.ccms?.evidence??{},id)&&!(cleanupRevoked&&state.evidenceIds.includes(id))))fail('MEMORY_ERASE_SCOPE','删除对象不存在或已变化；旧来源必须属于本角色独立删除屏障');
      const targets=inventory(),{refs,relationshipEffects}=relationshipClosure(targets,cards,state,{memoryIds:sorted(memoryIds),evidenceIds:sorted(evidenceIds)},cleanupRevoked);
      const id='erase-'+crypto.randomUUID(),at=new Date(now()).toISOString();
      const plan={id,at,epoch:state.epoch,barrierToken:state.token,cardStamp:diskStamp(paths),refs,inventory:serialInventory(targets),wholeFiles:targets.filter(t=>t.format==='clear'||t.format==='purpose-json'||t.format==='backup-marker'||t.key==='inbox').map(t=>t.id),unmanagedCopies:[...unmanagedCopies],...(relationshipEffects.length?{relationshipEffects}:{}),...(cleanupRevoked?{cleanupRevoked:true}:{})};
      const digest=sha(json(plan));plans.set(id,{...plan,digest});
      // No original body is returned or written to the deletion audit.
      return structuredClone({...plan,digest});
    });
  }
  function stageDir(job){return checkedFile(root,path.join(root,'.erasure-stage-'+job.id));}
  function stageFile(job,target){return checkedFile(root,path.join(stageDir(job),target.id+'.data'));}
  function makeStages(job,targets) {
    const sets=referenceSets(job.refs),summaries={};
    // Before ready is durable no target was changed, so failed staging may be rebuilt.
    for(const t of targets){const file=stageFile(job,t);if(fs.existsSync(file))fs.unlinkSync(file);}
    for(const g of groups) {
      const raw=readJson(g.paths.json);validateMemoryStructure(raw);
      const card=normalizeCard(eraseCardReferences(raw,job.refs));card.updatedAt=job.at;
      const stats=createEmptyFullStats(Date.parse(job.at)),kept=[];let markdownBytes=0;
      const archive=targets.find(t=>t.group===g.id&&t.key==='fullJsonl');
      writePrepared(stageFile(job,archive),write=>scanJsonLines(g.paths.fullJsonl,(record,bytes)=>{
        if(referencesErased(record,sets))return;
        const line=Buffer.concat([bytes,Buffer.from('\n')]);write(line);stats.records++;stats.bytes+=line.length;stats.chars+=String(record.text??'').length;
        const section=record.platform==='pet'?'pet':record.tags?.includes('owner')?'owner':['qq','bili'].includes(record.platform)?record.platform:'other';stats.counts[section]=(stats.counts[section]??0)+1;
        markdownBytes+=line.length;if(markdownBytes<=cfg.fullMarkdownMaxBytes)kept.push(record);else kept.length=0;
      }));
      card._storage={version:1,generation:(raw._storage?.generation??0)+1,transactionId:job.id,deletionEpoch:job.epoch};
      validateMemoryStructure(card);const body=json(card),witness={version:1,...card._storage,cardHash:sha(body),archiveBytes:stats.bytes};
      const contents={json:body,commit:json(witness),markdown:renderMemoryCard(card,{config:cfg,full:true,now:Date.parse(job.at)})+'\n',
        promptQq:renderMemoryCard(card,{config:cfg,platform:'qq',maxChars:cfg.injectMaxChars.qq,now:Date.parse(job.at)})+'\n',
        promptBili:renderMemoryCard(card,{config:cfg,platform:'bili',maxChars:cfg.injectMaxChars.bili,now:Date.parse(job.at)})+'\n',fullStats:json(stats),
        fullMarkdown:markdownBytes>cfg.fullMarkdownMaxBytes?'# 全量记忆档案\n\n档案超过导出阈值；请使用当前版本检索。\n':renderFullMemoryCard(kept,{now:Date.parse(job.at)})+'\n',inbox:'',
        revocations:json({...readMemoryRevocations(paths),token:undefined,pendingJobId:null})};
      for(const t of targets.filter(t=>t.group===g.id&&t.key!=='fullJsonl')) {
        let bytes=contents[t.key];
        if(t.key==='fullJson'){const old=readJson(t.file);bytes=json(Array.isArray(old)?old.filter(r=>!referencesErased(r,sets)):eraseStructuredReferences(old,job.refs));}
        if(bytes===undefined)fail('MEMORY_ERASE_FORMAT','未实现的受控文件格式');writePrepared(stageFile(job,t),write=>write(bytes));
      }
      summaries[g.id]={records:card.records.length,history:card.history.length,archive:stats.records};
    }
    for(const t of targets.filter(t=>!t.group))writePrepared(stageFile(job,t),write=>{
      if(t.format==='clear')return;
      if(t.format==='backup-marker'){validateBackupArtifact(t.file,readJson(t.file));write(json(makeBackupMarker(t.file,t.backupKind,job)));return;}
      if(t.format==='affection-json'){
        const cards=groups.map(g=>readJson(g.paths.json)),state=readMemoryRevocations(paths);
        const cleaned=eraseAffectionReferences(readJson(t.file),job.refs,{epoch:job.epoch,identity:relationIdentity(t,cards,state,true)});
        write(json(cleaned.value));return;
      }
      if(t.format==='social-jsonl'){
        const cards=groups.map(g=>readJson(g.paths.json)),state=readMemoryRevocations(paths);
        const doc=decodeSocialDocument(fs.readFileSync(t.file,'utf8'),t.socialKind,socialIdentity(t,cards,state,true));
        write(encodeSocialDocument(eraseSocialDocument(doc,job.refs)));return;
      }
      if(t.format==='purpose-json'){if(fs.existsSync(t.file))write(json(erasePurposeReferences(readJson(t.file),job.refs)));return;}
      if(t.format==='json'){if(fs.existsSync(t.file))write(json(eraseStructuredReferences(readJson(t.file),job.refs)));return;}
      scanJsonLines(t.file,(r,bytes)=>{if(!referencesErased(r,sets))write(Buffer.concat([bytes,Buffer.from('\n')]));});
    });
    assertInventory(targets,job.inventory);
    job.prepared=targets.map(t=>({id:t.id,hash:fileHash(stageFile(job,t))}));job.summaries=summaries;job.phase='ready';writeTextAtomic(jobFile,json(job));
    const barrier=readMemoryRevocations(paths);
    writeTextAtomic(revocationPath(paths),json({...barrier,token:undefined,pendingPreparedHash:sha(json(job.prepared))}));
  }
  function publish(job,targets) {
    let barrier=readMemoryRevocations(paths);validateJob(job,barrier,targets);
    // A crash after writing ready but before its independent witness published
    // cannot justify using the unattested images. Original targets are intact:
    // validate them and rebuild the sanitized results instead.
    if(job.phase==='ready'&&!barrier.pendingPreparedHash){assertInventory(targets,job.inventory);job.phase='staging';}
    if(job.phase==='staging')makeStages(job,targets);
    barrier=readMemoryRevocations(paths);
    if(job.phase!=='ready'&&job.phase!=='verified')fail('MEMORY_ERASE_CORRUPT','删除作业阶段无效');
    if(!Array.isArray(job.prepared)||job.prepared.length!==targets.length)fail('MEMORY_ERASE_CORRUPT','删除暂存清单不完整');
    if(sha(json(job.prepared))!==barrier.pendingPreparedHash)fail('MEMORY_ERASE_CORRUPT','删除暂存清单与独立屏障不一致');
    for(let i=0;i<targets.length;i++) {
      const t=targets[i],prepared=job.prepared[i];checkedFile(t.root,t.file);
      if(prepared.id!==t.id||!/^[a-f0-9]{64}$/.test(prepared.hash)||fileHash(stageFile(job,t))!==prepared.hash)fail('MEMORY_ERASE_CORRUPT','删除暂存文件校验失败，保留现场');
    }
    // Also detect cooperating writers that committed between a failed attempt
    // and this retry. Never overwrite their unrelated new data with old stages.
    for(let i=0;i<targets.length;i++){const hash=fileHash(targets[i].file);if(hash!==job.inventory[i].hash&&hash!==job.prepared[i].hash)fail('MEMORY_ERASE_CONFLICT','副本出现新的写入，保留新数据并停止旧作业覆盖');}
    for(let i=0;i<targets.length;i++){const t=targets[i];checkedFile(t.root,t.file);if(fileHash(t.file)!==job.prepared[i].hash)publishPrepared(stageFile(job,t),t.file,job.id.slice('erase-'.length));}
    for(let i=0;i<targets.length;i++)if(fileHash(targets[i].file)!==job.prepared[i].hash)fail('MEMORY_ERASE_VERIFY','删除后文件核验失败');
    job.phase='verified';writeTextAtomic(jobFile,json(job));
    const state=readMemoryRevocations(paths);if(state.pendingJobId!==job.id||state.epoch!==job.epoch)fail('MEMORY_ERASE_CONFLICT','删除屏障与作业不一致');
    writeTextAtomic(revocationPath(paths),json({...state,token:undefined,pendingJobId:null,lastRequestHash:state.pendingRequestHash,lastPreparedHash:state.pendingPreparedHash,pendingRequestHash:undefined,pendingPreparedHash:undefined}));
    job.phase='completed';writeTextAtomic(jobFile,json(job));
    cleanup(job,targets);return result(job,targets);
  }
  function cleanup(job,targets) {
    for(const t of targets){const f=stageFile(job,t);try{fs.unlinkSync(f);}catch(error){if(error.code!=='ENOENT')throw error;}}
    const directory=stageDir(job);
    if(fs.existsSync(directory))for(const entry of fs.readdirSync(directory,{withFileTypes:true})) {
      if(!entry.isFile()||!/^[a-zA-Z0-9_-]+\.data\.erase-[a-f0-9-]{36}\.tmp$/.test(entry.name))fail('MEMORY_ERASE_UNSETTLED','删除暂存目录仍含未知文件，未报告清理完成');
      fs.unlinkSync(checkedFile(root,path.join(directory,entry.name)));
    }
    for(let i=0;i<targets.length;i++) {
      const t=targets[i],prefix=path.basename(t.file)+'.erase-';
      for(const name of fs.readdirSync(path.dirname(t.file))) {
        if(!name.startsWith(prefix)||! /^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length)))continue;
        const file=checkedFile(t.root,path.join(path.dirname(t.file),name));
        // A previously discovered orphan is itself a sealed clear target. Its
        // empty result was verified above; it is not the parent's new image.
        if(targets.some(row=>path.resolve(row.file).toLowerCase()===path.resolve(file).toLowerCase()))continue;
        if(name!==prefix+job.id.slice('erase-'.length)+'.tmp'&&fileHash(file)!==job.prepared[i].hash)fail('MEMORY_ERASE_UNSETTLED','旧发布临时体与已核验清理结果不一致，保留现场');
        fs.unlinkSync(file);
      }
    }
    try{fs.rmdirSync(stageDir(job));}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  function result(job,targets) {return {jobId:job.id,epoch:job.epoch,status:'completed',currentUseStopped:true,onlineCleared:true,derivedCleared:true,
    controlledBackupsCleared:targets.some(t=>t.category==='backup')?true:'none-registered',unmanagedCopies:job.unmanagedCopies,
    completeWithinDeclaredInventory:true,physicalMediaWipe:false,summary:job.summaries,...(job.relationshipEffects?{relationshipEffects:job.relationshipEffects}:{}),...(job.cleanupRevoked?{cleanupRevoked:true}:{})};}
  function execute(context,{planId,digest}={}) {
    const plan=plans.get(planId);if(!plan||plan.digest!==digest)fail('MEMORY_ERASE_PLAN','删除预览不存在或已过期，请重新预览');
    allow(context,{action:'execute-erasure',plan:structuredClone(plan)});
    return withLocks(()=>{
      const state=readMemoryRevocations(paths);if(state.pendingJobId)fail('MEMORY_ERASING','已有未完成删除作业');
      const targets=inventory();assertInventory(targets,plan.inventory);
      if(state.token!==plan.barrierToken||state.epoch!==plan.epoch||diskStamp(paths)!==plan.cardStamp)fail('MEMORY_ERASE_CONFLICT','记忆或删除约束已改变');
      const job={version:1,id:plan.id,epoch:state.epoch+1,at:plan.at,phase:'staging',refs:plan.refs,inventory:plan.inventory,unmanagedCopies:plan.unmanagedCopies,...(plan.relationshipEffects?{relationshipEffects:plan.relationshipEffects}:{}),...(plan.cleanupRevoked?{cleanupRevoked:true}:{})};
      writeTextAtomic(jobFile,json(job));
      const next={version:1,epoch:job.epoch,pendingJobId:job.id,pendingRequestHash:requestDigest(job),evidenceIds:sorted([...state.evidenceIds,...job.refs.evidenceIds]),memoryIds:sorted([...state.memoryIds,...job.refs.memoryIds]),operationIds:sorted([...state.operationIds,...job.refs.operationIds]),sourceIds:sorted([...state.sourceIds,...job.refs.sourceIds])};
      writeTextAtomic(revocationPath(paths),json(next));plans.delete(planId);
      return publish(job,targets);
    });
  }
  function resume(context) {
    allow(context,{action:'resume-erasure'});
    return withLocks(()=>{
      const job=readJson(jobFile),state=readMemoryRevocations(paths),targets=inventory(job.id,job.inventory);
      validateJob(job,state,targets);
      if(state.epoch!==job.epoch)fail('MEMORY_ERASE_CONFLICT','删除作业代际已失效');
      if(state.pendingJobId===null&&['completed','verified'].includes(job.phase)) {
        if(sha(json(job.prepared))!==state.lastPreparedHash)fail('MEMORY_ERASE_CORRUPT','删除收据校验失败');
        if(!Array.isArray(job.prepared)||targets.some((t,i)=>job.prepared[i]?.id!==t.id||fileHash(t.file)!==job.prepared[i]?.hash))fail('MEMORY_ERASE_VERIFY','完成删除后的数据已变化，不能重复覆盖');
        job.phase='completed';writeTextAtomic(jobFile,json(job));cleanup(job,targets);return result(job,targets);
      }
      if(state.pendingJobId!==job.id)fail('MEMORY_ERASE_CONFLICT','没有对应待恢复删除');
      if(job.phase==='staging')assertInventory(targets,job.inventory);
      return publish(job,targets);
    });
  }
  return {preview,execute,resume,status:()=>{const s=readMemoryRevocations(paths);return {epoch:s.epoch,pendingJobId:s.pendingJobId,available:s.pendingJobId===null};}};
}
