/** Trusted bounded-growth policy and fixed consumer projection. No model,
 * independent store, personality writer or public approval registration. */
import crypto from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {requireCcms,plain} from './ccms-contract.js';
import {GROWTH_POLICY} from './ccms-growth.js';
import {readCcmsModulePolicy} from './ccms-module-policy.js';

const stable=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const fingerprint=v=>crypto.createHash('sha256').update(stable(v)).digest('hex');
const need=(ok,message)=>requireCcms(ok,'CCMS_GROWTH_POLICY',message);

export function readGrowthPolicy(config={}){
  const value=config.ccms?.growth===undefined?{}:plain(config.ccms.growth,'host growth policy');
  const mode=value.mode??'shadow',generation=value.generation??0;
  need(['shadow','reviewed','bounded-auto'].includes(mode)&&Number.isSafeInteger(generation)&&generation>=0,'Invalid bounded growth policy');
  need(value.enabled===undefined||typeof value.enabled==='boolean','Invalid growth enable flag');
  need(mode!=='bounded-auto'||typeof value.enabled==='boolean','Bounded automatic policy requires an explicit host enable flag');
  const modules=readCcmsModulePolicy(config);
  return Object.freeze({enabled:modules.automatic&&modules.behavior&&value.enabled!==false,mode,generation});
}

/** Control-plane preparation only: no write and no authority. The authenticated
 * owner handler must CAS/save this exact result against expectedGeneration. */
export function nextGrowthPolicy(config,{enabled,mode,expectedGeneration}){
  const current=readGrowthPolicy(config);
  need(typeof enabled==='boolean'&&['shadow','reviewed','bounded-auto'].includes(mode),'Invalid policy change');
  need(current.generation===expectedGeneration&&Number.isSafeInteger(expectedGeneration)&&expectedGeneration<Number.MAX_SAFE_INTEGER,'Growth policy generation changed');
  return Object.freeze({enabled,mode,generation:expectedGeneration+1});
}

/** A different instance cannot mint this kernel's permits. The issuer is kept
 * only by bootstrap; serialised/model-supplied objects have no authority.
 * Arbitrary in-process JS remains inside the trusted host boundary.
 */
export function createBoundedGrowthPolicyAuthority({getPolicy,now=Date.now,monotonic=()=>performance.now()}){
  need(typeof getPolicy==='function'&&typeof now==='function'&&typeof monotonic==='function','Trusted policy and clock required');
  const permits=new WeakMap();
  function policy(){const p=getPolicy();need(p?.enabled===true&&p.mode==='bounded-auto'&&Number.isSafeInteger(p.generation)&&p.generation>=0,'Bounded automatic growth was not enabled by the host');return p;}
  return Object.freeze({
    issue(snapshot){
      const p=policy(),time=now(),mono=monotonic();
      need(snapshot?.policyId===GROWTH_POLICY&&typeof snapshot.fingerprint==='string','Verified growth snapshot required');
      const deadline=Math.min(time+60000,Date.parse(snapshot.expiresAt));
      need(Number.isFinite(time)&&Number.isFinite(mono)&&deadline>time,'Growth proposal expired');
      const permit=Object.freeze({});permits.set(permit,{snapshot:fingerprint(snapshot),policy:stable(p),generation:p.generation,at:time,deadline,mono,monoDeadline:mono+60000});return permit;
    },
    verifier:Object.freeze({
      consume(permit,snapshot){
        const saved=permit&&typeof permit==='object'?permits.get(permit):null;
        if(saved)permits.delete(permit);
        need(saved,'Unknown, restored or already consumed growth permit');
        const p=policy(),time=now(),mono=monotonic();
        need(Number.isFinite(time)&&Number.isFinite(mono)&&time>=saved.at&&time<saved.deadline&&mono>=saved.mono&&mono<saved.monoDeadline,'Growth permit expired');
        need(stable(p)===saved.policy&&fingerprint(snapshot)===saved.snapshot,'Growth policy, source or current version changed');
        return {policyId:GROWTH_POLICY,generation:saved.generation};
      },
    }),
  });
}

const guidance={
  language:{'zh-CN':'使用普通话书面中文回答。',en:'Use English for this reply.','zh-TW':'使用繁體中文回答。'},
  detail:{concise:'先给简短要点，减少铺垫；不省略必要事实。',balanced:'采用适中的解释详细度。',detailed:'在本次原有长度上限内补充必要说明，不扩展权限或输出上限。'},
  pacing:{'one-step':'每次先解释一个步骤，等对方反馈后继续。',balanced:'采用适中的解释节奏。','whole-answer':'在本次原有长度上限内一次给出完整解释。'},
};
export function growthBehaviorProjection(view){
  need(view&&Array.isArray(view.advice),'Verified growth view required');
  const rows=view.advice.map(a=>{need(Object.hasOwn(guidance,a.field)&&Object.hasOwn(guidance[a.field],a.value),'Unsupported behavior projection');return guidance[a.field][a.value]});
  return Object.freeze({text:rows.length?'【经核验的表达习惯】仅调整表达方式，仍遵守人格、事实、权限及本次输出上限。\n'+rows.join('\n'):'',
    maxChars:view.advice.some(a=>a.field==='detail'&&a.value==='concise')?80:null,
    stamp:'growth-behavior-v1:'+fingerprint({policy:view.policy,subjectId:view.subjectId,scopeId:view.scopeId,advice:view.advice,issues:view.issues}),
    revisionIds:[...new Set(view.advice.map(a=>a.revisionId))],evidenceIds:[...new Set(view.advice.flatMap(a=>a.evidenceIds))]});
}
