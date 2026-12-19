import {createHash} from 'node:crypto';
import {operationError} from './operation-error.js';
import {CredentialSessions} from './credential-sessions.js';
import {serial} from './store.js';

export const oauthError=message=>Object.assign(new Error(message),{status:401,code:'source_auth_required'});
export function trustedURL(value,domains){
 let url;try{url=new URL(value);}catch{throw Error('授权服务返回了无效地址');}
 if(url.protocol!=='https:'||url.username||url.password||url.port||!domains.some(host=>url.hostname===host||url.hostname.endsWith('.'+host)))throw Error('授权服务返回了不可信地址');
 return url.href;
}
const reference=Symbol('session reference');
const text=value=>typeof value==='string'&&!!value.trim();
export class OAuthAccount {
 constructor({id,name,fetchImpl=fetch,secrets,dataDir,now=Date.now}){
  Object.assign(this,{id,name,fetchImpl,now});
  this.sessions=new CredentialSessions({secrets,key:id+'-oauth',dataDir,validate:session=>this.validSession(session)});
  this.epoch=0;this.silentRecoveryAttempts=0;this.mutate=serial();
  this.lifetime=new AbortController();this.reads=new AbortController();
 }
 validSession(session){
  const id=session?.account?.id;
  return text(this.accessToken(session))&&(text(id)||Number.isSafeInteger(id)&&id>0)
   &&(session.refresh_token==null||typeof session.refresh_token==='string')
   &&(session.expiresAt==null||Number.isFinite(session.expiresAt));
 }
 requestSignal(signal){return AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(30000),...(signal?[signal]:[])]);}
 accessToken(session){return session?.access_token;}
 sessionIdentity(session){return createHash('sha256').update(JSON.stringify([this.id,session.account.id,session.clientId])).digest('hex');}
 accountChanged(){this.onChange?.();}
 beginLogin(){
  if(this.closed)throw oauthError(`${this.name} 来源已关闭`);
  this.cancelPending();return this.pending={epoch:this.epoch,controller:new AbortController()};
 }
 async request(url,{form,token,headers={},signal}={}){
  const response=await this.fetchImpl(url,{method:form?'POST':'GET',redirect:'error',headers:{Accept:'application/json','User-Agent':'Daylight/0.4.0',...(form?{'Content-Type':'application/x-www-form-urlencoded'}:{}),...(token?{Authorization:`Bearer ${token}`} :{}),...headers},...(form?{body:new URLSearchParams(form).toString()}:{}),signal:this.requestSignal(signal)});
  let data;try{data=await response.json();}catch{throw Error(`${this.name} 授权服务返回无效响应`);}
  if(!response.ok&&!data.error)throw Object.assign(Error(`${this.name} 授权请求失败（${response.status}）`),{status:response.status});
  return data;
 }
 scheduleSilentRecovery(epoch){
  if(this.closed||epoch!==this.epoch||this.silentRecoveryTimer||this.silentRecoveryAttempts>=3)return;
  const delay=[1000,2000,4000][this.silentRecoveryAttempts++];
  this.silentRecoveryTimer=setTimeout(()=>{this.silentRecoveryTimer=null;if(this.closed||epoch!==this.epoch||!this.recovery)return;void this.mutate(()=>this.recovery&&epoch===this.epoch?this.readSession({automaticRecovery:true}):undefined).catch(()=>{});},delay);
  this.silentRecoveryTimer.unref?.();
 }
 clearSilentRecovery(){clearTimeout(this.silentRecoveryTimer);this.silentRecoveryTimer=null;this.silentRecoveryAttempts=0;}
 async migrateSavedCredentials(){
  if(this.closed||this.pending)return;
  const signal=AbortSignal.any([this.reads.signal,AbortSignal.timeout(30000)]);
  await this.sessions.get({explicitLegacyOnly:true,interactive:false,signal});
 }
 async readSession({signal,automaticRecovery=false}={}){
  if(this.closed)throw oauthError(`${this.name} 来源已关闭`);
  if(!automaticRecovery&&this.recovery?.code?.startsWith('EKEYCHAIN'))throw Object.assign(new Error(this.recovery.message),{code:this.recovery.code});
  const epoch=this.epoch;
  const readSignal=AbortSignal.any([this.reads.signal,AbortSignal.timeout(30000),...(signal?[signal]:[])]);
  let saved;
  try{saved=await this.sessions.read({signal:readSignal});}
  catch(error){
   if(epoch===this.epoch&&error.code!=='EKEYCHAIN_CANCELLED'){
    this.recovery={code:error.code,message:operationError(error),stage:'storage'};
    if(['EKEYCHAIN_AUTH_FAILED','EKEYCHAIN_INTERACTION_REQUIRED'].includes(error.code))this.scheduleSilentRecovery(epoch);
   }
   throw error;
  }
  if(epoch!==this.epoch)throw oauthError('登录状态已变化，请重新请求');
  let session;try{session=JSON.parse(saved.value);}catch{}
  if(!this.validSession(session)){this.account=null;this.identity=null;throw oauthError(`请在 Daylight 中网页登录 ${this.name}`);}
  session[reference]=saved.current;
  this.account=session.account;this.identity=this.sessionIdentity(session);
  if(this.recovery){this.recovery=null;this.clearSilentRecovery();this.accountChanged();}
  return session;
 }
 session(data,previous={}){
  if(typeof data.access_token!=='string'||!data.access_token||!Number.isFinite(data.expires_in)||data.expires_in<=0)throw oauthError(`${this.name} 未返回有效令牌`);
  return{...previous,access_token:data.access_token,refresh_token:data.refresh_token||previous.refresh_token,id_token:data.id_token||previous.id_token,expiresAt:this.now()+data.expires_in*1000,scope:data.scope??previous.scope};
 }
 async commit(session,epoch,expectedCurrent=session[reference]){return this.mutate(async()=>{
  if(epoch!==this.epoch)throw oauthError('登录状态已变化，请重新请求');
  session.identity=this.sessionIdentity(session);
  const login=this.pending?.epoch===epoch&&expectedCurrent===undefined?this.pending:null;
  const signal=AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(180000),...(login?[login.controller.signal]:[])]);
  const valid=()=>epoch===this.epoch&&!this.closed&&(!login||login===this.pending&&(!login.expiresAt||this.now()<login.expiresAt));
  try{
   await this.sessions.replace(JSON.stringify(session),{interactive:!!login,signal,expectedCurrent,valid,committed:()=>{
     this.recovery=null;this.clearSilentRecovery();this.account=session.account;this.identity=session.identity;
     if(login)login.credentialCommitted=true;
    }});
  }catch(error){
   if(error.code==='AUTH_SUPERSEDED')throw oauthError('登录状态已变化，请重新请求');
   if(epoch===this.epoch&&error.code!=='AUTH_CANCELLED')this.recovery={code:error.code,message:operationError(error,'凭证保存失败，请重新登录'),stage:'storage'};
   throw error;
  }
  return session;
 });}
 async getSession(force=false){
  const epoch=this.epoch,saved=await this.readSession();
  if(!force&&saved.expiresAt>this.now()+60000)return saved;
  if(this.refreshing?.epoch===epoch&&this.refreshing.identity===saved.identity)return this.refreshing.task;
  const task=(async()=>{
   if(!saved.refresh_token)throw oauthError(`${this.name} 登录已过期，请重新网页登录`);
   const data=await this.request(saved.tokenEndpoint,{form:{client_id:saved.clientId,grant_type:'refresh_token',refresh_token:saved.refresh_token,...await this.refreshFields?.(saved)},headers:await this.headers?.()});
   if(data.error)throw oauthError(`${this.name} 续期失败，请重新网页登录`);
   const next=this.session(data,saved);await this.validateRefresh?.(next,saved);
   return this.commit(next,epoch);
  })();this.refreshing={epoch,identity:saved.identity,task};
  try{return await task;}finally{if(this.refreshing?.task===task)this.refreshing=null;}
 }
 cancelPending(){this.epoch++;this.reads.abort();this.reads=new AbortController();this.clearSilentRecovery();this.pending?.controller.abort();this.repairController?.abort();this.pending=null;this.polling=null;this.stopListener?.();}
 async cancel(){if(this.pending?.credentialCommitted)return{status:'authenticated',authorized:true};this.cancelPending();return{status:'cancelled'};}
 async refresh(){await this.getSession(true);return{ok:true};}
 async repair(){
  if(this.repairTask)return this.repairTask;
  const controller=new AbortController(),epoch=this.epoch;
  const signal=AbortSignal.any([controller.signal,this.lifetime.signal,AbortSignal.timeout(180000)]);
  const valid=()=>epoch===this.epoch&&!this.closed&&!signal.aborted;
  this.repairController=controller;
  const task=this.mutate(async()=>{
   try{
    if(!valid())throw oauthError('凭证操作已取消');
    const {session}=await this.sessions.repair({signal,valid});
    if(!valid())throw oauthError('凭证操作已取消');
    this.recovery=null;this.clearSilentRecovery();this.account=session.account;this.identity=this.sessionIdentity(session);
    this.accountChanged();return{ok:true,credentialRepaired:true};
   }catch(error){
    if(signal.aborted&&signal.reason?.name==='TimeoutError')error=Object.assign(new Error('凭证修复超时，未继续更改登录状态，请重试或重新登录'),{code:'EKEYCHAIN_TIMEOUT'});
    if(epoch===this.epoch&&!this.closed&&!['EKEYCHAIN_CANCELLED','AUTH_CANCELLED'].includes(error.code))this.recovery={code:error.code,message:operationError(error,'凭证访问未恢复，请重新登录'),stage:'storage'};
    throw error;
   }
  });
  this.repairTask=task;
  try{return await task;}finally{
   if(this.repairTask===task)this.repairTask=null;
   if(this.repairController===controller)this.repairController=null;
  }
 }
 async logout(){this.cancelPending();return this.mutate(async()=>{const remaining=await this.sessions.logout();this.account=null;this.identity=null;this.recovery=null;this.accountChanged();return{status:'logged_out',...(remaining?{warning:'已退出账号，部分旧凭证暂时无法删除，将在后续登录时重试清理'}:{})};});}
 close(){this.closed=true;this.lifetime.abort();this.cancelPending();}
}

export class DeviceOAuthAccount extends OAuthAccount {
 async deviceRequest(url,fields,signal){return this.request(url,{form:fields,headers:await this.headers?.(),signal});}
 verificationURL(data,config){return trustedURL(data.verification_uri_complete||data.verification_uri,config.domains);}
 publicLogin(p=this.pending){return p?{status:p.status||'pending',url:p.url,userCode:p.userCode,expiresAt:p.expiresAt,interval:p.interval,...(p.error?{error:p.error}:{})}:null;}
 async login(){
  const p=this.beginLogin();
  try{
   const config=await this.flow();if(p!==this.pending)return{status:'cancelled'};
   const data=await this.deviceRequest(config.deviceEndpoint,{client_id:config.clientId,...(config.scope?{scope:config.scope}:{})},p.controller.signal);
   if(p!==this.pending)return{status:'cancelled'};
   if(data.error||typeof data.device_code!=='string'||typeof data.user_code!=='string'||!Number.isFinite(data.expires_in)||data.expires_in<=0)throw Error(`${this.name} 未返回有效授权信息`);
   const interval=Math.max(5,Number(data.interval)||5),url=this.verificationURL(data,config);
   Object.assign(p,{config,deviceCode:data.device_code,userCode:data.user_code,url,expiresAt:this.now()+data.expires_in*1000,interval,nextPoll:this.now()+interval*1000});return this.publicLogin(p);
  }catch(error){if(this.pending!==p)return{status:'cancelled'};this.cancelPending();throw error;}
 }
 async poll(){
  const p=this.pending;if(!p)return null;if(!p.config)return{status:'pending'};
  if(this.now()>=p.expiresAt){this.cancelPending();return{status:'expired'};}
  if(this.polling)return this.polling;if(this.now()<p.nextPoll)return this.publicLogin(p);
  const task=(async()=>{
   p.nextPoll=this.now()+p.interval*1000;
   const data=await this.deviceRequest(p.config.tokenEndpoint,{client_id:p.config.clientId,device_code:p.deviceCode,grant_type:'urn:ietf:params:oauth:grant-type:device_code'},p.controller.signal);
   if(p!==this.pending)return{status:'cancelled'};
   if(data.error==='authorization_pending')return this.publicLogin(p);
   if(data.error==='slow_down'){p.interval+=5;p.nextPoll=this.now()+p.interval*1000;return this.publicLogin(p);}
   if(data.error){this.cancelPending();return{status:({access_denied:'denied',expired_token:'expired'})[data.error]||'failed'};}
   const session=this.session(data);session.account=await this.profile(data,p.config,p.controller.signal);session.clientId=p.config.clientId;session.tokenEndpoint=p.config.tokenEndpoint;
   if(!session.account?.id)throw oauthError(`${this.name} 未返回有效账号`);
   await this.commit(session,p.epoch);if(p!==this.pending)return{status:'cancelled'};this.pending=null;this.accountChanged();return{status:'authenticated',authorized:true};
  })();this.polling=task;try{return await task;}catch(error){if(p!==this.pending)return{status:'cancelled'};throw error;}finally{if(this.polling===task)this.polling=null;}
 }
}
