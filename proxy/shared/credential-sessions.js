import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {lstatSync,renameSync} from 'node:fs';
import {mkdir,unlink,writeFile} from 'node:fs/promises';
import {readJson,serial} from './store.js';
import {Secrets} from './secrets.js';
import {isProductionDataDir,readCredential,writeCredential,deleteCredential,setCleanupPending} from './credential-files.js';

const cancelled=()=>Object.assign(new Error('凭证操作已取消'),{code:'EKEYCHAIN_CANCELLED'});
const superseded=()=>Object.assign(new Error('凭证状态已变化，请重新请求'),{code:'AUTH_SUPERSEDED'});
const invalid=()=>Object.assign(new Error('凭证引用文件无效，原文件已保留'),{code:'CREDENTIAL_STORAGE_INVALID',status:500});
const verifyFailed=()=>Object.assign(new Error('凭证保存校验失败，请重试登录'),{code:'EKEYCHAIN_VERIFY'});
const authRequired=error=>['EKEYCHAIN_AUTH_FAILED','EKEYCHAIN_INTERACTION_REQUIRED'].includes(error.code);
const ownedKeys=new Set(['agy','codex','copilot','grok','kimi','workbuddy','qoder-cn'].map(id=>id+'-oauth'));
const local=id=>id?.startsWith('local-');
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const versions=new WeakMap();
const transitions=new Map();

function enqueue(file,run){
 const task=(transitions.get(file)||Promise.resolve()).then(run);
 const done=()=>{if(transitions.get(file)===tail)transitions.delete(file);};
 const tail=task.then(done,done);
 transitions.set(file,tail);
 return task;
}

export class CredentialSessions {
 constructor({secrets,key,dataDir,legacySecrets,validate}){
  if(typeof key!=='string'||!/^[a-z][a-z0-9-]*-oauth$/.test(key)||local(key))throw invalid();
  this.key=key;this.validate=validate;this.injected=!!secrets;
  if(!secrets)dataDir??=process.env.WORKBENCH_DATA_DIR||path.join(os.homedir(),'Library/Application Support/Daylight');
  this.dataDir=dataDir&&path.resolve(dataDir);
  this.file=this.dataDir&&path.join(this.dataDir,'proxy/credentials',key+'.json');
  this.mutate=this.file?run=>enqueue(this.file,run):serial();
  this.secrets=secrets||(ownedKeys.has(key)&&isProductionDataDir(this.dataDir)?new Secrets():undefined);
  this.legacySecrets=legacySecrets;
 }
 owned(id){
  if(typeof id!=='string'||this.injected&&local(id))return false;
  if(id===this.key)return true;
  const prefix=(local(id)?'local-':'')+this.key+'-';
  return id.startsWith(prefix)&&uuid.test(id.slice(prefix.length));
 }
 check({current,retired}){
  if(!(current===null||this.owned(current))||!Array.isArray(retired)||!retired.every(id=>this.owned(id)))throw invalid();
  return {current,retired};
 }
 version(){
  for(const dir of [this.dataDir,path.dirname(path.dirname(this.file)),path.dirname(this.file)]){
   const info=lstatSync(dir,{throwIfNoEntry:false});
   if(!info)return;
   if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o022))throw invalid();
  }
  const info=lstatSync(this.file,{throwIfNoEntry:false,bigint:true});
  if(!info)return;
  if(!info.isFile()||Number(info.uid)!==process.getuid()||info.nlink!==1n||(info.mode&0o022n))throw invalid();
  return [info.dev,info.ino,info.ctimeNs,info.size].join('/');
 }
 async state(){
  const version=this.file&&this.version();
  const stored=this.file?(version===undefined?undefined:await readJson(this.file)):this.memory;
  if(this.file&&version!==this.version())throw superseded();
  if(stored===undefined&&version===undefined)return {current:this.secrets?this.key:null,retired:[]};
  const state=this.check(stored||{});
  versions.set(state,version);
  return state;
 }
 async publish(state,expected,guard=()=>{}){
  const refs=this.check(state);
  if(!this.file){guard();this.memory=refs;return;}
  const previous=expected?versions.get(expected):this.version();
  const temporary=this.file+'.'+randomUUID()+'.tmp';
  if(previous!==this.version())throw superseded();
  await mkdir(path.dirname(this.file),{recursive:true,mode:0o700});
  try{
   await writeFile(temporary,JSON.stringify(refs,null,2),{mode:0o600,flag:'wx'});
   if(previous!==this.version())throw superseded();
   guard();
   renameSync(temporary,this.file);
  }catch(error){await unlink(temporary).catch(()=>{});throw error;}
 }
 pending(value){if(this.dataDir&&!this.injected)setCleanupPending(this.dataDir,'session-'+this.key,value);}
 parse(raw){
  let value;try{value=JSON.parse(raw);}catch{}
  if(!value||!this.validate?.(value))throw Object.assign(new Error('没有可恢复的有效凭证，请重新登录'),{status:401,code:'CREDENTIAL_INVALID'});
  return value;
 }
 async readLocal(id){
  if(!local(id)||!this.owned(id))throw invalid();
  let value;
  try{value=await readCredential(this.dataDir,id+'.json');}
  catch(error){
   if(error.code!=='CREDENTIAL_STORAGE_INVALID')throw error;
  }
  if(!this.validate?.(value))throw Object.assign(new Error('本地登录凭证缺失或无效，请重新登录'),{status:401,code:'CREDENTIAL_INVALID'});
  return JSON.stringify(value);
 }
 async get(options){return (await this.read(options)).value;}
 async read({signal,interactive=false,explicitLegacyOnly=false}={}){
  if(explicitLegacyOnly&&(this.injected||!this.secrets))return {};
  if(signal?.aborted)throw cancelled();
  const snapshot=await this.mutate(async()=>{
   const {current,retired}=await this.state();
   if(signal?.aborted)throw cancelled();
   if(explicitLegacyOnly&&!current?.startsWith(this.key+'-'))return {};
   this.pending(retired.length>0);
   if(current&&!local(current))return {current};
   const value=current?await this.readLocal(current):undefined;
   if(retired.length&&!this.cleanupAttempted)await this.tryCleanup();
   return {current,value};
  });
  if(signal?.aborted)throw cancelled();
  const {current}=snapshot;
  if(!current||local(current))return snapshot;
  if(!this.secrets)throw Object.assign(new Error('隔离数据目录不能读取旧凭证，请重新登录'),{status:401,code:'CREDENTIAL_UNAVAILABLE'});
  if(this.injected&&!this.legacySecrets&&!this.secrets.previous)return {current,value:await this.secrets.get(current,{interactive,signal})};
  try{return await this.migrate(current,interactive&&!explicitLegacyOnly,signal);}
  catch(error){
   if(signal?.aborted)throw cancelled();
   if(explicitLegacyOnly){
    if(error.code==='AUTH_SUPERSEDED')return {};
    throw error;
   }
   if((await this.state()).current===current)throw error;
   return this.read({signal});
  }
 }
 migrate(id,interactive,signal){
  const key=id+'/'+interactive,flights=this.migrations??=new Map();
  let flight=flights.get(key);
  if(!flight||flight.controller.signal.aborted){
   const controller=new AbortController();
   flight={controller,readers:0};flights.set(key,flight);
   flight.task=this.readLegacy(id,interactive,controller.signal).finally(()=>{if(flights.get(key)===flight)flights.delete(key);});
  }
  flight.readers++;
  const abort=()=>{if(--flight.readers===0)flight.controller.abort();};
  signal?.addEventListener('abort',abort,{once:true});
  return flight.task.finally(()=>{
   signal?.removeEventListener('abort',abort);
   if(signal?.aborted)throw cancelled();
  });
 }
 async readLegacy(id,interactive,signal){
  if((await this.state()).current!==id)throw superseded();
  if(signal.aborted)throw cancelled();
  let value;
  try{
   value=await this.secrets.get(id,{interactive:false,signal,timeoutMs:4000});
   if(this.injected)return {current:id,value};
  }catch(error){
   if(signal.aborted)throw cancelled();
   if(!authRequired(error))throw error;
   this.knownLegacy=id;
   const previous=this.legacySecrets??this.secrets.previous?.(this.dataDir);
   if(previous)try{value=await previous.get(id,{interactive:false,signal,timeoutMs:4000});}catch{if(signal.aborted)throw cancelled();}
   if(value===undefined){
    if(!interactive)throw error;
    if((await this.state()).current!==id)throw superseded();
    if(signal.aborted)throw cancelled();
    value=await this.secrets.get(id,{interactive:true,signal});
    if(this.injected)return {current:id,value};
   }
  }
  if(signal.aborted)throw cancelled();
  if(value===undefined){
   if((await this.state()).current!==id)throw superseded();
   return {current:id,value};
  }
  this.knownLegacy=id;
  const current=await this.replace(value,{signal,timeoutMs:4000,expectedCurrent:id});
  return {current,value};
 }
 async repair({signal,valid}){
  const {value,current}=await this.read({interactive:true,signal});
  const session=this.parse(value);
  const verified=this.injected?await this.replace(value,{interactive:true,verifyInteractive:false,signal,valid,expectedCurrent:current}):current;
  return {current:verified,session};
 }
 replace(value,options){return this.mutate(()=>this.replaceBody(value,options));}
 async replaceBody(value,{interactive=false,verifyInteractive=interactive,valid=()=>true,signal,committed=()=>{},timeoutMs,expectedCurrent}={}){
  const guard=()=>{
   if(signal?.aborted)throw cancelled();
   if(!valid())throw Object.assign(new Error('登录已取消'),{code:'AUTH_CANCELLED'});
  };
  guard();
  const session=(this.validate||!this.injected)?this.parse(value):undefined;
  const state=await this.state(),next=(this.injected?'':'local-')+this.key+'-'+randomUUID();
  if(expectedCurrent!==undefined&&state.current!==expectedCurrent)throw superseded();
  const prior=this.prior(state);
  const staged={current:state.current,retired:[...new Set([...state.retired,next])]};
  await this.publish(staged,state,guard);
  try{
   const before=await this.state();
   if(before.current!==state.current||JSON.stringify(before.retired)!==JSON.stringify(staged.retired))throw superseded();
   guard();
   if(this.injected){
    await this.secrets.set(next,value,{interactive,signal,timeoutMs});
    if(await this.secrets.get(next,{interactive:verifyInteractive,signal,timeoutMs})!==value)throw verifyFailed();
   }else{
    await writeCredential(this.dataDir,next+'.json',session);
    if(await this.readLocal(next)!==JSON.stringify(session))throw verifyFailed();
   }
   guard();
   await this.publish({current:next,retired:[...new Set([...state.retired,...prior])]},before,guard);
   committed(next);
  }catch(error){
   await this.tryCleanup(next);
   throw error;
  }
  await this.tryCleanup();
  return next;
 }
 prior(state){return state.current&&(this.injected||versions.has(state)||this.knownLegacy===state.current)?[state.current]:[];}
 cleanup(){return this.mutate(()=>this.cleanupBody());}
 async tryCleanup(staged){
  try{return await this.cleanupBody(staged);}
  catch{this.pending(true);return undefined;}
 }
 async cleanupBody(staged){
  if(!staged)this.cleanupAttempted=true;
  const state=await this.state();
  const pending=[...new Set(state.retired)].filter(id=>id!==state.current);
  const selected=staged?pending.filter(id=>id===staged):pending.slice(0,4);
  const retired=pending.filter(id=>!selected.includes(id));
  for(const id of selected){
   if(this.file&&versions.get(state)!==this.version())throw superseded();
   try{
    if(local(id))await deleteCredential(this.dataDir,id+'.json');
    else if(this.secrets)await this.secrets.delete(id,{interactive:false,timeoutMs:1000});
    else retired.push(id);
   }catch{retired.push(id);}
  }
  if(JSON.stringify(retired)!==JSON.stringify(state.retired))await this.publish({current:state.current,retired},state);
  this.pending(retired.length>0);
  return retired.length;
 }
 logout(){return this.mutate(async()=>{
  const state=await this.state();
  const retired=[...new Set([...state.retired,...this.prior(state)])];
  await this.publish({current:null,retired},state);
  return (await this.tryCleanup())??retired.length;
 });}
}
