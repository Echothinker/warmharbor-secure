/** Existing purpose-engine algorithms stay authoritative. These pure helpers
 * bind derived caches to the actual scoped inputs rather than a second memory. */
import crypto from 'node:crypto';
import {normalizePurposeState} from './purpose-engine.js';
const clone=v=>structuredClone(v);
const stable=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
export const purposeStateHash=s=>crypto.createHash('sha256').update(stable({goals:s.goals??[],observations:s.observations??[],pending:s.pending??[]})).digest('hex');
export const purposePersonaHash=text=>crypto.createHash('sha256').update(String(text)).digest('hex');
export function normalizeQqPurposeState(raw,now=Date.now()){
  const state=normalizePurposeState(raw,now);
  state.ccmsInactive=raw?.ccmsInactive??null;
  state.ccmsPurpose=raw?.ccmsPurpose&&raw.ccmsPurpose.stateHash===purposeStateHash(raw)?{...clone(raw.ccmsPurpose),stateHash:purposeStateHash(state)}:null;
  return state;
}
export function selectQqPurposeCache(state,view,now=Date.now()){
  view.validate();const meta=state.ccmsPurpose;
  const retained=meta?.version===1&&meta.stateHash===purposeStateHash(state)&&meta.personaHash===view.personaHash&&
    Array.isArray(meta.revisionIds)&&meta.revisionIds.every(id=>view.provenance.revisionIds.includes(id))&&
    Array.isArray(meta.evidenceIds)&&meta.evidenceIds.every(id=>view.provenance.evidenceIds.includes(id))&&view.accept(meta);
  return {retained:!!retained,goals:retained?state.goals:[],observations:retained?state.observations:[],pending:retained?state.pending:[],
    inactive:!retained&&!state.ccmsInactive&&!meta?{reason:'unversioned-purpose-material',at:new Date(now).toISOString(),goals:clone(state.goals??[]),observations:clone(state.observations??[]),pending:clone(state.pending??[])}:null};
}
export function bindQqPurposeState(state,view,inactive=null){
  view.validate();if(inactive&&!state.ccmsInactive)state.ccmsInactive=clone(inactive);
  state.ccmsPurpose={version:1,...clone(view.provenance),personaHash:view.personaHash,stateHash:purposeStateHash(state)};
}
