import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,link,mkdir,mkdtemp,readFile,readdir,rename,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter,once} from 'node:events';
import {PassThrough} from 'node:stream';
import {CustomSources} from '../proxy/custom/sources.js';
import {Secrets} from '../proxy/shared/secrets.js';
import {hasCleanupPending} from '../proxy/shared/credential-files.js';
import {createManagement} from '../proxy/management.js';
import {createWorkbench} from '../server.mjs';

const config={name:'Fixture',baseUrl:'https://upstream.invalid/v1',protocol:'chat',auth:'bearer',enabled:true};
const model=id=>({id,upstreamId:'vendor-'+id,enabled:true});
const denied=()=>Object.assign(new Error('synthetic-private-error'),{code:'EKEYCHAIN_AUTH_FAILED'});
const draft=()=>({...config,keys:[
 {id:'a',apiKey:'synthetic-first',models:[model('shared')]},
 {id:'b',apiKey:'synthetic-second',models:[model('shared'),model('extra')]}
],extraHeaders:'{"X-Project":"synthetic-header"}'});
const legacy=()=>({...config,id:'source',hasKey:true,hasHeaders:true,models:[model('shared')],manual:{untouched:true}});
const json=async file=>JSON.parse(await readFile(file,'utf8'));
async function fixture(t){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'daylight-custom-files-'));
 t.after(()=>rm(dataDir,{recursive:true,force:true,maxRetries:3}));
 const directory=path.join(dataDir,'custom-proxy'),file=path.join(directory,'sources.json'),vault=path.join(directory,'credentials.json');
 const calls=[],requests=[];
 const unexpected=()=>{calls.push('unexpected helper');throw denied();};
 const keychain={get:unexpected,set:unexpected,delete:unexpected,previous:unexpected};
 const open=options=>new CustomSources({dataDir,keychain,fetchImpl:async(url,init)=>{
  requests.push({url,headers:init.headers});return Response.json({data:[{id:'shared'}]});
 },...options});
 const seed=async list=>{
  await mkdir(directory,{mode:0o700,recursive:true});
  await writeFile(file,JSON.stringify(list),{mode:0o600});
 };
 return {dataDir,directory,file,vault,calls,requests,open,seed};
}

test('private custom credentials survive restart, preserve Key permissions and never require a helper',async t=>{
 const f=await fixture(t);
 for(const method of ['previous','run'])t.mock.method(Secrets.prototype,method,()=>{f.calls.push(method);throw denied();});
 const owner=new CustomSources({dataDir:f.dataDir,fetchImpl:async()=>Response.json({data:[]})});
 assert.deepEqual(await owner.migrateCredentials(),{migrated:0,failed:0});
 await owner.save(draft(),{validateOnly:true});
 await owner.discoverAll(draft());
 assert.deepEqual(await readdir(f.dataDir),[]);
 const saved=await owner.save(draft());
 assert.equal((await stat(f.directory)).mode&0o777,0o700);
 for(const file of [f.file,f.vault])assert.equal((await stat(file)).mode&0o777,0o600);
 assert.deepEqual((await readdir(f.directory)).sort(),['credentials.json','sources.json']);
 const ids=[...saved.keys.map(k=>k.credentialId),saved.headerCredentialId];
 assert.equal(new Set(ids).size,3);
 assert(ids.every(id=>id.startsWith('local-')));
 const restarted=f.open();
 assert.deepEqual(await restarted.migrateCredentials(),{migrated:0,failed:0});
 const p=(await restarted.providers())['custom:'+saved.id],traces=[];
 const management=createManagement({registry:{custom:restarted,providers:{}},router:{conflicts:[]}});
 const list=await management.call('/api/proxy/custom/sources');
 assert.doesNotMatch(JSON.stringify([saved,list,p.snapshot(),await json(f.file)]),/synthetic-|apiKey|extraHeaders/);
 await assert.rejects(management.call('/api/proxy/custom/sources/key'),{status:404});
 assert.deepEqual(await management.call('/api/proxy/custom/sources/key',{id:saved.id,keyId:'b'}),{apiKey:'synthetic-second'});
 await p.forward({model:'extra',messages:[]},'chat',{observe:event=>traces.push(event)});
 assert.equal(f.requests.at(-1).headers.Authorization,'Bearer synthetic-second');
 assert.equal(f.requests.at(-1).headers['X-Project'],'synthetic-header');
 assert.doesNotMatch(JSON.stringify(traces),/synthetic-/);
 assert.deepEqual(f.calls,[]);
});

test('rotations, blank drafts, removal and clear only affect the owned local values',async t=>{
 const f=await fixture(t),c=f.open(),s=await c.save(draft());
 const other=await c.save({...config,apiKey:'synthetic-other'});
 const blank=await c.save({...s,keys:s.keys.map(k=>({...k,credentialId:other.keys[0].credentialId,apiKey:''})),headerCredentialId:'forged'});
 assert.deepEqual(blank.keys,s.keys);assert.equal(blank.headerCredentialId,s.headerCredentialId);
 const changed=await c.save({...blank,apiKey:'synthetic-replaced',extraHeaders:'{"X-New":"synthetic-new"}'});
 assert.notEqual(changed.keys[0].credentialId,s.keys[0].credentialId);
 assert.notEqual(changed.headerCredentialId,s.headerCredentialId);
 assert.equal(changed.keys[1].credentialId,s.keys[1].credentialId);
 await assert.rejects(c.headers(s),{status:401});
 const again=await c.resaveCredentials({id:s.id,keys:[{id:'b',apiKey:'synthetic-updated'}]});
 assert.equal(again.keys[0].credentialId,changed.keys[0].credentialId);
 assert.equal(again.headerCredentialId,changed.headerCredentialId);
 assert.notEqual(again.keys[1].credentialId,changed.keys[1].credentialId);
 assert.doesNotMatch(await readFile(f.vault,'utf8'),/synthetic-(first|second|header)/);
 const single=await c.save({...again,keys:[again.keys[1]],clearHeaders:true});
 assert.equal(single.headerCredentialId,undefined);
 assert.equal((await c.headers(single))['X-New'],undefined);
 assert.equal(await c.readKey(single.id,'b'),'synthetic-updated');
 const cleared=await c.save({...single,clearKey:true,enabled:false});
 assert.equal(cleared.keys[0].credentialId,undefined);
 assert.equal(cleared.hasKey,false);
 const restarted=f.open();
 await assert.rejects(restarted.readKey(single.id));
 await assert.rejects(restarted.discover(single.id));
 await restarted.remove(single.id);
 assert.equal(await restarted.readKey(other.id),'synthetic-other');
 assert.deepEqual(Object.keys((await json(f.vault)).entries),[other.keys[0].credentialId]);
 await restarted.remove(other.id);
 assert.deepEqual((await json(f.vault)).entries,{});
 assert.deepEqual(f.calls,[]);assert.deepEqual(f.requests,[]);
});

test('reject wide permissions, links and non-files without following or overwriting targets',async t=>{
 for(const kind of ['root','directory','source','vault','hardlink','wide-directory','wide-file','non-file']){
  const f=await fixture(t),c=f.open(),s=await c.save(draft());
  const target=path.join(f.dataDir,'target'),original=await readFile(f.vault,'utf8');
  let owner=c;
  if(kind==='root'){await symlink(f.dataDir,target);owner=f.open({dataDir:target});}
  if(['directory','source','vault'].includes(kind)){
   const file=kind==='directory'?f.directory:kind==='source'?f.file:f.vault;
   await rename(file,target);await symlink(target,file);
  }
  if(kind==='hardlink')await link(f.vault,target);
  if(kind==='wide-directory')await chmod(f.directory,0o755);
  if(kind==='wide-file')await chmod(f.vault,0o644);
  if(kind==='non-file'){await rename(f.vault,target);await mkdir(f.vault);}
  await assert.rejects(owner.readKey(s.id),{code:'CUSTOM_STORAGE_INVALID'},kind);
  await assert.rejects(owner.save({...s,apiKey:'synthetic-rejected'}),{code:'CUSTOM_STORAGE_INVALID'},kind);
  assert.equal(await readFile(kind==='non-file'?target:f.vault,'utf8'),original);
  assert.deepEqual(f.calls,[]);
 }
});

test('missing, misbound or corrupt local data never falls back to a historical item or echoes file content',async t=>{
 const f=await fixture(t),c=f.open(),s=await c.save(draft());
 const before=await readFile(f.file,'utf8'),vault=await json(f.vault);
 const wrongOwner=structuredClone(vault);
 wrongOwner.entries[s.keys[0].credentialId].keyId='b';
 await writeFile(f.vault,JSON.stringify(wrongOwner));
 await assert.rejects(c.readKey(s.id,'a'));
 for(const data of ['synthetic-corruption {','null','{"version":9,"entries":{}}','{"version":1,"entries":[]}',JSON.stringify({...vault,entries:{bad:{value:'synthetic-corruption'}}})]){
  await writeFile(f.vault,data);
  const safe=error=>error.code==='CUSTOM_STORAGE_INVALID'&&!error.message.includes('synthetic-');
  await assert.rejects(c.readKey(s.id),safe);
  await assert.rejects(c.save({...s,apiKey:'synthetic-rejected'}),safe);
  await assert.rejects(c.remove(s.id),safe);
  assert.equal(await readFile(f.file,'utf8'),before);
  assert.equal(await readFile(f.vault,'utf8'),data);
 }
 await unlink(f.vault);
 await assert.rejects(c.readKey(s.id));
 await assert.rejects(c.discoverAll(s.id));
 assert.deepEqual(await c.migrateCredentials(),{migrated:0,failed:0});
 for(const broken of ['synthetic-corruption {','{}',JSON.stringify([{...s,apiKey:'synthetic-corruption'}]),JSON.stringify([{...s,headerCredentialId:'../outside'}])]){
  await writeFile(f.file,broken);
  await assert.rejects(c.save(draft()),{code:'CUSTOM_STORAGE_INVALID'});
  assert.equal(await readFile(f.file,'utf8'),broken);
 }
 assert.deepEqual(f.calls,[]);assert.deepEqual(f.requests,[]);
});

test('silent import reads current first, uses only a verified backup on ACL denial and retains manual fields',async t=>{
 const f=await fixture(t),original=legacy(),other={...legacy(),id:'other',headerCredentialId:'old-header',
  keys:[{id:'a',hasKey:true,enabled:false,credentialId:'old-key',models:[model('manual')]},{id:'b',hasKey:true,models:[]}]};
 await f.seed([original,other]);
 const helper=path.join(f.dataDir,'updates/backup/Daylight.app/Contents/Resources/DaylightCredentials');
 await mkdir(path.dirname(helper),{recursive:true});await writeFile(helper,'fake');
 const current=path.join(f.dataDir,'current'),checks=[],calls=[];
 const keychain=new Secrets({
  currentHelperPath:current,
  verifyHelper:async(file,reference)=>checks.push([file,reference]),
  spawnImpl(file,args){
   const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
   child.stdin.once('data',bytes=>{
    const {action,id,interactive}=JSON.parse(bytes);
    calls.push([file,args,action,id,interactive,checks.length]);
    if(file===current&&id==='other:credential:old-key'){child.stderr.end('钥匙串操作失败：-25293');child.emit('close',1);return;}
    child.stdout.end(JSON.stringify({value:id.includes(':headers')?'{"X-Scope":"synthetic-scope"}':'synthetic-'+id}));
    child.emit('close',0);
   });
   return child;
  }
 });
 const c=f.open({keychain});
 const result=await Promise.all([c.migrateCredentials(),c.migrateCredentials()]);
 assert.deepEqual(result,[{migrated:5,failed:0},{migrated:5,failed:0}]);
 assert.deepEqual(checks,[[helper,current]]);
 assert.deepEqual(calls.map(([file,,action,id])=>[file,action,id]),[
  [current,'get','source'],[current,'get','source:headers'],
  [current,'delete','source'],[current,'delete','source:headers'],
  [current,'get','other:credential:old-key'],[helper,'get','other:credential:old-key'],
  [current,'get','other:key:b'],[current,'get','other:headers:old-header'],
  [current,'delete','other:credential:old-key'],[current,'delete','other:key:b'],[current,'delete','other:headers:old-header']
 ]);
 assert(calls.every(([file,args,,,interactive,verified])=>!args.length&&interactive==='fail'&&(file===current||verified===1)));
 assert.equal(hasCleanupPending(f.dataDir),true,'the current helper denied one deletion');
 const stored=await json(f.file);
 assert.deepEqual(stored[0].manual,original.manual);assert.deepEqual(stored[1].keys[0].models,other.keys[0].models);
 assert.equal(stored[1].keys[0].enabled,false);assert.doesNotMatch(JSON.stringify(stored),/synthetic-/);
 const next=f.open();
 assert.deepEqual(await next.migrateCredentials(),{migrated:0,failed:0});
 assert.equal(await next.readKey('source'),'synthetic-source');
 assert.equal(await next.readKey('other','a'),'synthetic-other:credential:old-key');
 assert.equal((await next.headers(stored[1]))['X-Scope'],'synthetic-scope');
 assert.deepEqual(f.calls,[]);assert.deepEqual(f.requests,[]);
});

test('unreadable old items stay configured and can be replaced without touching the helper again',async t=>{
 const f=await fixture(t);await f.seed([legacy()]);
 const before=await readFile(f.file,'utf8'),attempts=[];
 const refuse=async(id,options)=>{attempts.push([id,options]);throw denied();};
 const c=f.open({keychain:{get:refuse,previous:()=>({get:refuse})}});
 assert.deepEqual(await c.migrateCredentials(),{migrated:0,failed:2});
 assert.equal(await readFile(f.file,'utf8'),before);
 await assert.rejects(c.readKey('source'),error=>error.status===401&&!error.message.includes('synthetic-'));
 assert.equal(attempts.length,5);
 assert(attempts.every(([,o])=>o.interactive===false&&o.timeoutMs<=4000));
 const updated=await c.resaveCredentials({id:'source',keys:[{id:'default',apiKey:'synthetic-reentry'}]});
 assert.deepEqual(updated.manual,legacy().manual);
 const saved=await c.save({...updated,extraHeaders:'{"X-Scope":"synthetic-reentry-header"}'});
 const h=await c.headers(saved);
 assert.equal(h.Authorization,'Bearer synthetic-reentry');
 assert.equal(h['X-Scope'],'synthetic-reentry-header');
 await assert.rejects(c.headers(legacy()));
 await c.remove(saved.id);
 assert.equal(attempts.length,5);
 assert.deepEqual(f.requests,[]);
});

test('one migration deadline covers all reads and publication, including abort after the last read',async t=>{
 for(const abort of [false,true]){
  const f=await fixture(t),controller=new AbortController(),timeouts=[];
  await f.seed([legacy(),{...legacy(),id:'later'}]);
  let clock=0;
  const c=f.open({now:()=>clock,keychain:{get:async(id,options)=>{
   timeouts.push(options.timeoutMs);
   if(id==='source'){clock=14975;return 'synthetic-first';}
   if(abort)controller.abort();else clock=15000;
   return '{"X-Scope":"synthetic-header"}';
  }}});
  const before=await readFile(f.file,'utf8');
  assert.deepEqual(await c.migrateCredentials({signal:controller.signal}),{migrated:0,failed:2});
  assert.deepEqual(timeouts,[4000,25]);
  assert.equal(await readFile(f.file,'utf8'),before);
  assert.deepEqual(await readdir(f.directory),['sources.json']);
 }
});

test('late migration cannot supersede a concurrent credential replacement or removal',async t=>{
 for(const remove of [false,true]){
  const f=await fixture(t);await f.seed([{...legacy(),hasHeaders:false}]);
  const ready=Promise.withResolvers(),read=Promise.withResolvers();
  const c=f.open({keychain:{get:async()=>{ready.resolve();return read.promise;}}});
  const migration=c.migrateCredentials();await ready.promise;
  if(remove)await c.remove('source');
  else await c.resaveCredentials({id:'source',keys:[{id:'default',apiKey:'synthetic-concurrent'}]});
  read.resolve('synthetic-old');
  assert.deepEqual(await migration,{migrated:0,failed:1});
  if(remove)assert.deepEqual(await c.list(),[]);
  else assert.equal(await f.open().readKey('source'),'synthetic-concurrent');
 }
});

test('failed readback or source publish keeps all old references and values, then permits a retry',async t=>{
 for(const failure of ['readback','publish']){
  const f=await fixture(t),c=f.open(),s=await c.save(draft());
  const before=await readFile(f.file,'utf8'),vault=await json(f.vault);
  const read=c.store.read.bind(c.store),replace=c.store.replace.bind(c.store);
  let injected=false;
  if(failure==='readback')t.mock.method(c.store,'read',async file=>{
   const result=await read(file);
   if(file===f.vault&&!injected&&Object.keys(result.data.entries).length>3){
    injected=true;
    Object.values(result.data.entries).find(item=>item.value==='synthetic-next').value='mismatch';
   }
   return result;
  });
  else t.mock.method(c.store,'replace',async(file,...args)=>{
   if(file===f.file&&!injected){injected=true;throw new Error('fixture publication failed');}
   return replace(file,...args);
  });
  const input={...s,apiKey:'synthetic-next',extraHeaders:'{"X-Next":"synthetic-next-header"}'};
  await assert.rejects(c.save(input));assert(injected);
  assert.equal(await readFile(f.file,'utf8'),before);assert.deepEqual(await json(f.vault),vault);
  assert.equal(await f.open().readKey(s.id),'synthetic-first');
  assert.equal((await c.headers(s))['X-Project'],'synthetic-header');
  const updated=await c.save(input);
  assert.equal((await c.headers(updated))['X-Next'],'synthetic-next-header');
  assert.equal(await c.readKey(s.id),'synthetic-next');
 }
});

test('uncertain publish and failed cleanup never delete active credentials or resurrect old ones',async t=>{
 const f=await fixture(t),c=f.open(),s=await c.save(draft());
 const replace=c.store.replace.bind(c.store);
 t.mock.method(c.store,'replace',async(file,...args)=>{
  await replace(file,...args);
  if(file===f.file)throw new Error('fixture lost acknowledgement');
 });
 await assert.rejects(c.save({...s,apiKey:'synthetic-committed'}),/acknowledgement/);
 const restarted=f.open();
 assert.equal(await restarted.readKey(s.id),'synthetic-committed');
 t.mock.method(restarted.store,'cleanup',async()=>{throw new Error('fixture cleanup denied');});
 const changed=await restarted.save({...s,apiKey:'synthetic-final',clearHeaders:true});
 const next=f.open();
 assert.equal(await next.readKey(s.id),'synthetic-final');
 assert.equal((await next.headers(changed))['X-Project'],undefined);
 await assert.rejects(next.headers(s));
 assert.deepEqual(f.calls,[]);
});

test('old keyless metadata stays readable, with no credential operations or implicit writes',async t=>{
 const f=await fixture(t),c=f.open();
 await f.seed([{...config,id:'test',auth:'none',models:[model('shared')]}]);
 await chmod(f.directory,0o755);await chmod(f.file,0o644);
 assert.deepEqual(await c.migrateCredentials(),{migrated:0,failed:0});
 const p=(await c.providers())['custom:test'];
 await p.forward({model:'shared',messages:[]},'chat');
 assert.equal(f.requests[0].headers.Authorization,undefined);
 assert.deepEqual(await readdir(f.directory),['sources.json']);
 await assert.rejects(c.save(draft()),{code:'CUSTOM_STORAGE_INVALID'});
 assert.deepEqual(f.calls,[]);
});

test('a withheld legacy Key does not block migration or failover of its sibling',async t=>{
 const f=await fixture(t);
 const keys=['a','b'].map(id=>({id,enabled:true,hasKey:true,models:[model('shared')]}));
 await f.seed([{...legacy(),keys}]);
 const calls=[];
 const c=f.open({keychain:{get:async id=>{
  calls.push(id);
  if(id.endsWith(':a'))throw denied();
  return id.endsWith(':headers')?'{"X-Project":"synthetic-header"}':'synthetic-second';
 }}});
 assert.deepEqual(await c.migrateCredentials(),{migrated:2,failed:1});
 const [s]=await json(f.file);
 assert.deepEqual(s.keys[0],keys[0]);
 assert.match(s.keys[1].credentialId,/^local-/);
 assert.match(s.headerCredentialId,/^local-/);
 const p=(await c.providers())['custom:source'];
 await p.forward({model:'shared',messages:[]},'chat');
 assert.equal(f.requests.length,1);
 assert.equal(f.requests[0].headers.Authorization,'Bearer synthetic-second');
 assert.equal(f.requests[0].headers['X-Project'],'synthetic-header');
 assert.deepEqual(calls,['source:key:a','source:key:b','source:headers','source:key:a']);
 const replaced=await c.resaveCredentials({id:s.id,keys:[{id:'a',apiKey:'synthetic-reentry'}]});
 assert.equal(replaced.keys[1].credentialId,s.keys[1].credentialId);
 assert.deepEqual(await c.migrateCredentials(),{migrated:0,failed:0});
 assert.equal(calls.length,4);
});

test('legacy reads that finish after re-entry and credentials echoed in discovery errors are not returned',async t=>{
 const f=await fixture(t),ready=Promise.withResolvers(),read=Promise.withResolvers();
 await f.seed([{...legacy(),hasHeaders:false}]);
 const c=f.open({keychain:{get:async()=>{ready.resolve();return read.promise;}}});
 const loading=c.readKey('source');await ready.promise;
 const next=await c.save({...legacy(),apiKey:'synthetic-current',extraHeaders:'{"X-Test":"synthetic-on-wire"}'});
 read.resolve('synthetic-old');
 await assert.rejects(loading,{status:401});
 for(const fetchImpl of [
  async(_url,{headers})=>{throw new TypeError(headers.Authorization);},
  async(_url,{headers})=>new Response(headers['X-Test']),
  async(_url,{headers})=>new Response(headers.Authorization,{status:403})
 ]){
  await assert.rejects(f.open({fetchImpl}).discoverAll(next.id),error=>error.status===400&&!error.message.includes('synthetic-'));
 }
 assert.deepEqual(f.calls,[]);
});

test('a competing writer or external source edit cannot publish a stale snapshot',async t=>{
 const f=await fixture(t),owner=f.open(),other=f.open();
 const original=await owner.save(draft()),before=await json(f.vault);
 const ready=Promise.withResolvers(),resume=Promise.withResolvers();
 const replace=owner.store.replace.bind(owner.store);
 t.mock.method(owner.store,'replace',async(file,...args)=>{
  if(file===f.file){ready.resolve();await resume.promise;}
  return replace(file,...args);
 });
 const pending=owner.save({...original,apiKey:'synthetic-staged',clearHeaders:true});
 await ready.promise;
 try{
  await assert.rejects(other.save({...original,apiKey:'synthetic-race'}),{status:409});
  const stored=await json(f.file);stored[0].name='external edit';
  await writeFile(f.file,JSON.stringify(stored));
 }finally{resume.resolve();}
 await assert.rejects(pending,{status:409});
 assert.deepEqual(await json(f.vault),before);
 const [current]=await other.list();
 assert.equal(current.name,'external edit');
 assert.equal(await other.readKey(original.id),'synthetic-first');
 await other.save({...current,apiKey:'synthetic-retry'});
 assert.equal(await owner.readKey(original.id),'synthetic-retry');
});

test('aborting between readback and the source rename rolls back the staged batch',async t=>{
 const f=await fixture(t),controller=new AbortController();
 await f.seed([legacy()]);
 const c=f.open({keychain:{get:async id=>id.endsWith(':headers')?'{"X-Test":"synthetic-header"}':'synthetic-key'}});
 const replace=c.store.replace.bind(c.store),before=await readFile(f.file,'utf8');
 t.mock.method(c.store,'replace',async(file,...args)=>{
  if(file===f.file)controller.abort();
  return replace(file,...args);
 });
 assert.deepEqual(await c.migrateCredentials({signal:controller.signal}),{migrated:0,failed:2});
 assert(controller.signal.aborted);
 assert.equal(await readFile(f.file,'utf8'),before);
 assert.deepEqual((await json(f.vault)).entries,{});
 assert.deepEqual(f.requests,[]);
});

const migrationPath='/api/proxy/custom/sources/migrate-key';
const singleKey={id:'source',keyId:'default',revision:null};

test('manual migration prompts the current helper for one saved reference and preserves its siblings and models',async t=>{
 const f=await fixture(t),other={...legacy(),id:'other'};
 const source={...legacy(),revision:'old',headerCredentialId:'old-header',keys:[
  {id:'a',hasKey:true,models:[model('shared')]},
  {id:'b',hasKey:true,enabled:false,credentialId:'old-key',models:[model('manual')]},
  {id:'empty',hasKey:false,models:[]}
 ]};
 await f.seed([source,other]);
 const keychain=new Secrets({currentHelperPath:path.join(f.dataDir,'mock-current'),spawnImpl(file,args){
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
  child.stdin.once('data',bytes=>{
   const request=JSON.parse(bytes);
   f.calls.push([file,args,request]);
   child.stdout.end(JSON.stringify({value:request.id==='source:key:a'?'synthetic-sibling':'synthetic-selected'}));child.emit('close',0);
  });
  return child;
 }});
 const custom=f.open({keychain}),management=createManagement({registry:{custom,providers:{}},router:{conflicts:[]}});
 const list=async()=>(await management.call('/api/proxy/custom/sources')).sources[0].keys.map(k=>k.needsMigration);
 assert.deepEqual(await list(),[true,true,false]);
 assert.equal('needsMigration' in (await custom.list())[0].keys[0],false);
 const input={id:source.id,keyId:'b',revision:source.revision};
 await assert.rejects(management.call(migrationPath,input),{status:404});
 for(const bad of [{...input,account:'other'},{...input,helperPath:'other'},{...input,credentialId:'other'},
  {...input,keyId:['a','b']},{...input,id:'../other'},{...input,revision:4},{id:'source',keyId:'b'}]){
  await assert.rejects(custom.migrateKey(bad),{status:400});
 }
 for(const bad of [{...input,id:'other',revision:null},{...input,id:'missing'},{...input,keyId:'empty'}]){
  await assert.rejects(custom.migrateKey(bad),{status:404});
 }
 await assert.rejects(custom.migrateKey({...input,revision:null}),{status:409});
 assert.deepEqual(f.calls,[]);
 const result=await custom.migrateKey(input);
 assert.deepEqual(result,{migrated:true,revision:result.revision});assert.ok(result.revision&&result.revision!==source.revision);
 const [saved,untouched]=await json(f.file);
 assert.match(saved.keys[1].credentialId,/^local-/);
 assert.deepEqual(saved,{...source,revision:result.revision,keys:source.keys.map(k=>k.id==='b'?{...k,credentialId:saved.keys[1].credentialId}:k)});
 assert.deepEqual(untouched,other);
 assert.deepEqual(await list(),[true,false,false]);
 assert.equal(await f.open().readKey('source','b'),'synthetic-selected');
 for(const revision of [source.revision,result.revision])await assert.rejects(custom.migrateKey({...input,revision}),{status:409});
 await assert.rejects(custom.migrateKey({...input,keyId:'a'}),{status:409});
 const expected=id=>[
  [keychain.currentHelperPath,[],{action:'get',id,interactive:'allow'}],
  [keychain.currentHelperPath,[],{action:'delete',id,interactive:'fail'}]
 ];
 assert.deepEqual(f.calls,expected('source:credential:old-key'));
 const second=await custom.migrateKey({...input,keyId:'a',revision:result.revision});
 assert.notEqual(second.revision,result.revision);
 assert.deepEqual(await list(),[false,false,false]);
 assert.deepEqual((await json(f.file))[0].keys[1],saved.keys[1]);
 const restarted=f.open();
 assert.equal(await restarted.readKey('source','a'),'synthetic-sibling');
 assert.equal(await restarted.readKey('source','b'),'synthetic-selected');
 assert.deepEqual(f.calls,[...expected('source:credential:old-key'),...expected('source:key:a')]);
 assert.equal(hasCleanupPending(f.dataDir),false);
 assert.deepEqual(f.requests,[]);
});

test('cancelled, denied, missing and failed manual reads are sanitized, never retried and allow re-entry',async t=>{
 const f=await fixture(t);await f.seed([legacy()]);
 const before=await readFile(f.file,'utf8');
 let code;
 const c=f.open({keychain:{
  get:async(id,options)=>{
   f.calls.push([id,options.interactive]);
   if(code)throw Object.assign(denied(),{code,status:418});
  },
  previous(){f.calls.push('unexpected fallback');}
 }});
 for(const [failure,status] of [['EKEYCHAIN_CANCELLED',409],['EKEYCHAIN_TIMEOUT',504],['EKEYCHAIN_AUTH_FAILED',403],
  ['EKEYCHAIN_INTERACTION_REQUIRED',403],['EKEYCHAIN_UNAVAILABLE',502],['unknown',502],[null,404]]){
  code=failure;
  await assert.rejects(c.migrateKey(singleKey),error=>{
   assert.equal(error.status,status);assert.doesNotMatch(error.message,/synthetic-/);return true;
  });
  assert.deepEqual(f.calls.splice(0),[['source',true]]);
  assert.equal(await readFile(f.file,'utf8'),before);
  assert.deepEqual(await readdir(f.directory),['sources.json']);
 }
 const saved=await c.resaveCredentials({id:'source',keys:[{id:'default',apiKey:'synthetic-reentered'}]});
 await assert.rejects(c.migrateKey({...singleKey,revision:saved.revision}),{status:409});
 assert.equal(await f.open().readKey('source'),'synthetic-reentered');
 assert.deepEqual(f.calls,[]);assert.deepEqual(f.requests,[]);
});

test('only one prompt runs at once, and edits, re-entry or deletion while waiting always win',async t=>{
 for(const change of ['edit','resave','remove']){
  const f=await fixture(t),waiting=Promise.withResolvers(),answer=Promise.withResolvers();
  await f.seed([legacy(),{...legacy(),id:'other'}]);
  const c=f.open({keychain:{get:async(id,options)=>{f.calls.push(id);waiting.resolve(options);return answer.promise;}}});
  const pending=c.migrateKey(singleKey);
  const options=await waiting.promise;
  assert.ok(options.interactive&&options.timeoutMs>0&&options.timeoutMs<=45000);
  for(const id of ['source','other'])await assert.rejects(c.migrateKey({...singleKey,id}),{code:'CUSTOM_MIGRATION_BUSY'});
  await assert.rejects(c.migrateCredentials(),{code:'CUSTOM_MIGRATION_BUSY'});
  if(change==='remove')await c.remove('source');
  if(change==='resave')await c.resaveCredentials({id:'source',keys:[{id:'default',apiKey:'synthetic-new'}]});
  if(change==='edit')await f.seed([{...legacy(),models:[model('edited')]},{...legacy(),id:'other'}]);
  const before=await readFile(f.file,'utf8');
  answer.resolve('synthetic-late');
  await assert.rejects(pending,{status:409,code:'CUSTOM_KEY_CHANGED'});
  assert.equal(await readFile(f.file,'utf8'),before);
  if(change==='resave')assert.equal(await f.open().readKey('source'),'synthetic-new');
  else await assert.rejects(readFile(f.vault),{code:'ENOENT'});
  assert.deepEqual(f.calls,['source']);assert.deepEqual(f.requests,[]);
 }
});

test('manual migration terminates a stalled helper and rejects late results at the 45 second deadline',async t=>{
 const f=await fixture(t),waiting=Promise.withResolvers(),answer=Promise.withResolvers(),deadline=new AbortController();
 await f.seed([legacy()]);
 const c=f.open({keychain:{get:async(id,options)=>{waiting.resolve(options);return answer.promise;}}});
 t.mock.method(AbortSignal,'timeout',ms=>{assert.equal(ms,45000);return deadline.signal;});
 const pending=c.migrateKey(singleKey);
 const {signal}=await waiting.promise;deadline.abort();
 await assert.rejects(pending,{status:504,code:'EKEYCHAIN_TIMEOUT'});
 assert.ok(signal.aborted);
 answer.resolve('synthetic-late');
 assert.deepEqual(await json(f.file),[legacy()]);
 assert.deepEqual(await readdir(f.directory),['sources.json']);
});

test('post-commit cleanup times out silently without reporting a failed migration or retrying lost references',async t=>{
 const f=await fixture(t),deadline=new AbortController(),started=Promise.withResolvers();
 await f.seed([{...legacy(),hasHeaders:false}]);
 const timeout=AbortSignal.timeout.bind(AbortSignal);
 t.mock.method(AbortSignal,'timeout',ms=>ms===1000?deadline.signal:timeout(ms));
 const c=f.open({keychain:{
  get:async()=> 'synthetic-committed',
  delete:async(id,options)=>{started.resolve({id,options});return new Promise(()=>{});}
 }});
 const migration=c.migrateKey(singleKey);
 const {id,options}=await started.promise;
 assert.equal(id,'source');assert.equal(options.interactive,false);assert.equal(options.timeoutMs,1000);
 assert.equal(await f.open().readKey('source'),'synthetic-committed');
 deadline.abort();const result=await migration;
 assert(options.signal.aborted);assert(hasCleanupPending(f.dataDir));
 assert.deepEqual(result,{migrated:true,revision:(await json(f.file))[0].revision});
 const restart=f.open();
 assert.deepEqual(await restart.migrateCredentials(),{migrated:0,failed:0});
 assert.equal(await restart.readKey('source'),'synthetic-committed');assert.deepEqual(f.calls,[]);
});

test('ambiguous Keychain references and manual replacement never authorize deleting an old item',async t=>{
 const f=await fixture(t);
 const keys=['a','b'].map(id=>({id,hasKey:true,enabled:true,models:[model('shared')],credentialId:'same'}));
 await f.seed([{...legacy(),keys}]);
 const c=f.open({keychain:{
  get:async id=>{f.calls.push(['get',id]);return 'synthetic-shared';},
  delete:async id=>f.calls.push(['delete',id])
 }});
 await c.migrateKey({...singleKey,keyId:'a'});
 assert(hasCleanupPending(f.dataDir));
 assert.equal(await c.readKey('source','a'),'synthetic-shared');
 await c.resaveCredentials({id:'source',keys:[{id:'b',apiKey:'synthetic-refilled'}]});
 await c.save({...(await c.list())[0],extraHeaders:'{"X-Scope":"synthetic-refilled"}'});
 await c.migrateCredentials();
 assert.deepEqual(f.calls,[['get','source:credential:same']]);
});

test('cleanup rechecks ownership after a pending deletion and ignores explicitly cleared headers',async t=>{
 const f=await fixture(t);
 const keys=['a','b'].map(id=>({id,hasKey:true,enabled:true,models:[model('shared')]}));
 await f.seed([{...legacy(),keys,hasHeaders:false,headerCredentialId:'cleared'}]);
 const waiting=Promise.withResolvers(),done=Promise.withResolvers();
 const c=f.open({keychain:{
  get:async id=>{f.calls.push(['get',id]);return 'synthetic-imported';},
  delete:async id=>{f.calls.push(['delete',id]);waiting.resolve();await done.promise;}
 }});
 const migration=c.migrateCredentials();await waiting.promise;
 await c.resaveCredentials({id:'source',keys:[{id:'b',apiKey:'synthetic-new'}]});
 done.resolve();
 assert.deepEqual(await migration,{migrated:2,failed:0});
 assert.deepEqual(f.calls,[['get','source:key:a'],['get','source:key:b'],['delete','source:key:a']]);
 assert.equal(await f.open().readKey('source','b'),'synthetic-new');assert(hasCleanupPending(f.dataDir));
});

test('isolated sources cannot invoke a default system helper, and injected vaults are never retired',async t=>{
 const f=await fixture(t);await f.seed([{...legacy(),hasHeaders:false}]);
 for(const method of ['run','previous'])t.mock.method(Secrets.prototype,method,()=>{f.calls.push(method);throw denied();});
 const c=new CustomSources({dataDir:f.dataDir});
 assert.deepEqual(await c.migrateCredentials(),{migrated:0,failed:1});
 await assert.rejects(c.migrateKey(singleKey),{status:502});
 await assert.rejects(c.readKey('source'));
 const data=new Map(),secrets={
  get:async id=>{if(!data.has(id))throw denied();return data.get(id);},
  set:async(id,value)=>data.set(id,value),delete:async()=>f.calls.push('unexpected deletion')
 };
 const injected=f.open({secrets,keychain:secrets,legacySecrets:{get:async()=> 'synthetic-legacy',delete:secrets.delete}});
 assert.deepEqual(await injected.migrateCredentials(),{migrated:1,failed:0});
 assert.equal(await injected.readKey('source'),'synthetic-legacy');
 assert.deepEqual(f.calls,[]);assert(!hasCleanupPending(f.dataDir));
});

test('manual migration rolls back on readback failure or expiry immediately before publication',async t=>{
 for(const failure of ['readback','deadline']){
  const f=await fixture(t);await f.seed([legacy()]);
  let clock=0,corrupted=false;
  const c=f.open({now:()=>clock,keychain:{get:async()=> 'synthetic-selected',delete:async id=>f.calls.push(id)}});
  const read=c.store.read.bind(c.store),replace=c.store.replace.bind(c.store);
  if(failure==='readback')t.mock.method(c.store,'read',async file=>{
   const result=await read(file);
   if(file===f.vault&&!corrupted&&Object.keys(result.data.entries).length){
    corrupted=true;
    Object.values(result.data.entries)[0].value='synthetic-mismatch';
   }
   return result;
  });
  else t.mock.method(c.store,'replace',async(file,...args)=>{
   if(file===f.file)clock=45000;
   return replace(file,...args);
  });
  await assert.rejects(c.migrateKey(singleKey),{status:failure==='readback'?500:504});
  assert.deepEqual(await json(f.file),[legacy()]);assert.deepEqual((await json(f.vault)).entries,{});
  assert.deepEqual(f.calls,[]);
  assert.equal((await c.migrateKey(singleKey)).migrated,true);
  assert.deepEqual(f.calls,['source']);
  assert.equal(await f.open().readKey('source'),'synthetic-selected');
 }
});

test('only the explicit same-origin Web POST can authorize migration, and disconnect cancels it', {timeout:10000},async t=>{
 const f=await fixture(t),{dataDir}=f,waiting=Promise.withResolvers(),late=Promise.withResolvers();
 const custom=f.open({keychain:{get:async(id,options)=>{
  f.calls.push([id,options.interactive]);
  if(f.calls.length===1){waiting.resolve(options.signal);return late.promise;}
  if(f.calls.length===2)throw denied();
  return 'synthetic-authorized';
 }}});
 const clientRoots=Object.fromEntries(['codex','qoder','pi'].map(id=>[id,path.join(dataDir,id)]));
 const server=await createWorkbench({dataDir,
  extensionsOptions:{agentsRoot:path.join(dataDir,'agents'),clientRoots,home:dataDir,environment:{PATH:''}},
  proxyOptions:{customSources:custom,includeAgy:false,includeGrok:false,includeGateway:false,
   provider:{listModels:async()=>[]},pricingOptions:{enabled:true},
   piOptions:{piDir:clientRoots.pi,getInfo:async()=>({installed:false})},
   fetchImpl:async url=>{f.requests.push(url);throw Error('unexpected network');}}
 });
 try{
  await f.seed([{...legacy(),hasHeaders:false}]);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const {token}=await (await fetch(base+'/api/state')).json();
  const agent={Authorization:'Bearer '+(await readFile(path.join(dataDir,'agent-token'),'utf8')).trim()};
  const web={'x-workbench-token':token},sameOrigin={...web,Origin:base};
  const post=(route,headers=sameOrigin,body=singleKey,signal)=>fetch(base+route,{
   method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body),signal
  });
  const list=async()=>{
   const res=await fetch(base+'/api/proxy/custom/sources',{headers:web});assert.equal(res.status,200);
   const value=await res.json();assert.doesNotMatch(JSON.stringify(value),/synthetic-/);return value.sources[0];
  };
  assert.equal((await list()).keys[0].needsMigration,true);
  for(const headers of [web,{Origin:base},{...web,Origin:'https://wrong.invalid'},{...agent,Origin:base}]){
   assert.equal((await post(migrationPath,headers)).status,403);
  }
  assert.equal((await fetch(base+migrationPath,{headers:sameOrigin})).status,404);
  for(const alias of ['/api/proxy/custom/migrate-key','/api/custom-proxy/sources/migrate-key','/api/proxy-tools/migrate-key',migrationPath+'?account=other']){
   assert.equal((await post(alias)).status,404);
  }
  assert.equal((await post('/api/v1/proxy/custom/sources/migrate-key',agent)).status,404);
  assert.equal((await post('/api/v1/proxy/prepare',agent,{action:{type:'source.migrate-key',...singleKey}})).status,400);
  assert.equal((await post(migrationPath,sameOrigin,{...singleKey,account:'other'})).status,400);
  assert.deepEqual(f.calls,[]);
  const controller=new AbortController(),pending=post(migrationPath,sameOrigin,singleKey,controller.signal);
  const signal=await waiting.promise,aborted=once(signal,'abort');
  assert.equal((await post(migrationPath)).status,409);
  controller.abort();await assert.rejects(pending,{name:'AbortError'});await aborted;
  late.resolve('synthetic-disconnected');
  const refused=await post(migrationPath);assert.equal(refused.status,403);
  assert.doesNotMatch(await refused.text(),/synthetic-/);
  assert.equal((await list()).keys[0].needsMigration,true);
  const res=await post(migrationPath);assert.equal(res.status,200);
  const saved=await list();
  assert.ok(saved.revision);assert.equal(saved.keys[0].needsMigration,false);
  assert.deepEqual(await res.json(),{migrated:true,revision:saved.revision});
  const status=await (await fetch(base+'/api/proxy/sources',{headers:web})).json();
  assert.equal(status.sources.find(s=>s.id==='custom:source').state,'unchecked');
  assert.doesNotMatch(await readFile(f.file,'utf8'),/needsMigration|synthetic-/);
  assert.equal((await post(migrationPath)).status,409);
  assert.deepEqual(await (await post('/api/proxy/custom/sources/key')).json(),{apiKey:'synthetic-authorized'});
  const restart=f.open();assert.deepEqual(await restart.migrateCredentials(),{migrated:0,failed:0});
  assert.equal(await restart.readKey('source'),'synthetic-authorized');
  assert.deepEqual(f.calls,Array(3).fill(['source',true]));assert.deepEqual(f.requests,[]);
 }finally{
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));await server.closeProxy();
 }
});

test('only official DeepSeek sources expose balances, separately for each enabled key and currency',async t=>{
 const f=await fixture(t),calls=[];
 const custom=f.open({fetchImpl:async(url,options)=>{
  calls.push({url,options});
  return Response.json({balance_infos:[{currency:'CNY',total_balance:'3.12'},{currency:'USD',total_balance:'0'}],extra:'private-detail'});
 }});
 const source=await custom.save({...draft(),baseUrl:'https://api.deepseek.com/v1'});
 for(const baseUrl of ['https://api.deepseek.com.invalid','http://api.deepseek.com','https://api.deepseek.com/team']){
  await custom.save({...draft(),baseUrl});
 }
 const providers=await custom.providers();
 const id='custom:'+source.id;
 for(const [name,provider] of Object.entries(providers)){
  assert.equal(provider.snapshot().capabilities.quota,name===id);
  if(name!==id)await assert.rejects(provider.quota());
 }
 assert.equal(calls.length,0);
 const server=await createWorkbench({dataDir:f.dataDir,extensionsOptions:{agentsRoot:path.join(f.dataDir,'agents'),clientRoots:{},home:f.dataDir,environment:{PATH:''}},
  proxyOptions:{customSources:custom,includeAgy:false,includeGrok:false,includeGateway:false,provider:{listModels:async()=>[]},pricingOptions:{enabled:false}}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await server.closeProxy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const base='http://127.0.0.1:'+server.address().port;
 const {token}=await (await fetch(base+'/api/state')).json();
 const endpoint=base+'/api/proxy/sources/'+encodeURIComponent(id)+'/quota';
 assert.equal((await fetch(endpoint)).status,403);
 const response=await fetch(endpoint,{headers:{'x-workbench-token':token}});
 assert.equal(response.status,200);
 const data=await response.json();
 assert.deepEqual(data.buckets.map(b=>[b.unit,b.remaining]),[['CNY',3.12],['USD',0],['CNY',3.12],['USD',0]]);
 assert.doesNotMatch(JSON.stringify(data),/synthetic|private-detail|usedPercent/);
 assert.equal(calls.length,2);
 for(const {url,options} of calls){
  assert.equal(url,'https://api.deepseek.com/user/balance');
  assert.equal(options.redirect,'error');
  assert.deepEqual(Object.keys(options.headers).sort(),['Accept','Authorization']);
 }
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const {stdout}=await promisify(execFile)('python3',['skills/daylight-workbench/scripts/workbench.py','--url',base,'--data-dir',f.dataDir,'proxy-quota','--source',id]);
 assert.deepEqual(JSON.parse(stdout).buckets,data.buckets);
});

test('custom balance rejects invalid replies and late results after provider removal',async t=>{
 const f=await fixture(t);
 let reply=async()=>Response.json({balance_infos:[{currency:'CNY',total_balance:null}]});
 const custom=f.open({fetchImpl:()=>reply()});
 const source=await custom.save({...draft(),baseUrl:'https://api.deepseek.com'});
 const provider=(await custom.providers())['custom:'+source.id];
 await assert.rejects(provider.quota(),/余额查询失败/);
 const start=Promise.withResolvers(),pending=Promise.withResolvers();
 reply=()=>{start.resolve();return pending.promise;};
 const task=provider.quota();await start.promise;provider.close();
 pending.resolve(Response.json({balance_infos:[{currency:'CNY',total_balance:'20'}]}));
 await assert.rejects(task);
});
