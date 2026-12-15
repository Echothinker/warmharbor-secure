/** Pure legacy review: never guesses ownership, writes state, or enables learning. */
import crypto from 'node:crypto';
import {plain,string,instant,requireCcms} from './ccms-contract.js';

const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
const stable=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const digest=value=>crypto.createHash('sha256').update(stable(value)).digest('hex');
export function legacyRevisionFingerprint(record){
  const value=plain(record,'legacy record');
  // refreshInitialState may reorder its set-like tags while leaving the
  // reviewed cognition unchanged. Keep every other field in the fingerprint.
  return digest({...value,...(Array.isArray(value.tags)?{tags:[...new Set(value.tags)].sort()}: {})});
}
export function legacyCreatedAtIsValid(record){
  try{instant(record.createdAt,'legacy createdAt');return true;}catch{return false;}
}

export function dryRunLegacyMigration(rawCard,{roleId}){
  string(roleId,'target role');const raw=plain(rawCard,'memory card');
  requireCcms(Array.isArray(raw.records)&&(!own(raw,'history')||Array.isArray(raw.history)),'CCMS_INVALID','Invalid legacy record arrays');
  const current=raw.records,history=raw.history??[],all=[...current,...history],conflicts=[],entries=[],idMap=[];
  const unknown={subject:0,scope:0,source:0,eventTime:0,legacyCreatedAt:0};
  const idGroups=new Map(),roots=new Map(),titles=new Map();
  for(const r of all){
    plain(r,'legacy row');
    if(typeof r.id==='string'&&r.id){const group=idGroups.get(r.id)??[];group.push(r);idGroups.set(r.id,group);}
    else conflicts.push({kind:'missing_id',ids:[],severity:'blocked'});
  }
  for(const [id,group]of idGroups)if(group.length>1)conflicts.push({kind:'duplicate_id',ids:[id],severity:'blocked'});
  for(const r of current){
    const root=r.rootId||r.id,key=String(r.title??'').trim();
    if(root){const group=roots.get(root)??[];group.push(r.id);roots.set(root,group);}
    if(key){const group=titles.get(key)??[];group.push(r.id);titles.set(key,group);}
  }
  for(const [root,group]of roots)if(group.length>1)conflicts.push({kind:'duplicate_current_root',ids:group,rootId:root,severity:'blocked'});
  for(const group of titles.values())if(group.length>1)conflicts.push({kind:'duplicate_display_title',ids:group,severity:'review'});
  if(current.length>2000)conflicts.push({kind:'current_capacity_exceeded',ids:[],severity:'blocked'});
  for(const [location,rows]of [['current',current],['history',history]])for(const r of rows){
    const id=typeof r.id==='string'?r.id:null,rootId=r.rootId||id,revision=r.revision??1;
    if(r.supersedes){
      const prev=idGroups.get(r.supersedes)?.[0];
      if(!prev||(prev.rootId||prev.id)!==rootId||(prev.revision??1)+1!==revision||prev.supersededBy!==id)
        conflicts.push({kind:'broken_revision_chain',ids:[r.supersedes,id].filter(Boolean),severity:'blocked'});
    }
    if(r.ccms){idMap.push({inputRevisionId:id,rootId,action:'unchanged',outputRevisionId:id});continue;}
    const blockers=[],missing=['subject','scope','source','eventTime'];
    for(const key of missing)unknown[key]++;
    if(!legacyCreatedAtIsValid(r)){missing.push('legacyCreatedAt');unknown.legacyCreatedAt++;blockers.push('legacy_created_at_missing_or_invalid');}
    if(!id)blockers.push('missing_id');
    if(location==='history')blockers.push('history_must_not_reactivate');
    if(location==='current'&&r.revisionStatus&&r.revisionStatus!=='active')blockers.push('not_current');
    entries.push({revisionId:id,rootId,revision,location,fingerprint:legacyRevisionFingerprint(r),
      content:{title:String(r.title??''),text:String(r.text??'')},
      legacyHints:{source:r.source??null,sourceId:r.sourceId??null,platform:r.platform??null,scope:r.scope??null,
        groupId:r.groupId??null,conversationKey:r.conversationKey??null,speaker:r.speaker??null,private:r.private??null,
        createdAt:r.createdAt??null,verified:false},
      unknown:missing,blockers,canReview:location==='current'&&blockers.length===0,
      needsContentEdit:typeof r.text!=='string'||!r.text.trim()||r.text.length>600});
    idMap.push({inputRevisionId:id,rootId,action:location==='history'?'preserve_history':'await_explicit_confirmation',outputRevisionId:location==='history'?id:null});
  }
  return {mode:'dry-run',schemaVersion:1,
    input:{memoryVersion:raw.version??null,ccmsVersion:raw.ccms?.schemaVersion??null,storageGeneration:raw._storage?.generation??null,fingerprint:digest(raw)},
    target:{memoryVersion:1,ccmsVersion:1,roleId,autoCommit:'unchanged'},
    counts:{current:current.length,history:history.length,legacyCurrent:current.filter(r=>!r.ccms).length,legacyHistory:history.filter(r=>!r.ccms).length,
      verifiedCurrent:current.filter(r=>r.ccms?.epistemicStatus==='supported').length,evidence:Object.keys(raw.ccms?.evidence??{}).length},
    unknown,entries,conflicts,idMap,
    canCommitFirstLedger:unknown.legacyCreatedAt===0&&!conflicts.some(c=>c.severity==='blocked'),
    derived:{archive:'preserve original rows; only current revision may resolve as current cognition',prompts:'rebuild from verified scoped revisions; legacy rows remain excluded',indexes:'keep IDs as candidates and re-resolve against the card; no new vector index'},
    rollback:{conditions:['retain a consistent pre-change backup','stop related writers before restoration','do not roll back the independent erasure barrier','do not run legacy unversioned readers on adopted state'],
      requiredFiles:['code','memory-card.json','history within card','full archive','commit witness','prompts and indexes','independent erasure barrier (forward only)']}};
}
