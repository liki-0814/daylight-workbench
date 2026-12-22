import {customSettingFields,modelUnion,validateModels,parseModels} from './models.js';
import {CustomProvider} from './provider.js';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readJson,writeJson,serial} from '../shared/store.js';
import {invalid} from '../shared/protocol.js';
import {isDeepStrictEqual} from 'node:util';
import {CustomCredentialStore,localRef,parseHeaders,unavailable,validKey} from './credential-store.js';
import {Secrets} from '../shared/secrets.js';
import {setCleanupPending} from '../shared/credential-files.js';
import {AdaptivePromptCache} from '../shared/adaptive-prompt-cache.js';
const paths={chat:'chat/completions',responses:'responses',messages:'messages'};
const secretId=(s,k)=>k.credentialId?`${s.id}:credential:${k.credentialId}`:k.id==='default'?s.id:`${s.id}:key:${k.id}`;
const headerSecretId=s=>s.headerCredentialId?`${s.id}:headers:${s.headerCredentialId}`:`${s.id}:headers`;
const migrationRead={interactive:false,timeoutMs:4000};
const authorizationBudgetMs=45000;
const needsMigration=key=>key.hasKey===true&&!localRef(key.credentialId);
const migrationError=(status,code,message)=>Object.assign(new Error(message),{status,code});
const migrationBusy=()=>migrationError(409,'CUSTOM_MIGRATION_BUSY','已有凭据正在迁移，请等待完成');
const migrationConflict=()=>migrationError(409,'CUSTOM_KEY_CHANGED','来源或 Key 已变化，请刷新后重试');
const migrationTimeout=()=>migrationError(504,'EKEYCHAIN_TIMEOUT','授权迁移超时，请重试或重新填写该 Key');
const migrationCancelled=()=>migrationError(409,'EKEYCHAIN_CANCELLED','已取消授权迁移，可重试或重新填写该 Key');

async function silentOperation(helper,action,id,remaining,signal){
 const timeoutMs=Math.min(action==='delete'?1000:migrationRead.timeoutMs,remaining);
 if(timeoutMs<=0||signal?.aborted)throw unavailable();
 const timeout=AbortSignal.timeout(timeoutMs),limit=signal?AbortSignal.any([signal,timeout]):timeout;
 return callHelper(helper,action,id,{interactive:false,timeoutMs,signal:limit});
}
async function callHelper(helper,action,id,options){
 const {signal}=options;
 signal.throwIfAborted();
 let cancel;
 const aborted=new Promise((_,reject)=>{cancel=()=>reject(signal.reason);signal.addEventListener('abort',cancel,{once:true});});
 try{return await Promise.race([helper[action](id,options),aborted]);}
 finally{signal.removeEventListener('abort',cancel);}
}
const legacyKey=s=>({id:'default',enabled:true,hasKey:!!s.hasKey,models:s.models||[]});
const normalize=s=>{const keys=s.keys||[legacyKey(s)];return{...s,keys,hasKey:keys.some(k=>k.enabled!==false&&k.hasKey),models:modelUnion(keys)};};
export class CustomSources {
 constructor({dataDir,fetchImpl=fetch,secrets,keychain=secrets,legacySecrets,getPort=()=>4319,getManagementPort=()=>Number(process.env.PORT||4318),promptCache=new AdaptivePromptCache({file:path.join(dataDir,'custom-proxy/prompt-cache.json')}),now=Date.now}){
  Object.assign(this,{dataDir,fetchImpl,secrets,keychain,legacySecrets,getPort,getManagementPort,promptCache,now});
  if(!secrets)this.store=new CustomCredentialStore(dataDir);
  this.file=path.join(dataDir,'custom-proxy/sources.json');this.mutate=serial();this.affinities=new Map();this.cooldowns=new Map();
 }
 async stored(){return this.store?this.store.list():readJson(this.file,[]);}
 async list({migrationStatus=false}={}){
  return (await this.stored()).map(source=>{
   const s=normalize(source);
   if(migrationStatus)s.keys=s.keys.map(key=>({...key,needsMigration:needsMigration(key)}));
   return {...s,settingFields:customSettingFields};
  });
 }
 url(source,endpoint){let u;try{u=new URL(source.baseUrl);}catch{throw invalid('Base URL 无效');}if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw invalid('Base URL 需为不含账号、查询参数的 HTTP(S) 地址');
  const port=Number(u.port||(u.protocol==='https:'?443:80)),localPorts=new Set([this.getPort(),this.getManagementPort()].map(Number));
  const local=['localhost','127.0.0.1','[::1]','0.0.0.0'].includes(u.hostname)&&localPorts.has(port);
  if(local)throw invalid('上游不能指向 Daylight 自身');
  return u.href.replace(/\/$/,'')+'/'+endpoint.replace(/^\//,'');}
 async save(input,{preview=false,validateOnly=false}={}){return this.mutate(async()=>{
  const list=await this.stored(),saved=list.find(s=>s.id===input.id),old=saved&&normalize(saved);if(input.id&&!old)throw invalid('来源不存在');
  const s={revision:randomUUID(),id:old?.id||randomUUID(),name:String(input.name||'').trim(),baseUrl:String(input.baseUrl||'').trim().replace(/\/$/,''),protocol:input.protocol,auth:input.auth||'bearer',enabled:input.enabled!==false,hasHeaders:old?.hasHeaders||false,...(old?.headerCredentialId?{headerCredentialId:old.headerCredentialId}:{}),endpoint:input.endpoint||'',modelsEndpoint:input.modelsEndpoint||'models',defaultMaxTokens:input.defaultMaxTokens||undefined};
  if(!s.name||s.name.length>100||!paths[s.protocol]||!['bearer','x-api-key','none'].includes(s.auth))throw invalid('来源配置无效');
  if(s.defaultMaxTokens!==undefined&&(!Number.isSafeInteger(s.defaultMaxTokens)||s.defaultMaxTokens<1))throw invalid('默认输出预算需为正整数');
  for(const endpoint of [s.endpoint,s.modelsEndpoint])if(endpoint&&(!/^[a-zA-Z0-9_./-]+$/.test(endpoint)||endpoint.includes('..')))throw invalid('端点路径只能填写相对路径');
  this.url(s,s.endpoint||paths[s.protocol]);
  const draft=input.keys??old?.keys??[legacyKey({models:input.models})];
  if(!Array.isArray(draft)||!draft.length||draft.length>50||draft.some(k=>!k||typeof k!=='object'))throw invalid('Key 列表无效，需配置 1–50 个 Key');
  const aggregate=input.models===undefined?undefined:validateModels(input.models),seen=new Set(),pending=[];
  s.keys=draft.map((k,i)=>{const id=k.id||randomUUID(),prior=old?.keys.find(n=>n.id===id);
   if(typeof id!=='string'||! /^[a-zA-Z0-9_-]{1,100}$/.test(id)||seen.has(id))throw invalid('Key 标识无效或重复');seen.add(id);
   const models=validateModels(k.models??prior?.models??[]);
   const key={id,enabled:k.enabled!==false,hasKey:!!prior?.hasKey,models,...(prior?.credentialId?{credentialId:prior.credentialId}:{})};
   const value=i===0&&input.apiKey?input.apiKey:k.apiKey,clear=!!(i===0&&input.clearKey||k.clearKey);
   if(value!==undefined&&value!==''&&!validKey(value))throw invalid('API Key 无效');
   if(clear)key.hasKey=false;if(value)key.hasKey=true;
   if(!validateOnly&&s.enabled&&key.enabled&&s.auth!=='none'&&!key.hasKey)throw invalid(`请填写 Key ${i+1} 的 API Key，或移除此 Key`);
   pending.push({key,value,clear});return key;
  });
  if(aggregate){
   if(s.keys.length===1&&(!old||old.keys.length===1))s.keys[0].models=aggregate;
   else{
    const baseline=new Map(modelUnion(s.keys).map(m=>[m.id,m]));
    const aliases=new Map(),edits=new Map();
    for(const key of s.keys)for(const m of key.models)aliases.set(m.upstreamId,m.id);
    for(const row of aggregate){
     let original=baseline.get(row.id);
     if(original?.upstreamId!==row.upstreamId)original=baseline.get(aliases.get(row.upstreamId));
     if(!original)continue;
     const fields={id:row.id};
     for(const field of [...customSettingFields,'referenceId','manualCapacities','contextLimit','outputLimit','isReasoning']){
      if(field in row&&!isDeepStrictEqual(row[field],original?.[field]))fields[field]=row[field];
     }
     if(original?.reasoningEfforts?.length&&row.isReasoning!==undefined&&!row.reasoningEfforts)fields.reasoningEfforts=undefined;
     if(original?.effort&&!row.effort)fields.effort=undefined;
     edits.set(original.id,fields);
    }
    for(const key of s.keys)key.models=key.models.filter(m=>edits.has(m.id)).map(m=>{
     const fields=edits.get(m.id),merged={...m,...fields};
     if(merged.effort&&'reasoningEfforts' in fields&&!merged.reasoningEfforts?.includes(merged.effort))delete merged.effort;
     return merged;
    });
   }
  }
  s.models=modelUnion(s.keys);s.hasKey=s.keys.some(k=>k.enabled&&k.hasKey);
  const extra=input.extraHeaders?parseHeaders(input.extraHeaders):undefined;
  if(validateOnly)return{source:s};
  if(preview)return{source:s,credentials:pending,extraHeaders:extra,clearHeaders:input.clearHeaders};
  if(input.clearHeaders){s.hasHeaders=false;delete s.headerCredentialId;}
  await this.writeCredentials(list,s,pending,{headerValue:extra&&JSON.stringify(extra)});
  for(const id of this.cooldowns.keys())if(id.startsWith(s.id+':'))this.cooldowns.delete(id);
  return s;
 });}
 async writeCredentials(list,s,pending,{headerValue,guard}={}){
  const old=list.find(x=>x.id===s.id),priorKeys=old?.keys||(old?[legacyKey(old)]:[]);
  const created={},writes=new Map();
  for(const {key,value,clear} of pending){
   if(value){
    if(this.store){
     key.credentialId='local-'+randomUUID();
     created[key.credentialId]={sourceId:s.id,keyId:key.id,value};
    }else{
     if(priorKeys.some(k=>k.id===key.id))key.credentialId=randomUUID();
     writes.set(secretId(s,key),value);
    }
   }else if(clear)delete key.credentialId;
  }
  if(headerValue!==undefined){
   s.hasHeaders=true;
   if(this.store){
    s.headerCredentialId='local-'+randomUUID();
    created[s.headerCredentialId]={sourceId:s.id,keyId:null,value:headerValue};
   }else{
    if(old?.hasHeaders||old?.headerCredentialId)s.headerCredentialId=randomUUID();
    writes.set(headerSecretId(s),headerValue);
   }
  }
  const next=old?list.map(x=>x.id===s.id?s:x):[...list,s];
  if(this.store)return this.store.publish(list,next,created,guard);

  const options=guard?migrationRead:undefined,attempted=[];
  try{
   for(const [id,value] of writes){
    attempted.push(id);
    await this.secrets.set(id,value,options);
    if(guard&&await this.secrets.get(id,options)!==value)throw Object.assign(new Error('凭证迁移读回校验失败'),{code:'EKEYCHAIN_VERIFY'});
   }
   guard?.();
   await writeJson(this.file,next);
  }catch(error){
   const persisted=await readJson(this.file,null).catch(()=>null);
   if(persisted){
    const active=new Set(persisted.flatMap(source=>[...(source.keys||[legacyKey(source)]).map(key=>secretId(source,key)),headerSecretId(source)]));
    await Promise.allSettled(attempted.filter(id=>!active.has(id)).map(id=>this.secrets.delete(id)));
   }
   throw error;
  }
  for(const key of priorKeys)if(key.hasKey&&!s.keys.some(k=>k.id===key.id&&k.hasKey))await this.secrets.delete(secretId(old,key));
  if(old?.hasHeaders&&!s.hasHeaders)await this.secrets.delete(headerSecretId(old));
 }
 legacyHelper(){
  if(!this.keychain&&!this.store?.production)throw unavailable();
  return this.keychain??=new Secrets();
 }
 async legacyValue(id,remaining,signal){
  try{
   const value=await silentOperation(this.legacyHelper(),'get',id,remaining(),signal);
   if(this.secrets)return;
   if(value===undefined)throw unavailable();
   return value;
  }catch(error){
   if(!['EKEYCHAIN_AUTH_FAILED','EKEYCHAIN_INTERACTION_REQUIRED'].includes(error.code))throw error;
   if(signal?.aborted||remaining()<=0)throw unavailable();
   const previous=this.legacySecrets??=this.keychain.previous?.(this.dataDir);
   if(!previous)throw unavailable();
   const value=await silentOperation(previous,'get',id,remaining(),signal);
   if(value===undefined)throw unavailable();
   return value;
  }
 }
 async migrateCredentials({signal}={}){
  if(this.migration)return this.migration;
  if(this.authorizingKey)throw migrationBusy();
  const task=this.migrateStored(signal);
  this.migration=task;
  try{return await task;}finally{if(this.migration===task)this.migration=null;}
 }
 async migrateStored(signal){
  if(this.secrets&&!this.legacySecrets&&!this.secrets.previous)return{migrated:0,failed:0};
  const end=this.now()+15000,remaining=()=>end-this.now();
  const timeout=AbortSignal.timeout(15000),limit=signal?AbortSignal.any([signal,timeout]):timeout;
  const guard=()=>{if(limit.aborted||this.store&&remaining()<=0)throw unavailable();};
  let migrated=0,failed=0;
  await this.store?.migrateLocal(guard);
  for(const old of await this.stored()){
   if(limit.aborted||remaining()<=0)break;
   const s=structuredClone(old),pending=[];
   s.keys??=[legacyKey(old)];
   for(const key of s.keys){
    if(!needsMigration(key))continue;
    if(limit.aborted||remaining()<=0)break;
    try{
     const value=await this.legacyValue(secretId(old,key),remaining,limit);
     if(value===undefined)continue;
     if(!validKey(value))throw unavailable();
     pending.push({key,value});
    }catch{failed++;}
   }
   let headerValue;
   const savedHeaders=old.hasHeaders===true||old.hasHeaders===undefined&&old.headerCredentialId;
   if(savedHeaders&&!localRef(old.headerCredentialId)&&!limit.aborted&&remaining()>0){
    try{
     const value=await this.legacyValue(headerSecretId(old),remaining,limit);
     if(value!==undefined){parseHeaders(value);headerValue=value;}
    }catch{failed++;}
   }
   const count=pending.length+Number(headerValue!==undefined);
   if(!count)continue;
   try{
    await this.publishMigration(old,s,pending,{headerValue,guard,signal:limit,remaining});
    migrated+=count;
   }catch{failed+=count;}
  }
  return{migrated,failed};
 }
 async publishMigration(old,s,pending,{headerValue,guard,signal,remaining}){
  await this.mutate(async()=>{
   guard();
   const list=await this.stored();
   guard();
   if(!isDeepStrictEqual(list.find(item=>item.id===old.id),old))throw migrationConflict();
   s.revision=randomUUID();
   await this.writeCredentials(list,s,pending,{headerValue,guard});
  });
  if(!this.store)return;
  const markPending=()=>setCleanupPending(this.dataDir,'custom-keychain',true);
  try{
   const local=await this.store.reader(s.id),prior=old.keys??[legacyKey(old)];
   const retire=async(id,verified)=>{
    if(!verified||signal.aborted)return markPending();
    const current=(await this.stored()).find(item=>item.id===s.id);
    if(!isDeepStrictEqual(current,s))throw unavailable();
    try{await silentOperation(this.keychain,'delete',id,remaining(),signal);}
    catch{markPending();}
   };
   for(const {key,value} of pending){
    const previous=prior.find(item=>item.id===key.id);
    const id=secretId(old,previous);
    await retire(id,needsMigration(previous)&&prior.filter(k=>secretId(old,k)===id).length===1&&local(key.id,key.credentialId)===value);
   }
   if(headerValue!==undefined){
    await retire(headerSecretId(old),old.hasHeaders===true&&!localRef(old.headerCredentialId)&&local(null,s.headerCredentialId)===headerValue);
   }
  }catch{markPending();}
 }
 async migrateKey(input,{signal}={}){
  const identifier=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(value);
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==3||
     !['id','keyId','revision'].every(field=>Object.hasOwn(input,field))||
     !identifier(input.id)||!identifier(input.keyId)||input.revision!==null&&!identifier(input.revision))throw invalid('请指定来源、单个 Key 和当前版本');
  if(!this.store)throw migrationError(409,'CUSTOM_STORAGE_UNAVAILABLE','当前凭据存储不支持授权迁移');
  if(this.authorizingKey||this.migration)throw migrationBusy();
  const {id,keyId,revision}=input;
  const end=this.now()+authorizationBudgetMs,timeout=AbortSignal.timeout(authorizationBudgetMs);
  const limit=signal?AbortSignal.any([signal,timeout]):timeout;
  const guard=()=>{
   const remaining=end-this.now();
   if(timeout.aborted||remaining<=0)throw migrationTimeout();
   if(limit.aborted)throw migrationCancelled();
   return Math.min(authorizationBudgetMs,remaining);
  };
  this.authorizingKey=true;
  try{
   guard();
   const old=(await this.stored()).find(source=>source.id===id);
   guard();
   if(!old)throw migrationError(404,'CUSTOM_SOURCE_MISSING','来源不存在，请刷新后重试');
   if((old.revision??null)!==revision)throw migrationConflict();
   const s=structuredClone(old);
   s.keys??=[legacyKey(s)];
   const key=s.keys.find(item=>item.id===keyId);
   if(!key||!key.hasKey)throw migrationError(404,'CUSTOM_KEY_MISSING','未找到该来源已保存的 Key，请重新填写');
   if(!needsMigration(key))throw migrationConflict();

   const timeoutMs=guard();
   let value;
   try{
    value=await callHelper(this.legacyHelper(),'get',secretId(s,key),{interactive:true,timeoutMs,signal:limit});
   }catch(error){
    guard();
    if(error?.code==='EKEYCHAIN_CANCELLED')throw migrationCancelled();
    if(error?.code==='EKEYCHAIN_TIMEOUT')throw migrationTimeout();
    if(['EKEYCHAIN_AUTH_FAILED','EKEYCHAIN_INTERACTION_REQUIRED'].includes(error?.code))throw migrationError(403,'CUSTOM_KEY_DENIED','系统未授权读取该 Key，请重试或重新填写');
    throw migrationError(502,'CUSTOM_KEY_UNAVAILABLE','无法读取原钥匙串凭据，请重试或重新填写该 Key');
   }
   guard();
   if(!validKey(value))throw migrationError(404,'CUSTOM_KEY_MISSING','旧 Key 不存在或无效，请重新填写');
   try{await this.publishMigration(old,s,[{key,value}],{guard,signal:limit,remaining:()=>end-this.now()});}
   catch(error){
    guard();
    if(['CUSTOM_KEY_CHANGED','CUSTOM_STORAGE_CONFLICT'].includes(error?.code))throw migrationConflict();
    throw migrationError(500,'CUSTOM_KEY_SAVE_FAILED','本地凭据保存或读回失败，请检查数据目录并刷新来源');
   }
   this.cooldowns.delete(id+':'+keyId);
   return {migrated:true,revision:s.revision};
  }finally{this.authorizingKey=false;}
 }
 async resaveCredentials(input){return this.mutate(async()=>{
  const list=await this.stored(),old=list.find(s=>s.id===input.id);if(!old)throw invalid('来源不存在');
  if(!Array.isArray(input.keys)||!input.keys.length||input.keys.length>50)throw invalid('请先重新填写需要恢复的 API Key');
  const s=structuredClone(old);s.keys??=[legacyKey(s)];const seen=new Set(),pending=[];
  for(const entry of input.keys){
   const key=s.keys.find(k=>k.id===entry?.id),value=entry?.apiKey;
   if(!key||seen.has(entry.id))throw invalid('Key 标识无效或重复');seen.add(entry.id);
   if(!validKey(value))throw invalid('请重新填写有效的 API Key');
   key.hasKey=true;pending.push({key,value});
  }
  s.hasKey=s.keys.some(k=>k.enabled!==false&&k.hasKey);s.revision=randomUUID();
  await this.writeCredentials(list,s,pending);
  for(const id of this.cooldowns.keys())if(id.startsWith(s.id+':'))this.cooldowns.delete(id);
  return s;
 });}
 async credentials(s,key,headers=false){
  let local;
  const read=async k=>{
   const ref=k?k.credentialId:s.headerCredentialId;
   if(this.store&&localRef(ref)){
    local??=await this.store.reader(s.id);
    return local(k?.id??null,ref);
   }
   const id=k?secretId(s,k):headerSecretId(s);
   if(this.secrets)return this.secrets.get(id);
   try{
    const value=await silentOperation(this.legacyHelper(),'get',id,migrationRead.timeoutMs);
    if(value===undefined||k&&!validKey(value))throw unavailable();
    await this.requireCurrent(s,key,headers);
    return value;
   }catch{throw unavailable();}
  };
  const extra=headers?parseHeaders(await read()):undefined;
  return {extra,value:key?await read(key):undefined};
 }
 async requireCurrent(s,key,headers){
  const saved=(await this.stored()).find(item=>item.id===s.id);
  const prior=key&&saved&&(saved.keys||[legacyKey(saved)]).find(k=>k.id===key.id);
  if(key&&(!prior?.hasKey||prior.credentialId!==key.credentialId)||
     headers&&(!saved?.hasHeaders||saved.headerCredentialId!==s.headerCredentialId))throw unavailable();
 }
 async readKey(id,keyId){
  const s=(await this.list()).find(s=>s.id===id),key=keyId?s?.keys.find(k=>k.id===keyId):s?.keys[0];
  if(!key?.hasKey)throw invalid('尚未保存 API Key');
  const {value}=await this.credentials(s,key);
  if(!value)throw invalid('已保存的 API Key 不可用，请重新填写');
  return value;
 }
 async remove(id){return this.mutate(async()=>{
  const list=await this.stored(),s=list.find(s=>s.id===id);if(!s)throw invalid('来源不存在');
  const next=list.filter(s=>s.id!==id);
  if(this.store)return this.store.publish(list,next,{});
  await writeJson(this.file,next);
  for(const k of s.keys||[legacyKey(s)])await this.secrets.delete(secretId(s,k));
  await this.secrets.delete(headerSecretId(s));
 });}
 async headers(s,override={}){
  const selected=override.key||s.keys?.[0]||legacyKey(s);
  const savedKey=s.auth!=='none'&&!override.apiKey&&!override.clearKey&&selected.hasKey?selected:undefined;
  const needHeaders=s.hasHeaders&&!override.extraHeaders;
  if(this.store&&(savedKey||needHeaders))await this.requireCurrent(s,savedKey,needHeaders);
  const {extra,value}=await this.credentials(s,savedKey,needHeaders);
  const h={...(override.extraHeaders??extra),'Content-Type':'application/json',Accept:'application/json'};
  if(s.auth!=='none'){
   const key=override.apiKey||value;
   if(!key)throw Object.assign(new Error('上游 Key 不可用'),{status:401});
   h[s.auth==='bearer'?'Authorization':'x-api-key']=s.auth==='bearer'?`Bearer ${key}`:key;
  }
  if(s.protocol==='messages')h['anthropic-version']='2023-06-01';return h;
 }
 async discover(input,keyId){const draft=typeof input==='object'?await this.save(input,{preview:true}):null,s=draft?.source||(await this.list()).find(s=>s.id===input);if(!s)throw invalid('来源不存在');
  const selected=keyId?s.keys.find(k=>k.id===keyId):s.keys[0];if(!selected)throw invalid('请选择 Key');const pending=draft?.credentials.find(p=>p.key.id===selected.id);
  const headers=await this.headers({...s,hasHeaders:draft?.clearHeaders?false:s.hasHeaders},{key:selected,apiKey:pending?.value,clearKey:pending?.clear,extraHeaders:draft?.extraHeaders});
  const url=this.url(s,s.modelsEndpoint||'models');
  let r;
  try{r=await this.fetchImpl(url,{headers:{...headers,'Cache-Control':'no-cache',Pragma:'no-cache'},redirect:'error',signal:AbortSignal.timeout(30000)});}
  catch{throw new Error('模型发现失败，请检查上游地址和网络');}
  if(!r.ok){await r.body?.cancel().catch(()=>{});throw Object.assign(new Error(r.status===401?'认证失败（401）：API Key 无效、已过期或与此地址不匹配':r.status===403?'访问被拒绝（403）：请检查账号权限':`模型发现失败（${r.status}），请检查地址或稍后重试`),{status:400});}
  let d;
  try{d=await r.json();}catch{throw invalid('上游没有返回有效的模型列表');}
  return parseModels(d);}
 async discoverAll(input){const s=typeof input==='object'?input:(await this.list()).find(s=>s.id===input);if(!s)throw invalid('来源不存在');
  const keys=s.keys||[legacyKey(s)],results=await Promise.allSettled(keys.map(k=>this.discover(input,k.id)));
  const failed=results.findIndex(r=>r.status==='rejected');if(failed>=0)throw Object.assign(new Error(`Key ${failed+1}：${results[failed].reason.message}`),{status:results[failed].reason.status||400});
  const discovered=keys.map((k,i)=>({id:k.id,models:results[i].value}));return{keys:discovered,models:modelUnion(discovered)};
 }
 async providers(){return Object.fromEntries((await this.list()).filter(s=>s.enabled).map(s=>['custom:'+s.id,new CustomProvider(this,s)]));}
}
