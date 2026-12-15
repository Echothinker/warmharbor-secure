/** Reviewed local files only. No directory traversal, links or remote I/O. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {memoryGateError} from './memory-revocation.js';
export const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
export function checkedFile(root,file) {
  root=path.resolve(root);file=path.resolve(file);
  const relative=path.relative(root,file);
  if(!relative||relative.startsWith('..'+path.sep)||relative==='..'||path.isAbsolute(relative))throw memoryGateError('MEMORY_ERASE_PATH','删除目标不在登记的受控根内');
  // Include all ancestors: a trusted lexical root may itself be a junction.
  let current=file;
  for(;;) {
    try{const stat=fs.lstatSync(current);if(stat.isSymbolicLink()||(stat.isFile()&&stat.nlink!==1))throw memoryGateError('MEMORY_ERASE_PATH','删除目标存在链接，拒绝修改');}
    catch(error){if(error.code!=='ENOENT')throw error;}
    const parent=path.dirname(current);if(parent===current)break;current=parent;
  }
  return file;
}
export function fileHash(file) {
  let fd;try{fd=fs.openSync(file,'r');}catch(error){if(error.code==='ENOENT')return null;throw error;}
  try{const h=crypto.createHash('sha256'),buffer=Buffer.alloc(1024*1024);let n;while((n=fs.readSync(fd,buffer,0,buffer.length,null)))h.update(buffer.subarray(0,n));return h.digest('hex');}
  finally{fs.closeSync(fd);}
}
export function readJson(file) {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(file)));}
export function scanJsonLines(file,visit) {
  let fd;try{fd=fs.openSync(file,'r');}catch(error){if(error.code==='ENOENT')return;throw error;}
  try {
    let carry=Buffer.alloc(0),n;const block=Buffer.alloc(1024*1024),decoder=new TextDecoder('utf-8',{fatal:true});
    const line=bytes=>{if(!bytes.length)return;if(bytes.length>256*1024)throw Error('删除源 JSONL 行过大');visit(JSON.parse(decoder.decode(bytes)),bytes);};
    while((n=fs.readSync(fd,block,0,block.length,null))) {
      const data=Buffer.concat([carry,block.subarray(0,n)]);let start=0,end;
      while((end=data.indexOf(10,start))!==-1){line(data.subarray(start,end));start=end+1;}
      carry=Buffer.from(data.subarray(start));if(carry.length>256*1024)throw Error('删除源 JSONL 行过大');
    }
    line(carry);
  } finally {fs.closeSync(fd);}
}
export function writePrepared(file,writer) {
  fs.mkdirSync(path.dirname(file),{recursive:true});const fd=fs.openSync(file,'wx',0o600);
  try{writer(bytes=>fs.writeFileSync(fd,bytes));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
/** Copy a prepared result without consuming it, so interruption can roll forward. */
export function publishPrepared(source,target,publicationId) {
  if(!/^[a-f0-9-]{36}$/.test(publicationId??''))throw Error('Missing owned erasure publication identity');
  // Rename stays on the target volume, including separately mounted backups.
  // The sealed job owns one deterministic copy per target; resume can replace
  // a partial copy without mistaking it for an unrelated live writer's output.
  const tmp=target+'.erase-'+publicationId+'.tmp';let src,dst;
  try {
    try{fs.unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}
    fs.mkdirSync(path.dirname(target),{recursive:true});src=fs.openSync(source,'r');dst=fs.openSync(tmp,'wx',0o600);
    const buffer=Buffer.alloc(1024*1024);let n;
    while((n=fs.readSync(src,buffer,0,buffer.length,null)))fs.writeFileSync(dst,buffer.subarray(0,n));
    fs.fsyncSync(dst);fs.closeSync(dst);dst=undefined;fs.closeSync(src);src=undefined;fs.renameSync(tmp,target);
  } finally {
    if(src!==undefined)fs.closeSync(src);if(dst!==undefined)fs.closeSync(dst);
    try{fs.unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}
  }
}
