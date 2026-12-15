/** Pure host configuration policy. Disabling automation never grants authority
 * or removes version, revocation, recovery, or management requirements. */
export function readCcmsModulePolicy(config={}) {
  const object=(v,name)=>{if(!v||typeof v!=='object'||Array.isArray(v))throw Object.assign(new Error('Invalid CCMS module configuration: '+name),{code:'CCMS_CONFIG_INVALID'});return v;};
  const flag=(v,name,fallback)=>{if(v===undefined)return fallback;if(typeof v!=='boolean')throw Object.assign(new Error('Invalid CCMS module flag: '+name),{code:'CCMS_CONFIG_INVALID'});return v;};
  object(config,'config');const c=object(config.ccms??{},'ccms'),memory=object(config.memoryCard??{},'memoryCard');
  const section=(name,fallback)=>{const s=c[name]===undefined?{}:object(c[name],name);return flag(s.enabled,'ccms.'+name+'.enabled',fallback);};
  const automatic=flag(c.enabled,'ccms.enabled',false)&&flag(memory.enabled,'memoryCard.enabled',true);
  const extraction=section('extraction',false),consolidation=section('consolidation',true),episodes=section('episodes',true),behavior=section('behavior',true);
  return Object.freeze({automatic,extraction:automatic&&extraction,autoCommit:automatic&&flag(c.autoCommit,'ccms.autoCommit',false),
    consolidation:flag(memory.enabled,'memoryCard.enabled',true)&&consolidation,episodes,behavior});
}
