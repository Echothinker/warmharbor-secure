/** Pure reference-based erasure. No fuzzy text matching, I/O or authority. */
const list=value=>Array.isArray(value)?value:[];
const memoryKeys=new Set(['id','rootId','supersedes','supersededBy','recordId','memoryId','revisionId','targetRevisionId','confirmsRevisionId','previousId','mergedFrom','revisionIds','memoryIds','targetRevisionIds','recordIds']);
const evidenceKeys=new Set(['evidenceId','evidenceIds','sourceEvidenceId','lineageIds','parentEvidenceIds']);
const sourceKeys=new Set(['sourceId','sourceIds','originalSourceId','correctionSourceId']);
const operationKeys=new Set(['operationId','operationIds','taskId']);
const candidateKeys=new Set(['candidateId','candidateIds']);
const referenceSet=(key,sets)=>memoryKeys.has(key)?sets.memoryIds:evidenceKeys.has(key)?sets.evidenceIds:sourceKeys.has(key)?sets.sourceIds:operationKeys.has(key)?sets.operationIds:candidateKeys.has(key)?sets.candidateIds:null;
export function referenceSets(value) {
  return Object.fromEntries(['memoryIds','evidenceIds','sourceIds','operationIds','candidateIds'].map(k=>[k,new Set(value[k]??[])]));
}
export function referencesErased(value,sets) {
  if(!value||typeof value!=='object')return false;
  for(const [key,entry] of Object.entries(value)) {
    const set=referenceSet(key,sets);
    if(set&&[entry,...(Array.isArray(entry)?entry:[])].some(x=>typeof x==='string'&&set.has(x)))return true;
    if(entry&&typeof entry==='object'&&referencesErased(entry,sets))return true;
  }
  return false;
}
export function expandErasureReferences(card, archived, selection) {
  const sets=referenceSets(selection);
  const records=[...list(card.records),...list(card.history),...archived];
  const evidence=Object.entries(card.ccms?.evidence??{});
  let previous=-1;
  const count=()=>Object.values(sets).reduce((n,s)=>n+s.size,0);
  const add=(set,value)=>{if(typeof value==='string'&&value)set.add(value);};
  while(previous!==count()) {
    previous=count();
    for(const [id,e] of evidence)if(sets.evidenceIds.has(id)||referencesErased(e,sets)) {
      sets.evidenceIds.add(id);add(sets.sourceIds,e.sourceId);
      // A derived source never turns into independent evidence on replay.
      for(const id of list(e.lineageIds))add(sets.evidenceIds,id);
    }
    for(const r of records)if(referencesErased(r,sets)) {
      add(sets.memoryIds,r.id);add(sets.memoryIds,r.rootId);
      for(const id of list(r.ccms?.evidenceIds))add(sets.evidenceIds,id);
      for(const id of list(r.ccms?.lineageIds))add(sets.evidenceIds,id);
      for(const k of ['sourceId','originalSourceId','correctionSourceId'])add(sets.sourceIds,r[k]);
    }
    for(const [id,task] of Object.entries(card.ccms?.extractionTasks??{}))if(sets.operationIds.has(id)||referencesErased(task,sets)) {
      // A staged extraction is one atomic source batch. Preview exposes this
      // exact closure before confirmation; nothing is matched by free text.
      add(sets.operationIds,id);
      for(const key of ['evidenceIds','sourceIds','operationIds','candidateIds'])for(const item of list(task[key]))add(sets[key],item);
    }
    for(const [id,candidate] of Object.entries(card.ccms?.candidates??{}))if(sets.candidateIds.has(id)||referencesErased(candidate,sets)) {
      add(sets.candidateIds,id);for(const item of list(candidate.evidenceIds))add(sets.evidenceIds,item);
    }
    for(const [id,op] of Object.entries(card.ccms?.operations??{}))if(sets.operationIds.has(id)||referencesErased(op,sets)) {
      add(sets.operationIds,id);for(const key of ['memoryId','revisionId'])add(sets.memoryIds,op[key]);
    }
  }
  return Object.fromEntries(Object.entries(sets).map(([k,v])=>[k,[...v].sort()]));
}
export function eraseCardReferences(raw,refs) {
  const card=structuredClone(raw),sets=referenceSets(refs);
  card.records=list(card.records).filter(r=>!referencesErased(r,sets));
  card.history=list(card.history).filter(r=>!referencesErased(r,sets));
  if(card.ccms) {
    for(const [id,e] of Object.entries(card.ccms.evidence??{}))if(sets.evidenceIds.has(id)||referencesErased(e,sets))delete card.ccms.evidence[id];
    for(const [id,c] of Object.entries(card.ccms.candidates??{}))if(sets.candidateIds.has(id)||referencesErased(c,sets))delete card.ccms.candidates[id];
    for(const [id,o] of Object.entries(card.ccms.operations??{}))if(sets.operationIds.has(id)||referencesErased(o,sets))delete card.ccms.operations[id];
    for(const [id,t] of Object.entries(card.ccms.extractionTasks??{}))if(sets.operationIds.has(id)||referencesErased(t,sets))delete card.ccms.extractionTasks[id];
    card.ccms.sequence=(card.ccms.sequence??0)+1;
  }
  if(card.meta) {
    for(const key of ['firstOwnerRecordId','firstMetEventId'])if(sets.memoryIds.has(card.meta[key]))card.meta[key]='';
    card.meta.firstMetRecordIds=list(card.meta.firstMetRecordIds).filter(id=>!sets.memoryIds.has(id));
    card.meta.sourceSeen=list(card.meta.sourceSeen).filter(id=>!sets.sourceIds.has(id));
  }
  return card;
}
/** Explicit codec, only for the source-bound purpose shape validated by the
 * host inventory. Never use the generic walker to drop ccmsPurpose alone. */
export function erasePurposeReferences(raw,refs) {
  const state=structuredClone(raw);
  if(referencesErased(state.ccmsPurpose,referenceSets(refs))){
    state.goals=[];state.observations=[];state.pending=[];state.ccmsPurpose=null;
  }
  return state;
}
/** For managed candidate/outbox/index documents: remove the whole referenced
 * object, not individual strings whose removal could fabricate a new meaning. */
export function eraseStructuredReferences(value,refs) {
  const sets=referenceSets(refs);
  const walk=item=>{
    if(!item||typeof item!=='object')return item;
    if(Array.isArray(item))return item.filter(v=>!referencesErased(v,sets)).map(walk);
    for(const [key,value] of Object.entries(item)) {
      const set=referenceSet(key,sets);
      if(set&&[value,...(Array.isArray(value)?value:[])].some(id=>typeof id==='string'&&set.has(id)))return null;
    }
    const out={};for(const [key,v] of Object.entries(item)) {
      if(v&&typeof v==='object'&&!Array.isArray(v)&&referencesErased(v,sets))continue;
      out[key]=walk(v);
    }return out;
  };
  return walk(value);
}
