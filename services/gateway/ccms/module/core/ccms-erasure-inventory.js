/** Finite, read-only host inventory. Paths/registrations come from trusted host
 * composition. It does not discover arbitrary user disks or promise that no
 * unregistered export exists. No imported module starts a service. */
import {backupArtifactId,backupKind,validateBackupArtifact,isBackupMarker,BACKUP_LOCK,backupLockHeld} from './ccms-backup-artifacts.js';
import fs from 'node:fs';
import path from 'node:path';
import {resolveMemoryCardPaths} from './memory-card.js';
import {validateMemoryStructure,verifyCommit} from './memory-storage.js';
import {checkedFile,fileHash,sha} from './memory-erasure-files.js';
import {requireCcms} from './ccms-contract.js';
import {readMemoryRevocations} from './memory-revocation.js';
import {loadBudgetState} from './budget-state.js';
import {validateBudgetErasureMetadata,validatePetHostErasureMetadata,validatePurposeErasureState,validateDerivedErasureState} from './ccms-erasure-codecs.js';
import {validateAffectionErasureState} from './ccms-affection-erasure.js';
import {decodeSocialDocument,validateSocialCursor,socialHash} from './ccms-social-erasure.js';

export const ERASURE_HOST_RECEIPT='memory-erasure-host-manifest.json';
export const ERASURE_EXTERNAL_KINDS=Object.freeze(['sessions','externalBackups','language','logs','messageDatabases','otherCopies']);
const need=(x,m)=>requireCcms(x,'CCMS_INVENTORY_INVALID',m);
const canon=p=>path.resolve(p).toLowerCase();
const json=x=>JSON.stringify(x);
const safe=p=>checkedFile(path.dirname(path.resolve(p)),path.resolve(p));
const coreNames=new Set(['memory-card.json','memory-card.md','memory-card-prompt-qq.md','memory-card-prompt-bili.md',
  'memory-card-full.jsonl','memory-card-full-stats.json','memory-card-full.md','memory-card-full.json','memory-inbox.jsonl','memory-inbox.jsonl.1',
  'memory-card-commit.json','memory-erasure-barrier.json','memory-erasure-job.json',ERASURE_HOST_RECEIPT]);
const rootProtected=new Set(['persona.md','character.json']);
const petHeader=new Set(['version','characterId','messages','lastUserAt','lastProactiveAt','lastAssistantAt','updatedAt']);
const petMessage=new Set(['id','role','text','at','modality','proactive','ccms']);
const petProvenance=new Set(['version','continuityStamp','revisionIds','evidenceIds','sourceEvidenceId','behaviorStamp']);
const strings=v=>Array.isArray(v)&&v.length<=100&&new Set(v).size===v.length&&v.every(x=>typeof x==='string'&&x&&x.length<=256);

/** Strict schema makes the existing JSON array eraser remove the entire
 * message, not merely its ccms object. Audio and source-less rows stay blocked. */
export function validatePetErasureHistory(value,{roleId,evidenceIds,revisionIds}){
  need(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>petHeader.has(k)),'Unknown pet history schema');
  need(value.version===1&&value.characterId===roleId&&Array.isArray(value.messages)&&value.messages.length<=500,'Pet history role/format mismatch');
  for(const m of value.messages){
    need(m&&typeof m==='object'&&!Array.isArray(m)&&Object.keys(m).every(k=>petMessage.has(k)),'Pet row has unsupported fields/audio');
    need(typeof m.id==='string'&&m.id&&['user','assistant'].includes(m.role)&&typeof m.text==='string'&&m.text.length<=12000,'Invalid pet message');
    const c=m.ccms;need(c&&c.version===1&&Object.keys(c).every(k=>petProvenance.has(k)),'Source-less/unknown pet provenance');
    need(!Object.hasOwn(c,'behaviorStamp')||(typeof c.behaviorStamp==='string'&&/^growth-behavior-v1:[a-f0-9]{64}$/.test(c.behaviorStamp)),'Invalid pet behavior version');
    need(strings(c.revisionIds)&&strings(c.evidenceIds),'Invalid pet source references');
    need(c.sourceEvidenceId==null||(typeof c.sourceEvidenceId==='string'&&c.sourceEvidenceId.length<=256),'Invalid pet source evidence');
    const es=[...c.evidenceIds,...(c.sourceEvidenceId?[c.sourceEvidenceId]:[])];
    need(es.length+c.revisionIds.length>0,'Pet row has no traceable source');
    need(es.every(id=>evidenceIds.has(id))&&c.revisionIds.every(id=>revisionIds.has(id)),'Pet source is not present in the registered memory lineage');
  }
  return true;
}

export function createErasureInventory({surfcoreDir,qqStateDir,registrations,includeRuntimeLogs=false,backupArtifactIds=[],maxEntries=2000,maxDepth=8,maxJsonBytes=32*1024*1024,readSessionProof}={}){
  for(const p of [surfcoreDir,qqStateDir])need(typeof p==='string'&&path.isAbsolute(p),'Trusted absolute storage root required');
  need(registrations&&typeof registrations==='object','External storage registry required');
  need(typeof includeRuntimeLogs==='boolean','Runtime log erasure requires an explicit boolean scope');
  need(readSessionProof===undefined||typeof readSessionProof==='function','Session proof requires trusted local wiring');
  need(Number.isSafeInteger(maxEntries)&&maxEntries>=1&&maxEntries<=10000&&Number.isSafeInteger(maxDepth)&&maxDepth>=1&&maxDepth<=12,'Invalid inventory limits');
  need(Array.isArray(backupArtifactIds)&&backupArtifactIds.length<=2000&&new Set(backupArtifactIds).size===backupArtifactIds.length&&backupArtifactIds.every(id=>/^backup-[a-f0-9]{24}$/.test(id)),'Invalid exact backup selection');
  const selectedBackups=new Set(backupArtifactIds);
  const base=path.resolve(surfcoreDir),qq=path.resolve(qqStateDir);
  return Object.freeze({
    discover({role,mode='preview',cleanupRevoked=false}={}){
      need(typeof cleanupRevoked==='boolean','Revoked-source cleanup must be an explicit boolean');
      need(role&&typeof role.id==='string'&&role.id&&path.basename(role.id)===role.id&&Number.isSafeInteger(role.epoch)&&role.epoch>=0,'Invalid captured role');
      const roleDir=path.join(base,'characters',role.id);
      need(canon(role.dir)===canon(roleDir)&&['preview','resume'].includes(mode),'Role path/mode differs from trusted registry');
      safe(roleDir);safe(qq);const memory=path.join(roleDir,'memory');
      const managedSnapshots=[],managedFiles=[],blockers=[],proofs=[],observed=[],external=[],backupArtifacts=[];
      const evidenceIds=new Set(),revisionIds=new Set(),socialEvidence={};let entries=0;
      function block(kind,file,reason){blockers.push({id:'blocked-'+sha(kind+'|'+path.resolve(file)+'|'+reason).slice(0,20),kind,location:path.resolve(file),reason,status:'not-cleared'});}
      function stat(file){try{safe(file);return fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}}
      function small(file){const s=stat(file);need(s?.isFile()&&s.size<=maxJsonBytes,'Missing/oversized structured metadata');return JSON.parse(fs.readFileSync(file,'utf8'));}
      function protect(file){const s=stat(file);if(s){need(s.isFile(),'Protected metadata is not a file');proofs.push({file:path.resolve(file),hash:fileHash(file)});}}
      function typedProtect(file,kind,validate,liveBudgetHeartbeat=false){try{
        const value=small(file);validate(value);
        if(liveBudgetHeartbeat){
          // This exact metadata schema is validated above, including heartbeat
          // types and the actual budget backend. The three lifecycle fields
          // contain no source body and do not authorize erasure. Keep accounting,
          // owner/pid, revisions, receipts and every other field bound. Never
          // apply this semantic proof to memory/log targets or arbitrary files.
          const view=structuredClone(value);
          if(view._budget?.heartbeat)for(const key of ['at','atUTC','revoked'])delete view._budget.heartbeat[key];
          proofs.push({file:path.resolve(file),kind:'budget-state-live-heartbeat-v1',hash:sha(json(view))});
        }else protect(file);
      }catch(error){block(kind,file,'metadata requires review: '+String(error.message).slice(0,160));}}
      function emptyProjection(file,kind){const s=stat(file);if(s?.isFile()&&s.size===0)protect(file);else unsupported(file,kind);}
      function list(dir){
        const s=stat(dir);if(!s){observed.push({path:path.resolve(dir),exists:false});return [];}
        need(s.isDirectory(),'Expected storage directory');const rows=fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name));
        entries+=rows.length;need(entries<=maxEntries,'Inventory entry limit exceeded');return rows;
      }
      function unsupported(file,kind,depth=0){
        const s=stat(file);if(!s){observed.push({path:path.resolve(file),exists:false});return;}
        if(s.isFile()){block(kind,file,'registered storage needs a dedicated erasure adapter');return;}
        need(s.isDirectory()&&depth<maxDepth,'Inventory depth/type limit exceeded');
        for(const e of list(file))unsupported(path.join(file,e.name),kind,depth+1);
      }
      function scanBackups(){
        const dir=path.join(base,'backups'),found=new Set();
        for(const entry of list(dir)){
          const file=path.join(dir,entry.name);
          if(entry.name===BACKUP_LOCK&&backupLockHeld(dir))continue;
          const temporary=/^(.*)\.erase-[a-f0-9-]{36}\.tmp$/.exec(entry.name);
          if(temporary&&backupKind(temporary[1])&&stat(path.join(dir,temporary[1]))?.isFile()&&selectedBackups.has(backupArtifactId(path.join(dir,temporary[1]))))continue;
          try{
            need(entry.isFile(),'Unknown backup directory/type');
            const id=backupArtifactId(file),value=small(file),kind=validateBackupArtifact(file,value),erased=isBackupMarker(value);found.add(id);
            backupArtifacts.push({id,name:entry.name,kind,status:erased?'erased':'available',wholeSharedArtifact:true});
            if(selectedBackups.has(id))managedFiles.push({id,root:dir,file,format:'backup-marker',category:'backup',backupKind:kind});
            else if(erased)protect(file);
            else block('backup-scope',file,'整份共享备份尚未获准清除：'+id);
          }catch(error){block('legacy-backups',file,'备份须人工核验：'+String(error.message).slice(0,160));}
        }
        for(const id of selectedBackups)if(!found.has(id))block('backup-scope',dir,'选择的备份不存在或结构未核验：'+id);
      }
      function memoryBundle(root,id){
        const p=resolveMemoryCardPaths(root),raw=small(p.json);validateMemoryStructure(raw);
        need(raw.ccms?.roleId===role.id,'Memory bundle has no verified matching CCMS role');
        if(mode==='preview')verifyCommit(p,fs.readFileSync(p.json),raw);
        for(const [eid,e] of Object.entries(raw.ccms.evidence)){evidenceIds.add(eid);need(!socialEvidence[eid]||socialHash(socialEvidence[eid])===socialHash(e),'Source version differs across registered cards');socialEvidence[eid]=e;}
        for(const r of [...raw.records,...(raw.history??[])])revisionIds.add(r.id);
        for(const e of list(root)){
          const name=e.name,file=path.join(root,name);safe(file);
          if(coreNames.has(name)){need(e.isFile(),'Core memory path is not a file');continue;}
          if(/^memory-card-full\.json\.legacy[-.]/.test(name)&&e.isFile())continue;
          if(/^memory-(?:card|inbox).*\.(?:\d+\.[a-f0-9-]{36}|erase-[a-f0-9-]{36})\.tmp$/.test(name)&&e.isFile())continue;
          // These paths remain under the core coordinator's sealed recovery
          // checks; they are not independently deleted by this inventory.
          if(/^\.erasure-stage-erase-[a-f0-9-]{36}$/.test(name)&&e.isDirectory())continue;
          block('memory-extra',file,'unregistered memory copy or unfinished non-erasure writer');
        }
        if(id)managedSnapshots.push({id,root:path.resolve(root)});
      }
      try{
        const metadata=small(path.join(roleDir,'character.json'));
        need(metadata.id===role.id,'Character manifest does not identify the captured role');protect(path.join(roleDir,'character.json'));protect(path.join(roleDir,'persona.md'));
        memoryBundle(memory,null);
        if(mode==='resume'){
          // During forward recovery the card may already be clean while the
          // pet target is not yet published. The retained deletion constraint
          // supplies those exact obsolete IDs for validation, not for recall.
          const revoked=readMemoryRevocations(resolveMemoryCardPaths(memory));
          for(const id of revoked.evidenceIds)evidenceIds.add(id);
          for(const id of revoked.memoryIds)revisionIds.add(id);
        }
        const purposeFiles=[],derivedFiles=[],affectionFiles=[],socialFiles=[];
        const socialKinds={'memories-members.jsonl':'member','memories-relations.jsonl':'relation','memories-culture.jsonl':'culture','memories-lessons.jsonl':'lesson'};
        const socialDirs={raw:{kind:'raw',pattern:/^\d{4}-\d{2}-\d{2}-\d{1,20}\.jsonl$/},observe:{kind:'observe',pattern:/^\d{4}-\d{2}-\d{2}\.jsonl$/},'lang-corpus-qqdb':{kind:'fragments',pattern:/^fragments-\d{4}-\d{2}-\d{2}\.jsonl$/}};
        for(const entry of list(roleDir))if(!rootProtected.has(entry.name)&&!['memory','snapshots'].includes(entry.name)){
          if(entry.name==='purpose-outreach.json'&&entry.isFile())purposeFiles.push(path.join(roleDir,entry.name));
          else if(entry.name==='social'&&entry.isDirectory()){
            const social=path.join(roleDir,'social'),target=path.join(social,'ccms-derived-views.json');
            for(const item of list(social)){
              const file=path.join(social,item.name);
              if(item.name==='ccms-derived-views.json'&&item.isFile())derivedFiles.push(file);
              else if(item.name==='affection.json'&&item.isFile())affectionFiles.push(file);
              else if(socialKinds[item.name]&&item.isFile())socialFiles.push({file,kind:socialKinds[item.name]});
              else if(['cursor.json','qqdb-cursor.json'].includes(item.name)&&item.isFile())typedProtect(file,'social-cursor',v=>validateSocialCursor(v,item.name==='cursor.json'?'cursor':'qqdb',role.id));
              else if(socialDirs[item.name]&&item.isDirectory()){
                const descriptor=socialDirs[item.name];
                for(const child of list(file)){
                  const childFile=path.join(file,child.name),temporary=/^(.*)\.erase-[a-f0-9-]{36}\.tmp$/.exec(child.name);
                  if(child.isFile()&&descriptor.pattern.test(child.name))socialFiles.push({file:childFile,kind:descriptor.kind});
                  else if(child.isFile()&&temporary&&descriptor.pattern.test(temporary[1])&&stat(path.join(file,temporary[1]))?.isFile())continue;
                  else unsupported(childFile,'role-social');
                }
              }
              else if(item.isFile()&&/^memories-(members|relations|culture|lessons)\.jsonl\.erase-[a-f0-9-]{36}\.tmp$/.test(item.name)&&stat(file.replace(/\.erase-[a-f0-9-]{36}\.tmp$/,''))?.isFile())continue;
              else if(item.isFile()&&/^affection\.json\.erase-[a-f0-9-]{36}\.tmp$/.test(item.name)&&stat(path.join(social,'affection.json'))?.isFile())continue;
              else if(item.isFile()&&/^ccms-derived-views\.json\.erase-[a-f0-9-]{36}\.tmp$/.test(item.name)&&stat(target)?.isFile())continue;
              else unsupported(file,'role-derived');
            }
          }
          else unsupported(path.join(roleDir,entry.name),'role-derived');
        }
        for(const slot of list(path.join(roleDir,'snapshots'))){
          const dir=path.join(roleDir,'snapshots',slot.name);safe(dir);
          if(!slot.isDirectory()||/\.(?:tmp|old)-/.test(slot.name)){block('snapshot',dir,'unsettled or unknown role snapshot');continue;}
          try{
            const m=small(path.join(dir,'snapshot.json'));need(m.characterId===role.id&&m.slot===slot.name,'Snapshot ownership/slot mismatch');
            protect(path.join(dir,'snapshot.json'));protect(path.join(dir,'character.json'));protect(path.join(dir,'persona.md'));
            memoryBundle(path.join(dir,'memory'),'snapshot-'+sha(slot.name).slice(0,24));
            for(const e of list(dir))if(!['snapshot.json','character.json','persona.md','memory'].includes(e.name))unsupported(path.join(dir,e.name),'snapshot-derived');
          }catch(error){block('snapshot',dir,'snapshot cannot be verified: '+String(error.message).slice(0,160));}
        }
        for(const file of purposeFiles){
          try{validatePurposeErasureState(small(file),{evidenceIds,revisionIds});
            managedFiles.push({id:'purpose-'+sha(role.id).slice(0,24),root:roleDir,file,format:'purpose-json',category:'derived'});
          }catch(error){block('role-purpose',file,'purpose requires review: '+String(error.message).slice(0,160));}
        }
        for(const file of derivedFiles){
          try{validateDerivedErasureState(small(file),{roleId:role.id,evidenceIds,revisionIds});
            managedFiles.push({id:'derived-views-'+sha(role.id).slice(0,24),root:roleDir,file,format:'json',category:'derived'});
          }catch(error){block('role-derived',file,'derived views require review: '+String(error.message).slice(0,160));}
        }
        const affectionEvidenceIds=new Set(evidenceIds);
        if(mode==='resume'||cleanupRevoked)for(const id of readMemoryRevocations(resolveMemoryCardPaths(memory)).evidenceIds)affectionEvidenceIds.add(id);
        for(const file of affectionFiles){
          try{validateAffectionErasureState(small(file),{roleId:role.id,evidenceIds:affectionEvidenceIds});
            managedFiles.push({id:'affection-'+sha(role.id).slice(0,24),root:roleDir,file,format:'affection-json',category:'derived',roleId:role.id});
          }catch(error){block('role-affection',file,'relationship data requires review: '+String(error.message).slice(0,160));}
        }
        const socialRevoked=new Set(mode==='resume'||cleanupRevoked?readMemoryRevocations(resolveMemoryCardPaths(memory)).evidenceIds:[]);
        for(const {file,kind}of socialFiles){
          try{
            need(stat(file)?.isFile()&&stat(file).size<=maxJsonBytes,'Missing/oversized social file');
            decodeSocialDocument(fs.readFileSync(file,'utf8'),kind,{roleId:role.id,evidence:socialEvidence,revokedEvidenceIds:socialRevoked});
            managedFiles.push({id:'social-'+sha(role.id+'|'+path.relative(roleDir,file)).slice(0,24),root:roleDir,file,format:'social-jsonl',category:'derived',roleId:role.id,socialKind:kind});
          }catch(error){block('role-social',file,'complete source proof required: '+String(error.message).slice(0,160));}
        }
        // Shared/legacy copies are not silently attributed to the active role.
        scanBackups();
        for(const name of ['memory','bili']){
          if(name!=='memory'){unsupported(path.join(base,name),'legacy-'+name);continue;}
          for(const e of list(path.join(base,name))){const file=path.join(base,name,e.name);
            if(e.name==='alignment-for-bili.md'&&e.isFile())emptyProjection(file,'legacy-memory');else unsupported(file,'legacy-memory');}
        }
        const globalKnown=new Set(['characters','memory','backups','bili','pet']);
        const globalConfig=new Set(['config.json','bili.config.json','alignments.json','align-candidates.json','extensions.json']);
        for(const entry of list(base)){
          if(globalKnown.has(entry.name))continue;
          const file=path.join(base,entry.name);
          if(globalConfig.has(entry.name)&&entry.isFile())protect(file);
          else if(includeRuntimeLogs&&['plugin.log','plugin.log.1'].includes(entry.name)&&entry.isFile())
            // Shared across roles/platforms: this is whole-file deletion,
            // never a claim that log lines have source/revision provenance.
            managedFiles.push({id:entry.name==='plugin.log'?'runtime-log-plugin':'runtime-log-plugin-rotated',root:base,file,format:'clear',category:'derived'});
          else if(['token-budget.json','token-usage-state.json','token-usage-daily.json'].includes(entry.name)&&entry.isFile())
            typedProtect(file,'budget-content',v=>{validateBudgetErasureMetadata(entry.name,v);if(entry.name==='token-usage-state.json')loadBudgetState(base);},entry.name==='token-usage-state.json');
          else unsupported(file,'surfcore-global');
        }
        for(const e of list(qq)){const file=path.join(qq,e.name);if(e.name==='alignment-brief.md'&&e.isFile())emptyProjection(file,'qq-state');else unsupported(file,'qq-state');}
        const pet=path.join(base,'pet'),chat=path.join(pet,'chat'),safeRole=role.id.replace(/[^a-zA-Z0-9_-]/g,'')||'default';
        for(const e of list(pet)){
          if(['host-token','focus.json'].includes(e.name)){protect(path.join(pet,e.name));continue;}
          if(e.name==='host.json'&&e.isFile()){typedProtect(path.join(pet,e.name),'pet-host',validatePetHostErasureMetadata);continue;}
          if(e.name!=='chat')unsupported(path.join(pet,e.name),'pet-derived');
        }
        for(const e of list(chat)){
          const file=path.join(chat,e.name);safe(file);
          // The coordinator owns publication-temp compatibility/recovery for
          // this exact managed target, not arbitrary similarly named files.
          const targetName=`history-${safeRole}.json`;
          if(e.isFile()&&new RegExp('^'+targetName.replaceAll('.','\\.')+'\\.erase-[a-f0-9-]{36}\\.tmp$').test(e.name))continue;
          if(!e.isFile()||!/^history-[a-zA-Z0-9_-]+\.json$/.test(e.name)){block('pet-history',file,'unknown pet history copy');continue;}
          try{
            const h=small(file);
            if(e.name!==targetName&&typeof h.characterId==='string'&&h.characterId&&h.characterId!==role.id){protect(file);continue;}
            validatePetErasureHistory(h,{roleId:role.id,evidenceIds,revisionIds});
            managedFiles.push({id:'pet-history-'+sha(role.id).slice(0,24),root:chat,file,format:'json',category:'derived'});
          }catch(error){block('pet-history',file,'pet history requires review: '+String(error.message).slice(0,160));}
        }
        for(const kind of ERASURE_EXTERNAL_KINDS){
          const registration=registrations[kind];
          if(!registration){block('registry',base,'missing '+kind+' registration');continue;}
          if(registration.notConfigured===true){
            need(typeof registration.reason==='string'&&registration.reason.trim()&&typeof registration.verify==='function','Absent category needs a live host check');
            if(registration.verify({role:{...role}})!==true){block('registry',base,'unverified absence: '+kind);continue;}
            external.push({kind,status:'verified-not-configured',reason:registration.reason});continue;
          }
          if(!Array.isArray(registration.roots)||!registration.roots.length){block('registry',base,'empty '+kind+' registration is not absence proof');continue;}
          for(const item of registration.roots){
            need(item&&typeof item.id==='string'&&item.id&&typeof item.root==='string'&&path.isAbsolute(item.root),'Invalid registered external location');
            external.push({kind,id:item.id,root:path.resolve(item.root),status:'registered'});
            if(kind==='sessions'&&readSessionProof){
              // Only the dedicated offline composition holds this callback. It
              // represents a currently held native root/participant lease; an
              // HTTP object or a one-time empty directory listing is not proof.
              const p=readSessionProof({root:path.resolve(item.root),role:{...role}});
              need(p&&Object.keys(p).sort().join('|')===['kind','rootHash','rootInstance','baseEpoch','controlDigest','jobId'].sort().join('|')&&p.kind==='held-empty-session-v1'&&p.rootHash===sha(canon(fs.realpathSync(item.root)))&&/^[a-f0-9]{32}$/.test(p.rootInstance)&&Number.isSafeInteger(p.baseEpoch)&&p.baseEpoch>=0&&/^[a-f0-9]{64}$/.test(p.controlDigest)&&/^[A-Za-z0-9_-]{1,96}$/.test(p.jobId),'Missing or mismatched held empty-Session proof');
              proofs.push({file:path.resolve(item.root),...p});continue;
            }
            if(!(kind==='externalBackups'&&canon(item.root)===canon(path.join(base,'backups'))))unsupported(item.root,kind);
          }
        }
      }catch(error){block('inventory',roleDir,'inventory incomplete: '+String(error.message).slice(0,180));}
      const sort=xs=>xs.sort((a,b)=>json(a).localeCompare(json(b)));
      sort(managedSnapshots);sort(managedFiles);sort(blockers);sort(proofs);sort(observed);sort(external);
      const topology={version:1,role:{id:role.id,dir:path.resolve(role.dir),epoch:role.epoch},scope:'registered-roots-only',
        base,qq,managedSnapshots,managedFiles,proofs,observed,external,blockers,
        ...(selectedBackups.size?{backupScope:{artifactIds:[...selectedBackups].sort(),semantics:'whole-shared-backup-retirement'}}:{}),
        ...(includeRuntimeLogs?{runtimeLogs:{include:true,scope:'whole shared application logs',names:['plugin.log','plugin.log.1']}}:{})};
      // Core/pet bytes are independently sealed by coordinator.preview. The
      // topology binds extra copies, ownership metadata and absent locations.
      const digest=sha(json(topology));
      return {paths:resolveMemoryCardPaths(memory),managedSnapshots,managedFiles,unmanagedCopies:blockers,
        manifest:topology,digest,complete:blockers.length===0,backupArtifacts:backupArtifacts.sort((a,b)=>a.id.localeCompare(b.id)),
        coverage:{online:'discovered',derived:managedFiles.length?'registered':'none-registered',controlledBackups:managedSnapshots.length||managedFiles.some(x=>x.category==='backup')?'registered':'none-registered',unknownCopies:'outside-registered-scope'}};
    },
  });
}
