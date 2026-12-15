/** Bounded habit proposals over the existing card. No configuration writer,
 * authority factory, model, file store, personality or emotion mutation. */
import {requireCcms,string,ids,instant,plain} from './ccms-contract.js';

export const GROWTH_POLICY = 'growth-v1';
export const GROWTH_LIMITS = Object.freeze({windowMs:7*86400000,lifetimeMs:30*86400000,cooldownMs:86400000,evidence:30,support:3});
const FIELDS=Object.freeze({
  language:Object.freeze({values:Object.freeze(['zh-CN','en','zh-TW']),baseline:'zh-CN'}),
  detail:Object.freeze({values:Object.freeze(['concise','balanced','detailed']),baseline:'balanced'}),
  pacing:Object.freeze({values:Object.freeze(['one-step','balanced','whole-answer']),baseline:'balanced'}),
});
export const GROWTH_FIELDS=FIELDS;
const SCHEMA='ccms-growth-v1';
const need=(ok,message,code='CCMS_GROWTH_INVALID')=>requireCcms(ok,code,message);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const sorted=xs=>[...xs].sort();
const identity=e=>[e.roleId,e.scopeId,e.subjectId,e.domain,e.origin,e.runId??null];
const iso=t=>instant(new Date(t).toISOString(),'growth time');
const copy=v=>structuredClone(v);
function freeze(v){if(v&&typeof v==='object'){Object.freeze(v);for(const x of Object.values(v))freeze(x);}return v;}
function fieldOf(field){need(Object.hasOwn(FIELDS,field),'Growth field is outside the low-risk allowlist');return FIELDS[field];}
export function growthSemanticKey(field){fieldOf(field);return `growth:v1:${field}`;}

// Deliberately finite full-sentence grammar. A model interpretation, quotation,
// joke, short-lived mood or unrecognised wording is not an approved preference.
const phrases={
  language:{
    explicit:{'以后用普通话':'zh-CN','以后请用普通话回答':'zh-CN','以后请用英语回答':'en','以后请用繁体中文回答':'zh-TW'},
    trend:{'这次普通话表达很合适':'zh-CN','这次英语表达很合适':'en','这次繁体中文表达很合适':'zh-TW'},
    rollback:'请撤销上次的语言调整',
  },
  detail:{
    explicit:{'以后请简短回答':'concise','以后请适度详细地回答':'balanced','以后请详细回答':'detailed'},
    trend:{'这次回答太长了':'concise','这次回答的长度很合适':'balanced','这次回答太短了':'detailed'},
    rollback:'请撤销上次的详细度调整',
  },
  pacing:{
    explicit:{'以后请一步一步解释':'one-step','以后请按适中节奏解释':'balanced','以后请一次给出完整解释':'whole-answer'},
    trend:{'这次一步一步解释很合适':'one-step','这次解释节奏很合适':'balanced','这次一次给出完整解释很合适':'whole-answer'},
    rollback:'请撤销上次的表达节奏调整',
  },
};
function signal(e,field){
  if(e.kind!=='message'||!e.direct||e.speakerId!==e.subjectId||!['real','simulation'].includes(e.origin))return null;
  if(e.eventTime?.precision!=='instant')return null;
  const text=e.text.trim().replace(/[。.]$/u,''),p=phrases[field];
  const at=Date.parse(instant(e.eventTime.value,'preference event time'));
  for(const basis of ['explicit','trend'])if(Object.hasOwn(p[basis],text))return {e,basis,value:p[basis][text],at};
  if(text===p.rollback)return {e,basis:'rollback',value:null,at};
  return null;
}
function step(field,from,to,basis){
  if(basis!=='trend'||field==='language')return to;
  const values=fieldOf(field).values,a=values.indexOf(from),b=values.indexOf(to);
  return values[a+Math.sign(b-a)];
}
function amplitude(field,from,to){
  return field==='language'?Number(from!==to):Math.abs(FIELDS[field].values.indexOf(from)-FIELDS[field].values.indexOf(to));
}
// Connected lineage sets count once, including summaries/repeated copies that
// bridge two original roots. The kernel already flattened actual source roots.
function independent(rows){
  const groups=[];
  for(const row of rows){
    const roots=new Set(row.e.lineageIds),hits=groups.filter(g=>[...roots].some(x=>g.roots.has(x)));
    const group={roots,rows:[row]};
    for(const hit of hits){for(const x of hit.roots)roots.add(x);group.rows.push(...hit.rows);groups.splice(groups.indexOf(hit),1);}
    groups.push(group);
  }
  return groups.map(g=>g.rows.sort((a,b)=>b.at-a.at||a.e.id.localeCompare(b.e.id))[0])
    .sort((a,b)=>b.at-a.at||a.e.id.localeCompare(b.e.id));
}
function payload(raw){
  const v=plain(raw,'growth payload'),keys=['schema','field','from','to','basis','basisPositions','window','until','policy'];
  need(Object.keys(v).length===keys.length&&Object.keys(v).every(k=>keys.includes(k)),'Unknown growth payload fields');
  need(v.schema===SCHEMA&&v.policy===GROWTH_POLICY,'Unsupported growth schema/policy');
  const f=fieldOf(v.field);
  need(f.values.includes(v.from)&&f.values.includes(v.to)&&v.from!==v.to,'Invalid growth values');
  need(['explicit','trend','rollback'].includes(v.basis),'Invalid growth basis');
  need(Array.isArray(v.basisPositions)&&v.basisPositions.length===(v.basis==='trend'?3:1)&&
    new Set(v.basisPositions).size===v.basisPositions.length&&v.basisPositions.every(i=>Number.isInteger(i)&&i>=0&&i<100),'Invalid growth basis positions');
  need(Array.isArray(v.window)&&v.window.length===2,'Invalid observation window');
  const window=v.window.map(x=>instant(x,'growth observation time'));
  const until=instant(v.until,'growth expiry');
  need(Date.parse(window[1])>=Date.parse(window[0])&&Date.parse(window[1])-Date.parse(window[0])<=GROWTH_LIMITS.windowMs,'Invalid observation interval');
  need(Date.parse(until)===Date.parse(window[1])+GROWTH_LIMITS.lifetimeMs,'Invalid growth lifetime');
  need(v.basis!=='trend'||amplitude(v.field,v.from,v.to)<=1,'Trend exceeds one habit step');
  return {...v,basisPositions:[...v.basisPositions],window,until};
}
function parse(text){let value;try{value=JSON.parse(text);}catch{need(false,'Current habit needs reconciliation');}return payload(value);}
function proof(p,es){
  need(es.length===p.basisPositions.length&&new Set(es.map(e=>e.id)).size===es.length,'Growth basis differs from stored sources');
  const rows=es.map(e=>signal(e,p.field));need(rows.every(Boolean),'Source does not express the recorded preference');
  need(rows.every(r=>r.basis===p.basis),'Preference and feedback evidence cannot be relabelled');
  need(es.every(e=>same(identity(e),identity(es[0]))),'Growth evidence belongs to different subjects/scopes');
  need(same(p.window,[iso(Math.min(...rows.map(r=>r.at))),iso(Math.max(...rows.map(r=>r.at)))]),'Observation window differs from actual events');
  if(p.basis==='trend'){
    need(independent(rows).length===3,'Repeated lineage is not independent support');
    need(rows.every(r=>r.value===rows[0].value)&&step(p.field,p.from,rows[0].value,p.basis)===p.to,'Trend does not support the bounded step');
  }else if(p.basis==='explicit')need(rows[0].value===p.to,'Explicit preference differs from the proposed value');
  return rows;
}

function deriveGrowthChange(field,es,record,old,at){
  const b={record},no=(status,reason)=>({status,reason});
  const active=old&&at<Date.parse(old.until),from=active?old.to:FIELDS[field].baseline;
  let rows=es.map(e=>signal(e,field)).filter(Boolean);
  if(!rows.length)return no('unchanged','no_supported_preference');
  if(rows.some(r=>r.at>at))return no('blocked','future_evidence');
  rows=rows.filter(r=>r.at>=at-GROWTH_LIMITS.windowMs);
  if(!rows.length)return no('blocked','outside_observation_window');
  // The current version already represents older accepted observations. When
  // reading a real cross-session window, compare only later feedback against it.
  // An exclusively old batch retains the existing explicit stale rejection.
  if(old){const newer=rows.filter(r=>r.at>Date.parse(old.window[1]));if(newer.length)rows=newer;}
  const direct=rows.filter(r=>r.basis!=='trend').sort((a,z)=>z.at-a.at||a.e.id.localeCompare(z.e.id));
  let selected,basis,requested;
  if(direct.length){
    const last=direct[0],tied=direct.filter(r=>r.at===last.at);
    if(tied.some(r=>r.basis!==last.basis||r.value!==last.value)||rows.some(r=>r.at>last.at&&r.value!==last.value))return no('blocked','conflicting_feedback');
    basis=last.basis;selected=[last];
    if(basis==='rollback'&&!old)return no('unchanged','no_prior_habit');
    requested=basis==='rollback'?old.from:last.value;
  }else{
    basis='trend';
    if(rows.some(r=>r.value!==rows[0].value))return no('blocked','conflicting_feedback');
    const groups=independent(rows);
    if(groups.length<GROWTH_LIMITS.support)return no('deferred','insufficient_independent_feedback');
    selected=groups.slice(0,GROWTH_LIMITS.support);requested=selected[0].value;
  }
  const end=Math.max(...selected.map(r=>r.at));
  if(old&&end<=Date.parse(old.window[1]))return no('blocked','late_or_replayed_evidence');
  const to=step(field,from,requested,basis);
  if(to===from)return no('unchanged','already_matches');
  if(basis==='trend'&&b.record&&at<Date.parse(b.record.ccms.revisedAt)+GROWTH_LIMITS.cooldownMs)return no('deferred','trend_cooldown');
  const sourceIds=sorted(selected.map(r=>r.e.id));
  const joined=[...new Set([...(b.record?.ccms.evidenceIds??[]),...sourceIds])];
  const value=payload({schema:SCHEMA,field,from,to,basis,basisPositions:sourceIds.map(id=>joined.indexOf(id)),
    window:[iso(Math.min(...selected.map(r=>r.at))),iso(end)],until:iso(end+GROWTH_LIMITS.lifetimeMs),policy:GROWTH_POLICY});
  proof(value,sourceIds.map(id=>es.find(e=>e.id===id)));
  return {value,sourceIds,basis,from,to,selected};
}
function verifyGrowthRecord(record,evidence){
  need(['human_review','bounded_host_policy'].includes(record.ccms.confidenceBasis),'Habit has no trusted application authorization');
  if(record.ccms.confidenceBasis==='bounded_host_policy')need(record.ccms.policyAuthorization?.policyId===GROWTH_POLICY&&Number.isSafeInteger(record.ccms.policyAuthorization.generation),'Habit policy authorization is missing');
  const p=parse(record.text);
  need(record.ccms.semanticKey===growthSemanticKey(p.field),'Habit key/payload mismatch');
  const sources=p.basisPositions.map(i=>record.ccms.evidenceIds[i]);
  need(sources.every(id=>typeof id==='string'),'Habit basis outside its committed evidence');
  const rows=sources.map(id=>evidence.find(e=>e.id===id));need(rows.every(Boolean),'Growth evidence is missing');
  proof(p,rows);return {...p,sources};
}

/** Pure deterministic policy check, reused inside the original card transaction.
 * This function grants no capability; the kernel also requires its private,
 * one-use host permit and current source/version snapshot.
 */
export function validateBoundedGrowthCandidate({candidate,record=null,evidence,recentEvidence,at}){
  const p=parse(candidate.text),old=record?verifyGrowthRecord(record,evidence):null;
  need(candidate.type==='SelfModel'&&candidate.semanticKey===growthSemanticKey(p.field),'Policy cannot write another memory type or key');
  need(!record||record.ccms.epistemicStatus==='supported','Policy cannot resolve disputed/retracted habits');
  const plan=deriveGrowthChange(p.field,recentEvidence,record,old,at);
  need(!plan.status&&same(plan.value,p)&&same(sorted(candidate.evidenceIds),plan.sourceIds),'Candidate is not the current deterministic bounded preference');
  need(candidate.operation===(record?'SUPERSEDE':'CREATE')&&candidate.targetRevisionId===(record?.id??null),'Policy target changed');
  need(candidate.meaning===(record?'changed_now':'representation_only')&&candidate.effectiveAt===(record?p.window[1]:null),'Policy temporal meaning differs');
  need(at<Date.parse(p.until),'Growth candidate expired');
  return {field:p.field,expiresAt:p.until};
}

/** getPolicy is supplied by the trusted host, never from model arguments.
 * generation must increase on every policy/toggle change, including off/on.
 * This is an in-process component contract, not a hostile-plugin sandbox. */
export function createGrowthService({kernel,getPolicy=()=>({enabled:true,mode:'shadow',generation:0}),now=Date.now,authorizeAutomatic=null}={}){
  for(const name of ['readCurrent','readEvidence','validateCandidate','storeCandidate','commitChange','validateUsage'])
    need(typeof kernel?.[name]==='function','Kernel capability unavailable: '+name);
  need(typeof getPolicy==='function'&&typeof now==='function','Trusted policy and clock required');
  const prepared=new WeakMap(),views=new WeakMap();
  function policy(){
    const p=plain(getPolicy(),'growth policy');
    need(typeof p.enabled==='boolean'&&['shadow','reviewed','bounded-auto'].includes(p.mode)&&Number.isSafeInteger(p.generation)&&p.generation>=0,
      'Invalid growth policy','CCMS_GROWTH_POLICY');
    return {enabled:p.enabled,mode:p.mode,generation:p.generation};
  }
  const clock=()=>Date.parse(iso(now()));
  function current(token,field,subjectId,scopeId){
    string(subjectId,'actual subject');string(scopeId,'actual scope');
    const b=kernel.readCurrent(token,{semanticKey:growthSemanticKey(field),subjectId,limit:100,maxChars:20000});
    return boundedCurrent(b,subjectId,scopeId);
  }
  function boundedCurrent(b,subjectId,scopeId){
    need(!b.exclusions.some(x=>x.reason==='budget'),'Growth lookup exceeded bounded read capacity');
    const records=b.records.filter(r=>r.ccms.scopeId===scopeId&&r.ccms.subjectId===subjectId);
    need(records.length<=1,'Ambiguous current habit');
    const record=records[0]??null;
    if(record)need(record.ccms.type==='SelfModel','Growth key is owned by another memory type');
    return {...b,record};
  }
  function verified(token,record,evidence=null){
    const value=parse(record.text),sources=value.basisPositions.map(i=>record.ccms.evidenceIds[i]);
    need(sources.every(id=>typeof id==='string'),'Habit basis outside its committed evidence');
    return verifyGrowthRecord(record,evidence??kernel.readEvidence(token,{evidenceIds:sources}).evidence);
  }
  function ensurePrepared(token,view){
    const p=prepared.get(view);need(p,'Unknown prepared habit; prepare again after restart');
    need(same(policy(),p.policy)&&p.policy.enabled,'Growth policy changed','CCMS_GROWTH_POLICY');
    const time=clock();need(time>=p.at&&time<Date.parse(p.value.until),'Prepared habit expired','CCMS_GROWTH_STALE');
    kernel.validateUsage(token,p.bundle.revision_token);
    proof(p.value,kernel.readEvidence(token,{evidenceIds:p.sources}).evidence);
    return p;
  }
  function render(token,subjectId,scopeId,p,time,usageTokens=[]){
    const advice=[],issues=[],bundles=[],habits=[];
    const snapshot=typeof kernel.readGrowthState==='function'?kernel.readGrowthState(token,{subjectId,scopeId,usageTokens}):null;
    if(!snapshot)for(const usage of usageTokens)kernel.validateUsage(token,usage);
    for(const field of Object.keys(FIELDS)){
      const b=snapshot?boundedCurrent(snapshot.bundles.find(b=>b.field===field),subjectId,scopeId):current(token,field,subjectId,scopeId);bundles.push(b);if(!b.record)continue;
      let value;
      try{value=verified(token,b.record,snapshot?.evidence);}catch(error){
        if(error.code!=='CCMS_GROWTH_INVALID')throw error;
        habits.push({field,revisionId:b.record.id,status:'requires_reconciliation'});
        issues.push({field,reason:'requires_reconciliation'});continue;
      }
      const applicable=p.enabled&&(p.mode==='bounded-auto'||p.mode==='reviewed'&&b.record.ccms.confidenceBasis==='human_review');
      const status=time<Date.parse(b.record.ccms.revisedAt)||time<Date.parse(value.window[1])?'future_state':time>=Date.parse(value.until)?'expired':!p.enabled?'disabled':p.mode==='shadow'?'shadow':applicable?'active':'awaiting_review';
      habits.push({field,value:value.to,from:value.from,revisionId:b.record.id,basis:value.basis,evidenceIds:[...value.sources],expiresAt:value.until,authorization:b.record.ccms.confidenceBasis,policyGeneration:b.record.ccms.policyAuthorization?.generation??null,status});
      if(status==='future_state'||status==='expired'){issues.push({field,reason:status});continue;}
      if(applicable)advice.push({field,value:value.to,revisionId:b.record.id,
        subjectId,scopeId,evidenceIds:[...value.sources],basis:value.basis,expiresAt:value.until,policyVersion:GROWTH_POLICY,authorization:b.record.ccms.confidenceBasis,policyGeneration:b.record.ccms.policyAuthorization?.generation??null});
    }
    return {data:{status:!p.enabled?'disabled':p.mode==='shadow'?'shadow':advice.length?'active':issues.length?'unavailable':'baseline',
      advice,habits,issues,subjectId,scopeId,policyVersion:GROWTH_POLICY,policy:p,application:'advisory-only'},bundles,atomic:snapshot!==null};
  }
  return Object.freeze({
    prepare(token,{field,evidenceIds}){
      fieldOf(field);ids(evidenceIds,'growth evidence',GROWTH_LIMITS.evidence);need(evidenceIds.length>0,'Growth requires actual evidence');
      const p=policy(),at=clock();
      const es=kernel.readEvidence(token,{evidenceIds}).evidence;
      need(es.every(e=>same(identity(e),identity(es[0]))),'Feedback cannot merge subjects/scopes');
      const b=current(token,field,es[0].subjectId,es[0].scopeId);
      const no=(status,reason)=>freeze({status,reason,candidate:null,revision_token:b.revision_token});
      if(!p.enabled)return no('disabled','policy_disabled');
      const old=b.record?verified(token,b.record):null;
      const plan=deriveGrowthChange(field,es,b.record,old,at);
      if(plan.status)return no(plan.status,plan.reason);
      const {value,sourceIds,basis,from,to,selected}=plan;
      const text=JSON.stringify(value);string(text,'bounded growth record',600);
      const candidate=kernel.validateCandidate(token,{operation:b.record?'SUPERSEDE':'CREATE',type:'SelfModel',text,
        semanticKey:growthSemanticKey(field),evidenceIds:sourceIds,targetRevisionId:b.record?.id??null,
        meaning:b.record?'changed_now':'representation_only',effectiveAt:b.record?value.window[1]:null,reason:'bounded growth; trusted application authorization required'});
      need(candidate.status==='pending','Growth must remain a shadow candidate');
      const view=freeze({status:'pending',candidate,revision_token:b.revision_token,change:{field,from,to,basis,
        appliesTo:{roleId:es[0].roleId,subjectId:es[0].subjectId,scopeId:es[0].scopeId,domain:es[0].domain,origin:es[0].origin,runId:es[0].runId},
        evidenceIds:[...sourceIds],independentSupport:selected.length,window:[...value.window],validUntil:value.until,
        amplitude:amplitude(field,from,to),policyVersion:GROWTH_POLICY,application:'shadow',
        revoke:{method:'explicit-rollback-then-trusted-review',instruction:phrases[field].rollback}}});
      prepared.set(view,{policy:p,at,value,sources:sourceIds,bundle:b,candidate});return view;
    },
    store(token,{operationId,prepared:view}){
      const p=ensurePrepared(token,view);return kernel.storeCandidate(token,{operationId,proposal:p.candidate});
    },
    commit(token,{operationId,prepared:view}){
      const p=ensurePrepared(token,view);
      // Only the existing kernel decides whether this actual token was granted
      // approvedCandidates. No authority is fabricated by the growth module.
      return kernel.commitChange(token,{operationId,candidateId:p.candidate.id});
    },
    commitAutomatic(token,{operationId,prepared:view}){
      const p=ensurePrepared(token,view);
      need(p.policy.mode==='bounded-auto'&&typeof authorizeAutomatic==='function','Automatic growth has no trusted host policy','CCMS_GROWTH_POLICY');
      return authorizeAutomatic(token,{operationId,candidateId:p.candidate.id});
    },
    readForBehavior(token,{subjectId,scopeId}){
      const p=policy(),at=clock(),view=render(token,subjectId,scopeId,p,at);
      if(!view.atomic)for(const b of view.bundles)kernel.validateUsage(token,b.revision_token);
      const result=freeze({...view.data,checkedAt:iso(at),revision_tokens:view.bundles.map(b=>b.revision_token)});
      views.set(result,{policy:p,at,data:copy(view.data),bundles:view.bundles});return result;
    },
    validateBehavior(token,view,{additionalUsageTokens=[]}={}){
      need(Array.isArray(additionalUsageTokens)&&additionalUsageTokens.length<=1,'Invalid additional consumer usage');
      const previous=views.get(view);need(previous,'Unknown/restored behavior view; read again','CCMS_GROWTH_STALE');
      const p=policy(),at=clock();need(same(p,previous.policy)&&at>=previous.at,'Growth policy/clock changed','CCMS_GROWTH_STALE');
      const fresh=render(token,previous.data.subjectId,previous.data.scopeId,p,at,[...previous.bundles.map(b=>b.revision_token),...additionalUsageTokens]);
      need(same(fresh.data,previous.data),'Habit expired, changed or withdrawn','CCMS_GROWTH_STALE');
      return {valid:true,checkedAt:iso(at),usedRevisions:previous.data.advice.map(x=>x.revisionId),application:previous.data.advice.length?'bounded-advice':'none'};
    },
  });
}
