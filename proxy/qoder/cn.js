import path from 'node:path';
import {serial} from '../shared/store.js';
import {CredentialSessions} from '../shared/credential-sessions.js';
import {sourceSnapshot} from '../shared/contracts.js';
import {checkAccountCatalog} from '../shared/account-catalog.js';
import {operationError} from '../shared/operation-error.js';
import {QoderProvider, loadConfig} from './provider.js';
import {QoderAuth, startAuthorize, pollLogin, refreshCredential} from './auth.js';

export const sourceDescription = {id:'qoder-cn',name:'Qoder CN',authentication:{mode:'browser',operations:['login','poll','cancel','logout','refresh'],requiresStoppedService:true,instruction:'Qoder CN 网页登录'},capabilities:{quota:true,editableSource:false,publicModelNames:{preserveIdSuffix:true}},nativeProtocols:['chat']};
export function loadCNConfig(dataDir) {
 const base=loadConfig(dataDir, {});
 return {...base,compatUrl:'https://gateway.qoder.com.cn',openapiUrl:'https://openapi.qoder.com.cn',loginUrl:'https://qoder.cn/device/selectAccounts',challengeMethodInPoll:true,accountFile:path.join(dataDir,'qoder-cn','account.json')};
}

function validAccount(account){
 const c=account?.credential;
 return typeof c?.access==='string'&&!!c.access.trim()&&typeof c.uid==='string'&&!!c.uid.trim()
  &&(c.refresh==null||typeof c.refresh==='string')&&(c.expires==null||Number.isFinite(c.expires));
}
const recoveryFor=error=>({code:error.code,message:operationError(error,'Qoder CN 凭证不可用，请重新登录'),stage:'storage'});

export class CNAccountStore {
 constructor({dataDir,secrets}={}){
  this.sessions=new CredentialSessions({secrets,key:'qoder-cn-oauth',dataDir,validate:validAccount});
  this.run=serial();this.loaded=false;this.current=null;
 }
 cancelLoad(){this.loading?.controller.abort();this.loading=null;}
 accept(account,reference){this.cancelLoad();this.current=account;this.reference=reference;this.loaded=true;this.recovery=null;}
 async load(){
  if(this.loaded)return this.current;
  if(this.loading)return this.loading.task;
  if(this.recovery)throw Object.assign(new Error(this.recovery.message),{code:this.recovery.code});
  const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]);
  const task=this.sessions.read({signal}).then(({current,value})=>{
   if(signal.aborted)throw Object.assign(new Error('凭证读取已取消'),{code:'EKEYCHAIN_CANCELLED'});
   const account=value===undefined?null:this.sessions.parse(value);
   this.accept(account,current);return account;
  });
  this.loading={controller,task};
  try{return await task;}
  catch(error){if(!controller.signal.aborted&&error.code!=='EKEYCHAIN_CANCELLED')this.recovery=recoveryFor(error);throw error;}
  finally{if(this.loading?.task===task)this.loading=null;}
 }
 async require(){const value=await this.load();if(!value)throw Object.assign(new Error('请先登录 Qoder CN'),{status:401});return value;}
 async save(account,{renewing,...options}={}){
  if(renewing&&renewing!==this.current)throw new Error('登录状态已变化，请重新请求');
  try{
   await this.sessions.replace(JSON.stringify(account),{...options,expectedCurrent:renewing?this.reference:undefined,
    committed:reference=>{this.accept(account,reference);options.committed?.();}});
  }catch(error){
   if(error.code==='AUTH_SUPERSEDED'){this.loaded=false;this.current=null;this.reference=null;}
   throw error;
  }
 }
 async logout(){return this.run(async()=>{this.cancelLoad();const remaining=await this.sessions.logout();this.accept(null,null);return remaining;});}
}

class CNAuth extends QoderAuth {
 constructor(options){super(options);this.epoch=0;this.lifetime=new AbortController();}
 get recovery(){return this.accounts.recovery;}
 async login(){
  if(this.lifetime.signal.aborted)throw new Error('Qoder CN 来源已关闭');
  this.cancelPending();
  const login=startAuthorize(this.config);
  this.pending={...login,controller:new AbortController(),epoch:this.epoch};
  return {url:login.url,expiresAt:login.expiresAt};
 }
 async poll(){
  const pending=this.pending;if(!pending||Date.now()>pending.expiresAt){await this.cancel();throw Object.assign(new Error('登录链接已过期，请重新登录'),{status:400});}
  if(this.polling)return this.polling;
  const task=(async()=>{
   const fetchImpl=(url,options)=>this.fetchImpl(url,{...options,signal:AbortSignal.any([pending.controller.signal,this.lifetime.signal,AbortSignal.timeout(30000)])});
   const account=await pollLogin(this.http,this.config,pending,fetchImpl);
   if(!account)return {authorized:false};
   return this.accounts.run(async()=>{
    if(this.pending!==pending||pending.epoch!==this.epoch)return {authorized:false,status:'cancelled'};
    const signal=AbortSignal.any([pending.controller.signal,this.lifetime.signal,AbortSignal.timeout(180000)]);
    await this.accounts.save(account,{interactive:true,verifyInteractive:false,signal,
     valid:()=>this.pending===pending&&pending.epoch===this.epoch&&Date.now()<pending.expiresAt,
     committed:()=>{this.pending=null;this.epoch++;this.onChange();}});
    return {authorized:true};
   });
  })();this.polling=task;try{return await task;}finally{if(this.polling===task)this.polling=null;}
 }
 cancelPending(){this.epoch++;this.accounts.cancelLoad();this.polling=null;this.pending?.controller.abort();this.repairController?.abort();this.pending=null;}
 async cancel(){this.cancelPending();return {ok:true,status:'cancelled'};}
 async refresh(){const epoch=this.epoch;await this.accounts.run(async()=>{
  if(epoch!==this.epoch||this.lifetime.signal.aborted)throw new Error('登录状态已变化，请重新请求');
  const account=await this.accounts.require();
  const credential=await refreshCredential(this.http,account.credential);
  await this.accounts.save({...account,credential},{renewing:account,signal:AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(30000)]),valid:()=>epoch===this.epoch});
 });return {ok:true};}
 async repair(){
  if(this.repairing)return this.repairing;
  const epoch=this.epoch,controller=new AbortController();this.repairController=controller;
  const signal=AbortSignal.any([controller.signal,this.lifetime.signal,AbortSignal.timeout(180000)]),valid=()=>epoch===this.epoch&&!signal.aborted;
  const task=this.accounts.run(async()=>{
   const {session,current}=await this.accounts.sessions.repair({signal,valid});
   if(!valid())throw Object.assign(new Error('凭证修复已取消'),{code:'AUTH_CANCELLED'});
   this.accounts.accept(session,current);this.onChange();return {ok:true,credentialRepaired:true};
  });this.repairing=task;
  try{return await task;}catch(error){
   if(signal.aborted&&signal.reason?.name==='TimeoutError')error=Object.assign(new Error('凭证修复超时，请重试或重新登录'),{code:'EKEYCHAIN_TIMEOUT'});
   if(epoch===this.epoch&&!this.lifetime.signal.aborted&&!['EKEYCHAIN_CANCELLED','AUTH_CANCELLED'].includes(error.code))this.accounts.recovery=recoveryFor(error);
   throw error;
  }
  finally{if(this.repairing===task)this.repairing=null;if(this.repairController===controller)this.repairController=null;}
 }
 async logout(){this.cancelPending();const remaining=await this.accounts.logout();this.onChange();return {ok:true,...(remaining?{warning:'已退出账号，部分旧凭证暂无法删除。'}:{})};}
 close(){this.lifetime.abort();this.cancelPending();}
}

export class QoderCNProvider extends QoderProvider {
 constructor(config,http,accounts){
  super(config,http,accounts);this.auth=new CNAuth({accounts,http,config,fetchImpl:http.fetchImpl,onChange:()=>this.clear()});
  for(const key of ['mediaOwns','mediaLoginError','mediaModels','setMediaModel','executeMedia'])delete this[key];
 }
 snapshot(){const c=this.accounts.current?.credential;const requiresStoppedService=!!c||!this.accounts.loaded||!!this.accounts.recovery;return {...sourceSnapshot({...sourceDescription,authentication:{...sourceDescription.authentication,requiresStoppedService},identityKey:this.accounts.current?.id,configured:!!c,connected:!!this.cache&&!this.lastError,error:this.lastError,checkedAt:this.cache?.at,catalogIdentityKey:this.cache?.identity}),account:c?{login:[c.organizationName,c.uid].filter(Boolean).join(' · ')}:undefined};}
 async status(force=false){return checkAccountCatalog(this,force);}
 async catalog(account,force=false){const epoch=this.auth.epoch;const result=await super.catalog(account,force);if(epoch!==this.auth.epoch)throw Object.assign(new Error('Qoder CN 账号已切换，请重新请求'),{status:401});return result;}
 async ready(){
  let account=await this.accounts.require();
  if(account.credential.expires<Date.now()+60000){await this.auth.refresh();account=await this.accounts.require();}
  return account;
 }
 close(){this.auth.close();super.close();}
}
