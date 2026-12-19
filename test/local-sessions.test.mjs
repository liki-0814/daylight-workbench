import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,readdir,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {Secrets} from '../proxy/shared/secrets.js';
import {credentialRoot,hasCleanupPending} from '../proxy/shared/credential-files.js';
import {CredentialSessions} from '../proxy/shared/credential-sessions.js';
import {AgyAuth} from '../proxy/agy/auth.js';
import {CodexAuth} from '../proxy/codex/auth.js';
import {CopilotAuth} from '../proxy/copilot/auth.js';
import {KimiAuth} from '../proxy/kimi/auth.js';
import {GrokAuth} from '../proxy/grok/auth.js';
import {WorkBuddyAuth} from '../proxy/workbuddy/auth.js';
import {CNAccountStore,QoderCNProvider,loadCNConfig} from '../proxy/qoder/cn.js';
import {QoderHttp} from '../proxy/qoder/transport.js';

const denied=()=>Object.assign(Error('fixture access denied'),{code:'EKEYCHAIN_INTERACTION_REQUIRED'});
const session=(id='first')=>({account:{id},access_token:'fixture-access',refresh_token:'fixture-refresh',clientId:'fixture',tokenEndpoint:'https://example.test/token',expiresAt:Date.now()+3600000});
const cnAccount=()=>({id:'acc_first',credential:{uid:'first',access:'fixture-access',refresh:'fixture-refresh',expires:Date.now()+3600000}});
const refuseNetwork=async()=>{throw Error('unexpected upstream request');};
const json=async file=>JSON.parse(await readFile(file,'utf8'));

async function fixture(t){
 const home=await mkdtemp(path.join(os.tmpdir(),'daylight-session-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 t.mock.method(os,'homedir',()=>home);
 const dataDir=path.join(home,'Library/Application Support/Daylight');
 const root=path.join(home,'.daylight/credentials');
 assert.equal(credentialRoot(dataDir),root);
 const calls=[],keys=new Map(),helper={
  get:id=>keys.get(id),
  delete:id=>keys.delete(id),
 };
 t.mock.method(Secrets.prototype,'previous',()=>helper.previous);
 t.mock.method(Secrets.prototype,'run',async function(action,id,_value,options){
  calls.push({action,id,interactive:options?.interactive,helper:this.helperName});
  if(action==='get')return {value:await helper.get(id,options)};
  if(action==='delete')return helper.delete(id,options);
  throw Error('unexpected helper write');
 });
 const auth=(Type=KimiAuth,options={})=>{
  const account=new Type({dataDir,fetchImpl:refuseNetwork,...options});
  t.after(()=>account.close());return account;
 };
 const seed=async(store,current,retired=[])=>{
  await mkdir(path.dirname(store.file),{recursive:true,mode:0o700});
  await writeFile(store.file,JSON.stringify({current,retired}),{mode:0o600});
 };
 const cn=(fetchImpl=refuseNetwork)=>{
  const config=loadCNConfig(dataDir),store=new CNAccountStore({dataDir});
  const provider=new QoderCNProvider(config,new QoderHttp(config,fetchImpl),store);
  t.after(()=>provider.close());return provider;
 };
 return {auth,seed,cn,dataDir,home,root,calls,helper,keys};
}

for(const Type of [AgyAuth,CodexAuth,CopilotAuth,GrokAuth,KimiAuth,WorkBuddyAuth]){
 test(Type.name+' saves and reopens a local session without touching the helper',async t=>{
  const f=await fixture(t),auth=f.auth(Type);
  const value=Type===CopilotAuth?{accessToken:'fixture-access',account:{id:'first'}}:session();
  auth.beginLogin();await auth.commit(value,auth.epoch);
  const refs=await json(auth.sessions.file);
  assert.match(refs.current,new RegExp('^local-'+auth.id+'-oauth-[a-f0-9-]{36}$'));
  assert.deepEqual(Object.keys(refs).sort(),['current','retired']);assert.deepEqual(refs.retired,[]);
  const file=path.join(f.root,refs.current+'.json');
  assert.equal((await stat(f.root)).mode&0o777,0o700);
  assert.equal((await stat(file)).mode&0o777,0o600);
  assert.equal((await json(file)).account.id,'first');
  auth.close();
  const restarted=f.auth(Type);
  assert.equal((await restarted.readSession()).account.id,'first');
  if(Type===AgyAuth)assert.ok((await restarted.token())===value.access_token);
  await restarted.logout();
  assert.equal((await json(auth.sessions.file)).current,null);
  assert.deepEqual(await readdir(f.root),[]);
  await assert.rejects(f.auth(Type).readSession(),{status:401});
  assert.deepEqual(f.calls,[]);
 });
}

test('local refresh rotates the file once and cannot write over a later login',async t=>{
 const f=await fixture(t),started=Promise.withResolvers(),done=Promise.withResolvers();
 let count=0;
 const auth=f.auth(KimiAuth,{fetchImpl:async()=>{
  if(++count===2){started.resolve();await done.promise;}
  return Response.json({access_token:'fixture-rotated',refresh_token:'fixture-next',expires_in:3600});
 }});
 await auth.commit(session(),auth.epoch);
 const old=(await json(auth.sessions.file)).current;
 await Promise.all([auth.refresh(),auth.refresh()]);
 assert.equal(count,1);
 const next=(await json(auth.sessions.file)).current;
 assert.notEqual(next,old);assert.deepEqual(await readdir(f.root),[next+'.json']);
 assert.ok((await f.auth().readSession()).refresh_token==='fixture-next');
 const stale=auth.refresh();await started.promise;
 const replacement=f.auth();await replacement.commit(session('replacement'),replacement.epoch);
 done.resolve();await assert.rejects(stale);
 assert.equal((await f.auth().readSession()).account.id,'replacement');
 assert.deepEqual(f.calls,[]);
});

test('a concurrent legacy read validates, persists and publishes before deleting the single owned item',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 await f.seed(auth.sessions,id);
 f.keys.set(id,JSON.stringify(session(),null,2));
 let published=false;
 f.helper.delete=async key=>{
  const state=await json(auth.sessions.file);
  const data=await json(path.join(f.root,state.current+'.json'));
  published=state.current.startsWith('local-kimi-oauth-')&&data.account.id==='first'&&state.retired.includes(key);
  f.keys.delete(key);
 };
 const values=await Promise.all([auth.readSession(),auth.readSession(),auth.readSession()]);
 assert.ok(values.every(v=>v.account.id==='first'));assert.ok(published);
 assert.deepEqual(f.calls.map(c=>[c.action,c.id,c.interactive]),[['get',id,false],['delete',id,false]]);
 assert.equal(f.keys.size,0);
 assert.equal(hasCleanupPending(f.dataDir),false);
 assert.equal((await f.auth().readSession()).account.id,'first');assert.equal(f.calls.length,2);
});

test('previous helper recovery recognizes the original Copilot format without prompting',async t=>{
 const f=await fixture(t),auth=f.auth(CopilotAuth);
 f.helper.get=()=>{throw denied();};
 let silent=false;
 f.helper.previous={get:async(id,options)=>{
  silent=id==='copilot-oauth'&&!options.interactive&&options.timeoutMs<=4000;
  return JSON.stringify({accessToken:'fixture-access',account:{id:'old'}});
 }};
 assert.equal((await auth.readSession()).account.id,'old');
 assert.ok(silent);assert.deepEqual(f.calls.map(c=>c.action),['get','delete']);
 assert.ok(f.calls.every(c=>!c.interactive));
 assert.equal((await f.auth(CopilotAuth).read()).account.id,'old');
});

test('denied authorization retains the reference, explicit repair migrates once and retries cleanup on restart',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 await f.seed(auth.sessions,id);
 let allow=false;
 f.helper.get=(_id,{interactive})=>{if(interactive&&allow)return JSON.stringify(session());throw denied();};
 f.helper.delete=()=>{throw denied();};
 await assert.rejects(auth.readSession(),{code:'EKEYCHAIN_INTERACTION_REQUIRED'});
 assert.ok(f.calls.every(c=>!c.interactive));
 await assert.rejects(auth.repair(),{code:'EKEYCHAIN_INTERACTION_REQUIRED'});
 assert.deepEqual(await json(auth.sessions.file),{current:id,retired:[]});
 assert.ok(f.calls.every(c=>c.action==='get'));
 allow=true;
 const result=await Promise.all([auth.repair(),auth.repair()]);
 assert.ok(result.every(r=>r.credentialRepaired));assert.equal(auth.recovery,null);
 const state=await json(auth.sessions.file);
 assert.match(state.current,/^local-kimi-oauth-/);assert.deepEqual(state.retired,[id]);
 assert.equal(hasCleanupPending(f.dataDir),true);
 assert.equal(f.calls.filter(c=>c.interactive).length,2);
 f.calls.length=0;f.helper.delete=()=>{};
 assert.equal((await f.auth().readSession()).account.id,'first');
 assert.deepEqual(f.calls.map(c=>[c.action,c.id,c.interactive]),[['delete',id,false]]);
 assert.equal(hasCleanupPending(f.dataDir),false);
 assert.deepEqual((await json(auth.sessions.file)).retired,[]);
});

test('logout remains durable while cleanup is refused, including after restart',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 await f.seed(auth.sessions,id);f.keys.set(id,JSON.stringify(session()));
 f.helper.delete=()=>{throw denied();};
 assert.ok((await auth.logout()).warning);
 assert.deepEqual(await json(auth.sessions.file),{current:null,retired:[id]});
 await assert.rejects(f.auth().readSession(),{status:401});
 assert.equal(hasCleanupPending(f.dataDir),true);
 f.helper.delete=key=>f.keys.delete(key);
 await assert.rejects(f.auth().readSession(),{status:401});
 assert.equal(hasCleanupPending(f.dataDir),false);
 assert.ok(f.calls.every(c=>c.action==='delete'&&!c.interactive));assert.equal(f.keys.size,0);
});

test('malformed legacy sessions and failed readback leave the original credential intact',async t=>{
 const f=await fixture(t),id='kimi-oauth-'+randomUUID(),auth=f.auth();
 await f.seed(auth.sessions,id);
 for(const data of ['{','{}',JSON.stringify({...session(),access_token:{}}),JSON.stringify({...session(),account:{id:' '}})]){
  f.keys.set(id,data);await assert.rejects(auth.repair(),{code:'CREDENTIAL_INVALID'});
  assert.deepEqual(await json(auth.sessions.file),{current:id,retired:[]});
 }
 f.keys.set(id,JSON.stringify(session()));
 const read=auth.sessions.readLocal.bind(auth.sessions);
 t.mock.method(auth.sessions,'readLocal',async key=>{
  await writeFile(path.join(f.root,key+'.json'),JSON.stringify(session('different')));
  return read(key);
 });
 await assert.rejects(auth.repair(),{code:'EKEYCHAIN_VERIFY'});
 assert.deepEqual(await json(auth.sessions.file),{current:id,retired:[]});
 assert.ok(f.keys.has(id));assert.ok(f.calls.every(c=>c.action==='get'));
 assert.deepEqual(await readdir(f.root),[]);
});

for(const action of ['cancel','timeout'])test(action+' during local readback never publishes the repaired session',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID(),deadline=new AbortController();
 await f.seed(auth.sessions,id);f.keys.set(id,JSON.stringify(session()));
 t.mock.method(AbortSignal,'timeout',()=>deadline.signal);
 const read=auth.sessions.readLocal.bind(auth.sessions);
 t.mock.method(auth.sessions,'readLocal',async key=>{
  const value=await read(key);
  if(action==='cancel')await auth.cancel();else deadline.abort(new DOMException('deadline','TimeoutError'));
  return value;
 });
 await assert.rejects(auth.repair(),{code:action==='timeout'?'EKEYCHAIN_TIMEOUT':'EKEYCHAIN_CANCELLED'});
 assert.deepEqual(await json(auth.sessions.file),{current:id,retired:[]});
 assert.ok(f.keys.has(id));assert.deepEqual(await readdir(f.root),[]);
});

for(const action of ['logout','login'])test('a late legacy read cannot overwrite '+action,async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 await f.seed(auth.sessions,id);
 const ready=Promise.withResolvers(),release=Promise.withResolvers();
 f.helper.get=async()=>{ready.resolve();await release.promise;return JSON.stringify(session());};
 const reading=auth.readSession();await ready.promise;
 if(action==='logout')await auth.logout();
 else{auth.beginLogin();await auth.commit(session('new'),auth.epoch);}
 release.resolve();await assert.rejects(reading);
 if(action==='logout')assert.equal((await json(auth.sessions.file)).current,null);
 else assert.equal((await f.auth().readSession()).account.id,'new');
 assert.equal(f.calls.filter(c=>c.action==='get').length,1);
});

test('only exact provider references are accepted, even for cleanup, and links cannot supply a manifest',async t=>{
 const f=await fixture(t),auth=f.auth();
 assert.throws(()=>new CredentialSessions({dataDir:f.dataDir,key:'../kimi-oauth'}));
 for(const id of ['antigravity','../kimi-oauth','codex-oauth','local-codex-oauth-'+randomUUID(),'local-kimi-oauth-'+'-'.repeat(36),'kimi-oauth-'+randomUUID()+'.json']){
  await f.seed(auth.sessions,id);await assert.rejects(auth.sessions.get(),{code:'CREDENTIAL_STORAGE_INVALID'});
  await f.seed(auth.sessions,null,[id]);await assert.rejects(auth.logout(),{code:'CREDENTIAL_STORAGE_INVALID'});
 }
 await unlink(auth.sessions.file);
 const other=path.join(f.home,'unrelated.json');
 await writeFile(other,JSON.stringify({current:'kimi-oauth',retired:[]}));
 await symlink(other,auth.sessions.file);
 await assert.rejects(auth.sessions.get(),{code:'CREDENTIAL_STORAGE_INVALID'});
 await assert.rejects(auth.logout(),{code:'CREDENTIAL_STORAGE_INVALID'});
 assert.deepEqual(f.calls,[]);
});

test('missing current file never falls back to old credentials or cleans them until a new login succeeds',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 const current='local-kimi-oauth-'+randomUUID();
 await f.seed(auth.sessions,current,[id]);
 await assert.rejects(auth.readSession(),{status:401});
 assert.deepEqual(f.calls,[]);assert.ok(hasCleanupPending(f.dataDir));
 await auth.commit(session('new'),auth.epoch);
 assert.deepEqual(f.calls.map(c=>[c.action,c.id]),[['delete',id]]);
 assert.equal((await f.auth().readSession()).account.id,'new');
 assert.equal(hasCleanupPending(f.dataDir),false);
});

test('an isolated data directory cannot use system helpers, a production file or the AGY compatibility import',async t=>{
 const f=await fixture(t),dataDir=path.join(f.home,'isolated');
 let reads=0;
 const auth=f.auth(AgyAuth,{dataDir,readFileImpl:async()=>{reads++;},credentials:{get:async()=>{reads++;}}});
 await assert.rejects(auth.token(),{status:401});
 await f.seed(auth.sessions,'agy-oauth-'+randomUUID());
 await assert.rejects(auth.readSession(),{status:401});
 await auth.commit(session('isolated'),auth.epoch);
 assert.equal((await f.auth(AgyAuth,{dataDir}).readSession()).account.id,'isolated');
 assert.equal((await readdir(path.join(dataDir,'proxy/local-credentials'))).length,1);
 await assert.rejects(stat(f.root),{code:'ENOENT'});
 await auth.logout();assert.equal(reads,0);assert.deepEqual(f.calls,[]);
});

test('AGY migrates and deletes only its managed record and a logout tombstone prevents reimport',async t=>{
 const f=await fixture(t),id='agy-oauth-'+randomUUID();
 let externalReads=0;
 const create=()=>f.auth(AgyAuth,{readFileImpl:async()=>{externalReads++;},credentials:{get:async()=>{externalReads++;}}});
 const auth=create();await f.seed(auth.sessions,id);f.keys.set(id,JSON.stringify(session()));
 await auth.token();await auth.logout();
 await unlink(auth.migrationFile);
 await assert.rejects(create().token(),{status:401});
 assert.equal(externalReads,0);
 assert.ok(f.calls.every(c=>c.id===id&&c.helper==='DaylightCredentials'));
 assert.deepEqual(f.calls.map(c=>c.action),['get','delete']);
});

test('Qoder CN can log in again after failed repair and refresh locally without rereading the blocked item',async t=>{
 const f=await fixture(t);
 const p=f.cn(async url=>{
  const {pathname}=new URL(url);
  if(pathname.endsWith('/deviceToken/poll'))return Response.json({uid:'second',token:'fixture-access',refresh_token:'fixture-refresh'});
  if(pathname.endsWith('/user/status'))return Response.json({uid:'second'});
  if(pathname.endsWith('/getDataPolicy'))return Response.json({policy:'test'});
  if(pathname.endsWith('/deviceToken/refresh'))return Response.json({token:'fixture-new'});
  throw Error('unexpected fixture route');
 });
 const id='qoder-cn-oauth-'+randomUUID();await f.seed(p.accounts.sessions,id);
 f.helper.get=()=>{throw denied();};
 await assert.rejects(p.accounts.load());await assert.rejects(p.auth.repair());
 assert.ok(p.auth.recovery);assert.equal((await json(p.accounts.sessions.file)).current,id);
 const reads=f.calls.length;
 await p.auth.accountKey();await p.auth.login();
 assert.deepEqual(await p.auth.poll(),{authorized:true});assert.equal(p.auth.recovery,null);
 await p.auth.refresh();
 assert.equal((await f.cn().accounts.load()).credential.uid,'second');
 assert.ok((await f.cn().accounts.load()).credential.access==='fixture-new');
 const refs=await json(p.accounts.sessions.file);
 assert.match(refs.current,/^local-qoder-cn-oauth-/);assert.deepEqual(refs.retired,[]);
 assert.deepEqual(f.calls.slice(reads).map(c=>[c.action,c.id,c.interactive]),[['delete',id,false]]);
 assert.ok(!JSON.stringify(p.snapshot()).includes('fixture-'));
 await p.auth.logout();assert.equal(await f.cn().accounts.load(),null);
});

test('Qoder CN rejects invalid legacy values before publication and shares one interactive repair',async t=>{
 const f=await fixture(t),p=f.cn(),id='qoder-cn-oauth-'+randomUUID();
 await f.seed(p.accounts.sessions,id);
 f.helper.get=()=>JSON.stringify({credential:{access:'fixture-access'}});
 await assert.rejects(p.accounts.load(),{code:'CREDENTIAL_INVALID'});
 assert.deepEqual(await json(p.accounts.sessions.file),{current:id,retired:[]});
 f.helper.get=(_id,{interactive})=>{if(!interactive)throw denied();return JSON.stringify(cnAccount());};
 await Promise.all([p.auth.repair(),p.auth.repair()]);
 assert.equal(f.calls.filter(c=>c.interactive).length,1);
 assert.equal((await f.cn().accounts.load()).credential.uid,'first');
 assert.equal(p.auth.recovery,null);
});

test('startup migrates an explicit hidden AGY login without loading the account or calling external services',async t=>{
 const f=await fixture(t),id='agy-oauth-'+randomUUID();
 let externalCalls=0,changes=0;
 const external=async()=>{externalCalls++;throw Error('unexpected external call');};
 const auth=f.auth(AgyAuth,{fetchImpl:external,readFileImpl:external,getOAuthClientImpl:external,credentials:{get:external}});
 auth.onChange=()=>changes++;
 await f.seed(auth.sessions,id);f.keys.set(id,JSON.stringify({...session(),expiresAt:1}));
 assert.equal(await auth.migrateSavedCredentials(),undefined);
 const state=await json(auth.sessions.file);
 assert.match(state.current,/^local-agy-oauth-/);assert.deepEqual(state.retired,[]);
 assert.equal((await json(path.join(f.root,state.current+'.json'))).account.id,'first');
 assert.deepEqual(f.calls.map(c=>[c.action,c.id,c.interactive]),[['get',id,false],['delete',id,false]]);
 assert.equal(externalCalls,0);assert.equal(changes,0);
 assert.equal(auth.account,undefined);assert.equal(auth.identity,undefined);assert.equal(auth.epoch,0);
 assert.equal(auth.recovery,undefined);assert.equal(auth.pending,undefined);
});

test('startup skips absent, bare, local, logged-out, isolated and injected references without even retrying cleanup',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 f.keys.set('kimi-oauth',JSON.stringify(session()));
 await auth.migrateSavedCredentials();
 await assert.rejects(stat(auth.sessions.file),{code:'ENOENT'});
 for(const current of ['kimi-oauth',null,'local-kimi-oauth-'+randomUUID()]){
  await f.seed(auth.sessions,current,[id]);
  await auth.migrateSavedCredentials();
  assert.deepEqual(await json(auth.sessions.file),{current,retired:[id]});
 }
 let injectedReads=0;
 for(const other of [f.auth(KimiAuth,{dataDir:path.join(f.home,'isolated')}),f.auth(KimiAuth,{secrets:{get:async()=>{injectedReads++;}}})]){
  await f.seed(other.sessions,id);await other.migrateSavedCredentials();
  assert.deepEqual(await json(other.sessions.file),{current:id,retired:[]});
 }
 assert.equal(injectedReads,0);assert.deepEqual(f.calls,[]);
});

test('startup denial and close leave a hidden source eligible for a later silent retry',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 await f.seed(auth.sessions,id);
 f.helper.get=()=>{throw denied();};
 await assert.rejects(auth.migrateSavedCredentials(),{code:'EKEYCHAIN_INTERACTION_REQUIRED'});
 assert.equal(auth.recovery,undefined);assert.equal(auth.account,undefined);
 const start=Promise.withResolvers(),release=Promise.withResolvers();
 f.helper.get=async(_id,{signal})=>{start.resolve(signal);await release.promise;return JSON.stringify(session());};
 const migration=auth.migrateSavedCredentials(),signal=await start.promise;
 auth.close();assert.equal(signal.aborted,true);release.resolve();
 await assert.rejects(migration,{code:'EKEYCHAIN_CANCELLED'});
 assert.deepEqual(await json(auth.sessions.file),{current:id,retired:[]});
 assert.ok(f.calls.every(c=>c.action==='get'&&!c.interactive));
 await f.auth().migrateSavedCredentials();
 assert.match((await json(auth.sessions.file)).current,/^local-kimi-oauth-/);
});

test('Qoder CN refresh cannot replace a login published by another account store',async t=>{
 const f=await fixture(t),started=Promise.withResolvers(),release=Promise.withResolvers();
 const p=f.cn(async()=>{
  started.resolve();await release.promise;
  return Response.json({token:'fixture-rotated'});
 });
 await p.accounts.save(cnAccount());
 const refresh=p.auth.refresh();await started.promise;
 const next=cnAccount();next.id='acc_second';next.credential.uid='second';
 await f.cn().accounts.save(next);
 release.resolve();await assert.rejects(refresh,{code:'AUTH_SUPERSEDED'});
 assert.equal((await p.accounts.load()).credential.uid,'second');
 assert.equal((await f.cn().accounts.load()).credential.uid,'second');
 assert.deepEqual(f.calls,[]);
});

test('a denied silent read cannot override a successful concurrent repair',async t=>{
 const f=await fixture(t),auth=f.auth(),id='kimi-oauth-'+randomUUID();
 await f.seed(auth.sessions,id);
 const started=Promise.withResolvers(),release=Promise.withResolvers();
 let blocked=false;
 f.helper.get=async(_id,{interactive})=>{
  if(interactive)return JSON.stringify(session());
  if(!blocked){blocked=true;started.resolve();await release.promise;}
  throw denied();
 };
 const silent=auth.readSession();await started.promise;
 await auth.repair();release.resolve();
 assert.equal((await silent).account.id,'first');assert.equal(auth.recovery,null);
 assert.equal((await auth.readSession()).account.id,'first');
 assert.equal(f.calls.filter(c=>c.action==='delete').length,1);
});
