import path from 'node:path';
import {readCurrentCharacter,characterPaths} from './character-persona.js';
import {stateError,validateStateMeta} from './scoped-state.mjs';

// Callers supply this from the host, never from a model candidate or message body.
export function currentRoleContext(){
 const role=readCurrentCharacter();if(!role?.id)throw stateError('STATE_OWNER','当前角色归属不明，暂停自动状态写入');
 return {roleId:String(role.id),roleDir:characterPaths(role.id).dir,epoch:role.epoch};
}
export function assertRoleContext(context){
 if(!context||typeof context.roleId!=='string'||!context.roleId.trim()||!path.isAbsolute(context.roleDir??''))throw stateError('STATE_OWNER','需要可信 roleId 和绝对 roleDir');
 return context;
}
export function assertCurrentRole(context){
 assertRoleContext(context);if(context.epoch===undefined)return;
 const now=currentRoleContext();if(now.roleId!==context.roleId||now.epoch!==context.epoch||path.resolve(now.roleDir)!==path.resolve(context.roleDir))throw stateError('STATE_OWNER','角色已切换，拒绝迟到结果');
}
export function scopedStateFile(baseFile,name,context){
 if(!context)return path.resolve(baseFile);
 assertRoleContext(context);if(path.basename(name)!==name)throw stateError('STATE_OWNER','非法状态文件名');
 return path.join(context.roleDir,'social',name);
}
export function validateStateOwner(meta,context){
 if(context&&meta?.roleId!==context.roleId)throw stateError('STATE_OWNER','状态角色归属不匹配');
}
export function roleStateCodec(context,empty,validate=()=>{}){
 assertRoleContext(context);
 return {
  empty:()=>({...empty(),_state:{version:1,roleId:context.roleId,ownershipStatus:'verified',sequence:0,operations:{}}}),
  validate:value=>{validateStateOwner(value._state,context);validateStateMeta(value._state,{legacy:false});validate(value)},
 };
}
