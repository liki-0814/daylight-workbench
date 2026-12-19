import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {writeFileSync,readdirSync} from 'node:fs';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {chmod,copyFile,mkdir,mkdtemp,readFile,rename,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {CustomSources} from '../proxy/custom/sources.js';
import {hasCleanupPending} from '../proxy/shared/credential-files.js';

const json=async file=>JSON.parse(await readFile(file,'utf8'));
const missing=file=>assert.rejects(stat(file),{code:'ENOENT'});
const mode=async file=>(await stat(file)).mode&0o777;
const draft={name:'Fixture',baseUrl:'https://example.invalid/v1',protocol:'chat',keys:[
 {id:'a',apiKey:'synthetic-first',models:[{id:'shared'}]},
 {id:'b',apiKey:'synthetic-second',models:[{id:'shared'}]}
],extraHeaders:'{"X-Scope":"synthetic-header"}'};

function isolatedHome(){
 const home=os.homedir();
 assert.equal(home,path.join(os.tmpdir(),'home'));
 assert.match(path.basename(os.tmpdir()),/^daylight-custom-production-/);
 return home;
}
async function fixture(){
 const home=isolatedHome();
 const dataDir=path.join(home,'Library','Application Support','Daylight');
 const directory=path.join(dataDir,'custom-proxy'),file=path.join(directory,'sources.json');
 const old=path.join(directory,'credentials.json'),vault=path.join(home,'.daylight','credentials','custom-proxy.json');
 const isolated=path.join(home,'isolated'),calls=[];
 const unexpected=()=>{calls.push('unexpected helper or network');throw Error('unexpected access');};
 const keychain={get:unexpected,previous:unexpected,delete:unexpected,set:unexpected};
 const open=options=>new CustomSources({dataDir,keychain,fetchImpl:unexpected,...options});
 const local=open({dataDir:isolated}),source=await local.save(draft);
 await missing(path.dirname(vault));
 assert.equal(local.store.credentials,path.join(isolated,'custom-proxy','credentials.json'));
 await mkdir(directory,{recursive:true,mode:0o700});
 await copyFile(local.file,file);await copyFile(local.store.credentials,old);
 return {home,dataDir,directory,file,old,vault,open,source,calls};
}

const cases={
 async version({open,source,file,vault}){
  const c=open();
  await c.migrateCredentials();
  const store=c.store,ref=source.keys[0].credentialId;
  const saved=await store.read(vault),before=await readFile(file,'utf8');
  const external=structuredClone(saved.data);
  external.entries[ref].value='synthetic-external';
  const edit=()=>writeFileSync(vault,JSON.stringify(external),{mode:0o600});
  await assert.rejects(store.replace(vault,saved.info,saved.data,edit),{code:'CUSTOM_STORAGE_CONFLICT'});
  assert.deepEqual(await json(vault),external);
  assert.equal(await readFile(file,'utf8'),before);
  await unlink(vault);
  await assert.rejects(store.replace(vault,undefined,saved.data,edit),{code:'CUSTOM_STORAGE_CONFLICT'});
  assert.deepEqual(await json(vault),external);
 },
 async dependency({open,source,file,vault}){
  const c=open();
  await c.migrateCredentials();
  const store=c.store,before=await store.read(vault),metadata=await store.read(file),next=structuredClone(before.data);
  next.entries[source.keys[0].credentialId].value='synthetic-replacement';
  const change=()=>writeFileSync(file,'[]');
  await assert.rejects(store.replace(vault,before.info,next,change,{file,info:metadata.info}),{code:'CUSTOM_STORAGE_CONFLICT'});
  assert.deepEqual(await json(vault),before.data);
  assert.deepEqual(await json(file),[]);
 },
 async lateCancel({open,source,vault}){
  const c=open();
  await c.migrateCredentials();
  const store=c.store,before=await store.read(vault),next=structuredClone(before.data);
  next.entries[source.keys[0].credentialId].value='synthetic-late';
  const guard=()=>{if(readdirSync(path.dirname(vault)).some(name=>name.endsWith('.tmp')))throw Error('cancelled');};
  await assert.rejects(store.replace(vault,before.info,next,guard));
  assert.deepEqual(await json(vault),before.data);
  assert.deepEqual(readdirSync(path.dirname(vault)),[path.basename(vault)]);
 },
 async removeConflict({open,source,file,vault}){
  const c=open();
  await c.migrateCredentials();
  const before=await json(file),changed=await json(vault),replace=c.store.replace.bind(c.store);
  changed.entries[source.keys[0].credentialId].value='synthetic-replacement';
  c.store.replace=async(target,...args)=>{
   if(target===file)await writeFile(vault,JSON.stringify(changed));
   return replace(target,...args);
  };
  await assert.rejects(c.remove(source.id),{code:'CUSTOM_STORAGE_CONFLICT'});
  assert.deepEqual(await json(file),before);
  assert.deepEqual(await json(vault),changed);
 },
 async retry({open,source,file,vault,directory,dataDir}){
  const c=open();
  await c.migrateCredentials();
  const [a,b]=source.keys.map(k=>k.credentialId),h=source.headerCredentialId;
  const initial=await json(vault),orphan='local-11111111-1111-1111-1111-111111111111';
  initial.entries[orphan]={...initial.entries[a],value:'synthetic-unrelated'};
  await writeFile(vault,JSON.stringify(initial));
  c.store.cleanup=async()=>{throw Error('denied');};
  const next=await c.save({...source,clearHeaders:true,keys:source.keys.map(k=>({...k,apiKey:'synthetic-update-'+k.id}))});
  assert(hasCleanupPending(dataDir));
  const pending=path.join(directory,'credential-cleanup.json');
  assert.equal(await mode(pending),0o600);
  assert.doesNotMatch(await readFile(pending,'utf8'),/synthetic-|X-Scope/);
  const changed=await json(vault);
  const hidden=file+'.held';
  await rename(file,hidden);
  await open().migrateCredentials();
  assert(hasCleanupPending(dataDir));
  assert.deepEqual(await json(vault),changed);
  await rename(hidden,file);
  changed.entries[b].value='synthetic-changed';
  await writeFile(vault,JSON.stringify(changed));
  const [updated]=await json(file);
  updated.headerCredentialId=h;
  updated.hasHeaders=true;
  await writeFile(file,JSON.stringify([updated]));
  await promisify(execFile)(process.execPath,[fileURLToPath(import.meta.url),'retry-cleanup'],{
   env:{HOME:os.homedir(),TMPDIR:os.tmpdir(),PATH:''},timeout:8000
  });
  const final=await json(vault);
  delete changed.entries[a];
  assert.deepEqual(final,changed);
  assert.equal(await open().readKey(next.id,'a'),'synthetic-update-a');
  assert.equal((await open().headers(updated))['X-Scope'],'synthetic-header');
  await missing(pending);
 },
 async relocation({open,source,file,directory,vault,old,dataDir}){
  const original=await readFile(file,'utf8'),expected=await json(old);
  const c=open(),replace=c.store.replace.bind(c.store);
  let locked=false;
  c.store.replace=async(target,...args)=>{
   if(target===vault)locked=(await mode(path.join(directory,'write.lock')))===0o600;
   return replace(target,...args);
  };
  await c.migrateCredentials();
  assert(locked);await missing(path.join(directory,'write.lock'));
  assert.equal(await mode(path.dirname(vault)),0o700);assert.equal(await mode(vault),0o600);
  assert.deepEqual(await json(vault),expected);await missing(old);
  assert.equal(await readFile(file,'utf8'),original);assert(!hasCleanupPending(dataDir));
  const restarted=open();
  assert.equal(await restarted.readKey(source.id,'b'),'synthetic-second');
  assert.equal((await restarted.headers(source))['X-Scope'],'synthetic-header');
  const changed=await restarted.save({...source,apiKey:'synthetic-replaced',clearHeaders:true});
  assert.equal(await open().readKey(source.id,'a'),'synthetic-replaced');
  assert.equal((await open().headers(changed))['X-Scope'],undefined);
  assert.deepEqual(Object.keys((await json(vault)).entries).sort(),changed.keys.map(k=>k.credentialId).sort());
  await restarted.remove(source.id);
  assert.deepEqual((await json(vault)).entries,{});await missing(old);
 },
 async unused({open,file,old,vault}){
  await writeFile(file,'[]');
  const copy=await readFile(old,'utf8');
  await open().migrateCredentials();
  await missing(path.dirname(vault));assert.equal(await readFile(old,'utf8'),copy);
  await open().save(draft);
  assert.equal(await readFile(old,'utf8'),copy);
  assert(!Object.keys((await json(vault)).entries).some(id=>Object.hasOwn(JSON.parse(copy).entries,id)));
 },
 async validation({open,source,file,old,vault,home}){
  const original=await readFile(file,'utf8'),snapshot=await json(old);
  const wrong=structuredClone(snapshot);wrong.entries[source.keys[0].credentialId].keyId='b';
  const rejected=async()=>{
   await assert.rejects(open().migrateCredentials(),error=>!error.message.includes('synthetic-'));
   assert.equal(await readFile(file,'utf8'),original);await missing(vault);
  };
  await writeFile(old,JSON.stringify(wrong));await rejected();
  await writeFile(old,'synthetic-damaged {');await rejected();
  await writeFile(old,JSON.stringify(snapshot));await chmod(old,0o644);await rejected();
  await chmod(old,0o600);
  const target=path.join(home,'other');await rename(old,target);await symlink(target,old);
  await rejected();await unlink(old);await rename(target,old);
  await mkdir(target,{mode:0o700});await symlink(target,path.join(home,'.daylight'));
  await rejected();await missing(path.join(target,'credentials'));assert.deepEqual(await json(old),snapshot);
  await unlink(path.join(home,'.daylight'));
  await mkdir(path.dirname(vault),{recursive:true,mode:0o700});
  await writeFile(vault,'synthetic-malformed {',{mode:0o600});
  await assert.rejects(open().migrateCredentials(),{code:'CUSTOM_STORAGE_INVALID'});
  await assert.rejects(open().readKey(source.id),{code:'CUSTOM_STORAGE_INVALID'});
  assert.equal(await readFile(vault,'utf8'),'synthetic-malformed {');assert.deepEqual(await json(old),snapshot);
 },
 async readback({open,source,old,vault,dataDir}){
  const c=open(),read=c.store.read.bind(c.store),snapshot=await json(old);
  c.store.read=async file=>{
   const result=await read(file);
   if(file===vault&&result.info)result.data.entries[source.keys[0].credentialId].value='synthetic-mismatch';
   return result;
  };
  await assert.rejects(c.migrateCredentials(),{code:'CUSTOM_STORAGE_INVALID'});
  assert.deepEqual(await json(old),snapshot);
  const retry=open();await retry.migrateCredentials();
  assert(!hasCleanupPending(dataDir));await missing(old);
  assert.equal(await retry.readKey(source.id),'synthetic-first');
 },
 async conflict({open,source,file,old,vault}){
  const c=open();
  await c.migrateCredentials();await missing(old);
  const before=await json(vault),[existing]=await json(file);
  const external={...existing,revision:'externally-changed',name:'Edited'};
  const check=c.store.checkDependency.bind(c.store);
  let edited=false;
  c.store.checkDependency=async dependency=>{
   await check(dependency);
   if(!edited&&dependency.file===vault){
    edited=true;
    await writeFile(file,JSON.stringify([external]));
   }
  };
  await assert.rejects(c.resaveCredentials({id:source.id,keys:[{id:'a',apiKey:'synthetic-raced'}]}),{code:'CUSTOM_STORAGE_CONFLICT'});
  assert(edited);
  assert.deepEqual(await json(file),[external]);assert.deepEqual(await json(vault),before);
  assert.equal(await open().readKey(source.id),'synthetic-first');
 },
 async orphan({open,source,file,old,vault,dataDir}){
  const [saved]=await json(file),unowned=source.keys[1].credentialId;
  saved.keys.pop();await writeFile(file,JSON.stringify([saved]));
  await open().migrateCredentials();
  assert.deepEqual(Object.keys((await json(old)).entries),[unowned]);
  assert(!Object.hasOwn((await json(vault)).entries,unowned));assert(hasCleanupPending(dataDir));
  assert.equal(await open().readKey(source.id),'synthetic-first');
 },
 async interrupted({open,source,vault,old,dataDir}){
  const c=open(),discard=c.store.discard.bind(c.store);
  c.store.discard=async(file,info)=>{if(file===old)throw Error('denied');return discard(file,info);};
  await c.migrateCredentials();assert(hasCleanupPending(dataDir));
  assert.deepEqual(await json(old),await json(vault));
  assert.equal(await open().readKey(source.id),'synthetic-first');
  await unlink(vault);
  const restarted=open();await restarted.migrateCredentials();
  await assert.rejects(restarted.readKey(source.id));await missing(vault);
  await restarted.resaveCredentials({id:source.id,keys:[{id:'a',apiKey:'synthetic-refilled'}]});
  assert.equal(await open().readKey(source.id),'synthetic-refilled');
  await assert.rejects(open().readKey(source.id,'b'));
  assert.equal(Object.keys((await json(vault)).entries).length,1);
 },
 async authoritative({open,source,old,vault,dataDir}){
  const stale=await json(old);
  const expected=structuredClone(stale);
  await open().migrateCredentials();await missing(old);
  stale.entries[source.keys[0].credentialId].value='synthetic-obsolete';
  await writeFile(old,JSON.stringify(stale),{mode:0o600});
  const c=open();await c.migrateCredentials();
  assert.equal(await c.readKey(source.id),'synthetic-first');
  assert.deepEqual(await json(vault),expected);
  assert.deepEqual(Object.keys((await json(old)).entries),[source.keys[0].credentialId]);
  assert(hasCleanupPending(dataDir));
 },
 async keychain({open,file,old,vault,dataDir}){
  await unlink(old);
  const [s]=await json(file);
  s.keys[0].credentialId='previous';s.keys[1].credentialId='blocked';s.headerCredentialId='headers';
  await writeFile(file,JSON.stringify([s]));
  const calls=[],verified=[];
  const c=open({keychain:{
   async get(id,options){
    calls.push(['get',id,options.interactive]);
    if(id.endsWith(':blocked')&&!options.interactive)throw Object.assign(Error('denied'),{code:'EKEYCHAIN_AUTH_FAILED'});
    return id.endsWith(':headers')?'{"X-Scope":"synthetic-migrated"}':'synthetic-imported';
   },
   async delete(id,options){
    calls.push(['delete',id,options.interactive]);
    const [saved]=await json(file),data=await json(vault);
    const ref=id.endsWith(':headers')?saved.headerCredentialId:saved.keys[id.endsWith(':blocked')?1:0].credentialId;
    verified.push(Boolean(data.entries[ref]&&options.timeoutMs<=1000));
    if(id.endsWith(':blocked'))throw Error('synthetic-denied');
   }
  }});
  assert.deepEqual(await c.migrateCredentials(),{migrated:2,failed:1});
  assert(!hasCleanupPending(dataDir));
  const [saved]=await json(file);
  const migrated=await c.migrateKey({id:s.id,keyId:'b',revision:saved.revision});
  assert.deepEqual(migrated,{migrated:true,revision:(await json(file))[0].revision});
  assert(hasCleanupPending(dataDir));await missing(old);
  const a=s.id+':credential:previous',b=s.id+':credential:blocked',h=s.id+':headers:headers';
  assert.deepEqual(calls,[['get',a,false],['get',b,false],['get',h,false],['delete',a,false],['delete',h,false],['get',b,true],['delete',b,false]]);
  assert.deepEqual(verified,[true,true,true]);
  const restarted=open();await restarted.migrateCredentials();
  assert.equal(await restarted.readKey(s.id,'b'),'synthetic-imported');
  assert.equal((await restarted.headers((await json(file))[0]))['X-Scope'],'synthetic-migrated');
  assert.doesNotMatch(await readFile(file,'utf8'),/synthetic-/);
 }
};

if(process.argv[2]==='retry-cleanup'){
 const dataDir=path.join(isolatedHome(),'Library','Application Support','Daylight');
 await new CustomSources({dataDir,keychain:{}}).migrateCredentials();
 assert(!hasCleanupPending(dataDir));
}else if(process.argv[2]&&Object.hasOwn(cases,process.argv[2])){
 const f=await fixture();
 await cases[process.argv[2]](f);
 assert.deepEqual(f.calls,[]);
}else for(const name of Object.keys(cases)){
 test('custom production credential storage in an isolated HOME: '+name,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'daylight-custom-production-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const home=path.join(root,'home');await mkdir(home,{mode:0o700});
  await promisify(execFile)(process.execPath,[fileURLToPath(import.meta.url),name],{
   env:{HOME:home,TMPDIR:root,PATH:'',WORKBENCH_DATA_DIR:path.join(root,'isolated')},timeout:15000
  });
 });
}
