import crypto from 'node:crypto';
import {stateError} from './scoped-state.mjs';

export function normalizedUserId(value){return ['string','number'].includes(typeof value)?String(value).trim():'';}
export function userAllowed(value,config={}){
 // Background consumers read the raw configuration, before bridge normalization.
 // Match its legacy alias precedence; an explicit users:[] still wins.
 const denied=config.deny?.users??config.deny?.people??config.deny?.persons??[];
 const id=normalizedUserId(value);return !!id&&!['__proto__','constructor','prototype'].includes(id)&&!new Set(denied.map(normalizedUserId)).has(id);
}
export function requireSpeaker(candidateId,speakerId){
 const actual=normalizedUserId(speakerId),claimed=normalizedUserId(candidateId);
 if(!userAllowed(actual)||(claimed&&claimed!==actual))throw stateError('STATE_SUBJECT','模型主体与可信实际说话者不匹配');
 return actual;
}
export function evidenceId(message,context){
 const raw=message.id??message.messageId??message.message_id;
 return 'source:'+crypto.createHash('sha256').update(JSON.stringify([context.roleId,context.conversationKey??context.groupId,normalizedUserId(message.uid??message.userId??message.user_id),raw??null,raw?null:message.at??message.time,raw?null:message.text])).digest('hex');
}
export function bindObservation(item,messages,context){
 const quote=String(item.quote??'').trim();if(!quote)throw stateError('STATE_SOURCE','候选缺少可验证来源片段');
 const sources=messages.filter(m=>m.text&&String(m.text).includes(quote));
 const users=new Set(sources.map(m=>normalizedUserId(m.uid??m.userId)));
 if(!sources.length||users.size!==1)throw stateError('STATE_SOURCE','候选来源缺失或主体不唯一');
 const userId=requireSpeaker(item.subjectUserId??item.user_id,[...users][0]);
 if(item.type==='member'&&!sources.some(m=>String(m.name??m.sender??'')===String(item.subject??'')))throw stateError('STATE_SUBJECT','成员名称无法绑定来源说话者');
 return {...context,subjectUserId:userId,sourceIds:sources.map(m=>evidenceId(m,context)),sources:sources.map(m=>({id:evidenceId(m,context),userId,at:m.at??m.time,quote})),candidateOnly:true};
}

// Legacy agent provenance lives on its existing rows, not in a second fact store.
// Only trusted callers construct this from material actually rendered to the provider.
const LEGACY_SOURCE_LIMIT=100;
function sourceRefs(sources){
 if(!Array.isArray(sources)||!sources.length)throw stateError('STATE_SOURCE','自动输入缺少完整来源');
 const refs=new Map();
 for(const source of sources){
  const id=source?.id,userId=normalizedUserId(source?.userId);
  if(typeof id!=='string'||id.length!==71||!/^source:[a-f0-9]{64}$/.test(id)||!userAllowed(userId)||
    (refs.has(id)&&refs.get(id)!==userId))throw stateError('STATE_SOURCE','自动输入来源映射无效');
  refs.set(id,userId);
  if(refs.size>LEGACY_SOURCE_LIMIT)throw stateError('STATE_SOURCE','自动输入来源超过有界容量，需复核');
 }
 return [...refs].sort(([a],[b])=>a.localeCompare(b)).map(([id,userId])=>({id,userId}));
}
export function bindLegacyInputSources(context,conversationKey,sources){
 if(!context?.roleId||typeof conversationKey!=='string'||!conversationKey)throw stateError('STATE_SOURCE','自动输入缺少角色或会话');
 return {version:1,roleId:context.roleId,roleEpoch:context.epoch??null,conversationKey,sources:sourceRefs(sources)};
}
export function legacyInputSourcesCurrent(binding,context,conversationKey,config){
 if(!binding||binding.version!==1||binding.roleId!==context.roleId||binding.roleEpoch!==(context.epoch??null)||binding.conversationKey!==conversationKey)return false;
 let refs;try{refs=sourceRefs(binding.sources);}catch{return false;}
 // Reject ambiguous/duplicate persisted mappings; do not infer missing owners.
 if(refs.length!==binding.sources.length)return false;
 return refs.every(source=>userAllowed(source.userId,config));
}
export function legacyMemorySources(memory,context,conversationKey,config){
 if(memory?.roleId!==context.roleId||memory.ownershipStatus!=='verified'||conversationKey!=='group:'+memory.group||
   !Array.isArray(memory.sourceIds)||!memory.sourceIds.length||!Array.isArray(memory.sources))return null;
 let refs;try{refs=sourceRefs(memory.sources);}catch{return null;}
 if(refs.length!==memory.sourceIds.length||refs.length!==memory.sources.length||new Set(memory.sourceIds).size!==refs.length||
   !refs.every(source=>memory.sourceIds.includes(source.id)))return null;
 return refs.every(source=>userAllowed(source.userId,config))?refs:null;
}
