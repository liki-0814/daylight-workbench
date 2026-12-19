import {constants,lstatSync,renameSync,unlinkSync} from 'node:fs';
import {lstat,mkdir,open} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {invalid} from '../shared/protocol.js';
import {credentialRoot,isProductionDataDir,readCredentialSnapshot,sameCredentialVersion,setCleanupPending,writeCredential} from '../shared/credential-files.js';

const filename='custom-proxy.json';
const unsafe=()=>Object.assign(new Error('自定义来源文件或权限异常，请检查数据目录及备份，原文件已保留'),{status:500,code:'CUSTOM_STORAGE_INVALID'});
export const unavailable=()=>Object.assign(new Error('已保存的自定义凭据不可用，请重新填写'),{status:401,code:'CUSTOM_CREDENTIAL_UNAVAILABLE'});
const conflict=()=>Object.assign(new Error('自定义来源已变更或正在保存，请刷新后重试'),{status:409,code:'CUSTOM_STORAGE_CONFLICT'});
const identifier=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(id);
export const localRef=id=>typeof id==='string'&&id.startsWith('local-');
const validRef=id=>identifier(id)&&(!localRef(id)||/^local-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id));
export const validKey=value=>typeof value==='string'&&value.length>0&&value.length<=16384&&!/[\r\n]/.test(value);

export function parseHeaders(value){
 let extra;
 try{extra=JSON.parse(value);}catch{throw invalid('自定义请求头需为 JSON 对象');}
 if(!extra||Array.isArray(extra)||typeof extra!=='object')throw invalid('自定义请求头需为 JSON 对象');
 for(const [k,v] of Object.entries(extra))if(!/^[a-zA-Z0-9-]+$/.test(k)||typeof v!=='string'||/[\r\n]/.test(v)||['host','authorization','x-api-key','content-length','transfer-encoding','connection','content-type'].includes(k.toLowerCase()))throw invalid('请求头无效或应由认证方式管理');
 return extra;
}

function validateSources(list){
 if(!Array.isArray(list))throw unsafe();
 const ids=new Set();
 for(const s of list){
  if(!identifier(s?.id)||/-oauth(?:-|$)/.test(s.id)||ids.has(s.id)||'apiKey' in s||'extraHeaders' in s)throw unsafe();
  ids.add(s.id);
  if(s.headerCredentialId!==undefined&&!validRef(s.headerCredentialId))throw unsafe();
  if(s.keys===undefined)continue;
  if(!Array.isArray(s.keys)||!s.keys.length||s.keys.length>50)throw unsafe();
  const keys=new Set();
  for(const k of s.keys){
   if(!identifier(k?.id)||keys.has(k.id)||'apiKey' in k||k.credentialId!==undefined&&!validRef(k.credentialId))throw unsafe();
   keys.add(k.id);
  }
 }
}

function validateVault(vault,cleanup=false){
 const entries=vault?.entries;
 if(vault?.version!==1||!entries||typeof entries!=='object'||Array.isArray(entries)||Object.keys(vault).length!==2)throw unsafe();
 for(const [id,item] of Object.entries(entries)){
  if(!localRef(id)||!validRef(id))throw unsafe();
  if(cleanup){
   if(typeof item!=='string'||!/^[a-f0-9]{64}$/.test(item))throw unsafe();
   continue;
  }
  if(!identifier(item?.sourceId)||typeof item.value!=='string'||Object.keys(item).length!==3)throw unsafe();
  if(item.keyId===null)parseHeaders(item.value);
  else if(!identifier(item.keyId)||!validKey(item.value))throw unsafe();
 }
}

function references(list,savedOnly=false){
 const result=new Map();
 const add=(ref,sourceId,keyId)=>{
  if(!localRef(ref))return;
  if(savedOnly&&result.has(ref))throw unsafe();
  result.set(ref,{sourceId,keyId});
 };
 for(const s of list){
  if(!savedOnly||s.hasHeaders===true)add(s.headerCredentialId,s.id,null);
  for(const k of s.keys||[])if(!savedOnly||k.hasKey===true)add(k.credentialId,s.id,k.id);
 }
 return result;
}
const fingerprint=(id,{sourceId,keyId,value})=>createHash('sha256').update(JSON.stringify([id,sourceId,keyId,value])).digest('hex');
const owned=(item,owner)=>item&&owner&&item.sourceId===owner.sourceId&&item.keyId===owner.keyId;
const stat=async file=>{try{return await lstat(file,{bigint:true});}catch(error){if(error.code!=='ENOENT')throw error;}};
const matches=(file,info)=>sameCredentialVersion(info,lstatSync(file,{bigint:true,throwIfNoEntry:false}));
function checkFile(info,metadata=false){
 if(!info.isFile()||Number(info.uid)!==process.getuid()||info.nlink!==1n||(Number(info.mode)&(metadata?0o7733:0o7777))!==0o600)throw unsafe();
}

export class CustomCredentialStore {
 constructor(dataDir){
  this.root=path.resolve(dataDir);
  this.directory=path.join(this.root,'custom-proxy');
  this.sources=path.join(this.directory,'sources.json');
  this.production=isProductionDataDir(this.root);
  this.legacy=path.join(this.directory,'credentials.json');
  this.cutover=path.join(this.directory,'credentials-migrated.json');
  this.pending=path.join(this.directory,'credential-cleanup.json');
  this.credentials=this.production?path.join(credentialRoot(this.root),filename):this.legacy;
 }
 async checkDirectory(create=false,metadata=false){
  for(const dir of [this.root,this.directory]){
   let info=await stat(dir);
   if(!info&&create){
    await mkdir(dir,{mode:0o700,recursive:true});
    info=await stat(dir);
   }
   if(!info)return false;
   if(!info.isDirectory()||Number(info.uid)!==process.getuid()||(Number(info.mode)&0o022))throw unsafe();
   if(dir===this.directory&&!metadata&&(Number(info.mode)&0o7777)!==0o700)throw unsafe();
  }
  return true;
 }
 async read(file){
  const source=file===this.sources;
  try{
   if(this.production&&file===this.credentials){
    const {value:data,info}=await readCredentialSnapshot(this.root,filename);
    if(data===undefined)return {data:{version:1,entries:{}}};
    validateVault(data);
    return {info,data};
   }
   const info=await this.checkDirectory(false,source)?await stat(file):undefined;
   if(!info)return {data:source?[]:{version:1,entries:{}}};
   checkFile(info,source);
   const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   try{
    const opened=await handle.stat({bigint:true});
    checkFile(opened,source);
    if(!sameCredentialVersion(info,opened))throw conflict();
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await handle.readFile()));
    if(!sameCredentialVersion(opened,await handle.stat({bigint:true})))throw conflict();
    if(source){
     validateSources(data);
     if(data.some(s=>s.hasKey||s.hasHeaders||s.keys?.some(k=>k.hasKey))){
      checkFile(opened);
      if(!await this.checkDirectory())throw unsafe();
     }
    }else validateVault(data,file===this.pending);
    return {info,data};
   }finally{await handle.close();}
  }catch(error){
   if(['CUSTOM_STORAGE_CONFLICT','CREDENTIAL_STORAGE_CONFLICT'].includes(error.code))throw conflict();
   throw unsafe();
  }
 }
 async list(){return (await this.read(this.sources)).data;}
 async reader(sourceId){
  let vault=await this.read(this.credentials);
  if(this.production&&!vault.info){
   await this.migrateLocal();
   vault=await this.read(this.credentials);
  }
  const {data}=vault;
  return (keyId,ref)=>{
   const item=data.entries[ref];
   if(!owned(item,{sourceId,keyId}))throw unavailable();
   return item.value;
  };
 }
 async discard(file,info,valid){
  if(info&&await this.checkDirectory()&&valid?.()!==false&&matches(file,info))unlinkSync(file);
 }
 async writeNew(file,text){
  const handle=await open(file,'wx',0o600);
  let info;
  try{
   try{await handle.writeFile(text);await handle.sync();}
   finally{
    info=await handle.stat({bigint:true}).catch(()=>undefined);
    await handle.close();
   }
   if(!info)throw unsafe();
   checkFile(info);
   return info;
  }catch(error){
   await this.discard(file,info).catch(()=>{});
   throw error;
  }
 }
 async replace(file,info,data,guard,dependency){
  if(!await this.checkDirectory())throw unsafe();
  const valid=()=>guard?.()!==false&&(!dependency||matches(dependency.file,dependency.info));
  if(this.production&&file===this.credentials){
   try{await writeCredential(this.root,filename,data,{expected:info,guard:valid});}
   catch(error){
    if(error.code==='CREDENTIAL_STORAGE_CONFLICT')throw conflict();
    throw unsafe();
   }
   return;
  }
  const temp=path.join(this.directory,'.'+randomUUID()+'.tmp');
  const written=await this.writeNew(temp,JSON.stringify(data,null,2));
  try{
   if(dependency)await this.checkDependency(dependency);
   if(!await this.checkDirectory()||!valid()||!matches(temp,written)||!matches(file,info))throw conflict();
   renameSync(temp,file);
  }catch(error){
   await this.discard(temp,written).catch(()=>{});
   throw error;
  }
 }
 async checkDependency({file,info,data}){
  if(this.production&&file===this.credentials){
   const latest=await this.read(file);
   if(!sameCredentialVersion(info,latest.info)||!isDeepStrictEqual(data,latest.data))throw conflict();
  }else if(!sameCredentialVersion(info,await stat(file)))throw conflict();
 }
 async lock(){
  await this.checkDirectory(true);
  const file=path.join(this.directory,'write.lock');
  for(let attempt=0;attempt<2;attempt++){
   try{
    const owner=await this.writeNew(file,String(process.pid));
    return ()=>this.discard(file,owner);
   }catch(error){if(error.code!=='EEXIST')throw error;}
   const info=await stat(file);
   if(!info)continue;
   checkFile(info);
   if(info.size>16)throw conflict();
   const reader=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   let pid;
   try{pid=Number(await reader.readFile('utf8'));}finally{await reader.close();}
   if(!Number.isSafeInteger(pid)||pid<=0)throw conflict();
   try{process.kill(pid,0);throw conflict();}
   catch(error){if(error.code!=='ESRCH')throw conflict();}
   await this.discard(file,info);
  }
  throw conflict();
 }
 async migrateLocal(guard){
  if(!await this.checkDirectory(false,true))return;
  const pending=await stat(this.pending);
  const migrate=this.production&&await stat(this.legacy)&&references(await this.list(),true).size;
  if(!pending&&!migrate)return;
  try{
   const release=await this.lock();
   try{
    if(migrate)await this.moveLocal(await this.read(this.sources),guard);
    if(pending)await this.retryCleanup({guard});
   }finally{await release().catch(()=>{});}
  }catch(error){
   if(pending)setCleanupPending(this.root,'custom-local',true);
   if(migrate)setCleanupPending(this.root,'custom-file',true);
   throw error;
  }
 }
 async moveLocal(source,guard){
  if(!this.production)return;
  const active=references(source.data,true);
  if(!active.size||!await stat(this.legacy))return;
  const sourceValid=()=>guard?.()!==false&&matches(this.sources,source.info);
  let current=await this.read(this.credentials);
  try{
   const marker=await stat(this.cutover);
   if(marker)checkFile(marker);
   if(marker&&!current.info){
    setCleanupPending(this.root,'custom-file',true);
    return;
   }
   let old;
   if(!current.info){
    old=await this.read(this.legacy);
    if(!old.info)return;
    const entries={};
    for(const [id,owner] of active){
     const item=old.data.entries[id];
     if(!owned(item,owner))throw unsafe();
     entries[id]=item;
    }
    const staged={version:1,entries};
    await this.replace(this.credentials,undefined,staged,sourceValid,{file:this.legacy,info:old.info});
    const verified=await this.read(this.credentials);
    if(!verified.info||!isDeepStrictEqual(verified.data,staged))throw unsafe();
    current=verified;
   }
   const dependency={file:this.credentials,...current};
   if(!marker)await this.replace(this.cutover,undefined,{version:1},sourceValid,dependency);
   old??=await this.read(this.legacy);
   if(!old.info)return;
   const remaining={...old.data.entries};
   for(const [id,owner] of active){
    if(owned(remaining[id],owner)&&isDeepStrictEqual(remaining[id],current.data.entries[id]))delete remaining[id];
   }
   await this.checkDependency(dependency);
   if(!sourceValid())throw conflict();
   if(!Object.keys(remaining).length){
    await this.discard(this.legacy,old.info,()=>sourceValid()&&matches(this.credentials,current.info));
    if(await stat(this.legacy))throw conflict();
    setCleanupPending(this.root,'custom-file',false);
   }else{
    if(!isDeepStrictEqual(remaining,old.data.entries))await this.replace(this.legacy,old.info,{version:1,entries:remaining},sourceValid,dependency);
    setCleanupPending(this.root,'custom-file',true);
   }
  }catch(error){
   setCleanupPending(this.root,'custom-file',true);
   if(!current.info)throw error?.code==='CUSTOM_STORAGE_CONFLICT'?conflict():unsafe();
  }
 }
 async publish(before,after,created,guard){
  const release=await this.lock();
  try{
   const source=await this.read(this.sources);
   if(!isDeepStrictEqual(source.data,before))throw conflict();
   validateSources(after);
   await this.moveLocal(source,guard);
   const active=references(after),previous=references(before);
   const retired=[...previous.keys()].filter(id=>!active.has(id));
   const added=Object.keys(created);
   if(!added.length&&!retired.length)return await this.replace(this.sources,source.info,after,guard);
   const vault=await this.read(this.credentials);
   for(const id of added)if(!owned(created[id],active.get(id))||Object.hasOwn(vault.data.entries,id))throw conflict();
   const pending=await this.read(this.pending);
   for(const id of retired){
    const item=vault.data.entries[id];
    if(owned(item,previous.get(id)))pending.data.entries[id]=fingerprint(id,item);
   }
   for(const id of added)pending.data.entries[id]=fingerprint(id,created[id]);
   const dependency={file:this.sources,info:source.info};
   await this.replace(this.pending,pending.info,pending.data,guard,dependency);
   try{
    let verified=vault;
    if(added.length){
     const staged={version:1,entries:{...vault.data.entries,...created}};
     validateVault(staged);
     await this.replace(this.credentials,vault.info,staged,guard,dependency);
     verified=await this.read(this.credentials);
     if(!isDeepStrictEqual(verified.data,staged))throw unsafe();
    }
    await this.replace(this.sources,source.info,after,guard,{file:this.credentials,...verified});
   }finally{await this.retryCleanup({initial:!source.info&&!pending.info});}
  }finally{await release().catch(()=>{});}
 }
 async retryCleanup({guard,initial=false}){
  try{
   await this.cleanup(guard,initial);
   setCleanupPending(this.root,'custom-local',false);
  }catch{setCleanupPending(this.root,'custom-local',true);}
 }
 async cleanup(guard,initial){
  const pending=await this.read(this.pending);
  if(!pending.info)return;
  const source=await this.read(this.sources),active=references(source.data),{info,data}=await this.read(this.credentials);
  let changed=false;
  for(const [id,expected] of Object.entries(pending.data.entries)){
   const item=data.entries[id];
   if(!active.has(id)&&item&&fingerprint(id,item)===expected){
    delete data.entries[id];changed=true;
   }
  }
  if(changed){
   if(!source.info&&!initial)throw conflict();
   const valid=()=>guard?.()!==false&&matches(this.pending,pending.info);
   await this.replace(this.credentials,info,data,valid,{file:this.sources,info:source.info});
  }
  await this.discard(this.pending,pending.info);
  if(await stat(this.pending))throw conflict();
 }
}
