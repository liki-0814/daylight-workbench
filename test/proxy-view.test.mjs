import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createViewSettings} from '../proxy/shared/view-settings.js';
import {writeJson} from '../proxy/shared/store.js';
import {createWorkbench} from '../server.mjs';
import {proxyTabs,visibleTabs,resolveTab,keyboardTab} from '../public/proxy/source-navigation.js';

test('display exclusions share tab registration and preserve utilities and future sources',()=>{
 const tabs=[...proxyTabs,{id:'future',name:'Future',kind:'provider'}];
 const visible=visibleTabs(tabs,['agy','kimi','routes']);assert.equal(visible.some(tab=>tab.id==='agy'),false);assert.equal(visible.some(tab=>tab.id==='future'),true);assert.equal(visible.some(tab=>tab.id==='routes'),true);
 assert.equal(resolveTab(visible,'kimi'),'qoder');assert.equal(resolveTab(visible,'grok'),'grok');
 assert.equal(keyboardTab(visible,'qoder','ArrowRight'),'qwenwork');assert.equal(keyboardTab(visible,'qwenwork','ArrowRight'),'grok');assert.equal(keyboardTab(visible,'custom','ArrowRight'),'routes');assert.equal(keyboardTab(visible,'routes','ArrowRight'),'quota');assert.equal(keyboardTab(visible,'quota','ArrowRight'),'statistics');assert.equal(keyboardTab(visible,'qoder','ArrowLeft'),'future');assert.equal(keyboardTab(visible,'grok','End'),'future');assert.equal(keyboardTab(visible,'grok','Home'),'qoder');
 const utilities=visibleTabs(proxyTabs,proxyTabs.map(tab=>tab.id));assert.deepEqual(utilities.map(tab=>tab.id),['routes','quota','statistics']);assert.equal(resolveTab(utilities,'qoder'),'routes');
});

test('display preferences persist atomically, default without writes, reject invalid or stale updates',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'daylight-view-'));t.after(()=>rm(dir,{recursive:true,force:true}));const file=path.join(dir,'view.json'),settings=createViewSettings(file);
 assert.deepEqual(await settings.read(),{version:0,hiddenSources:[]});await assert.rejects(readFile(file),{code:'ENOENT'});
 for(const hiddenSources of [['agy','agy'],['../agy'],[false],{},Array.from({length:65},(_,i)=>'s'+i)])await assert.rejects(settings.save({version:0,hiddenSources}),{status:400});
 const results=await Promise.allSettled([settings.save({version:0,hiddenSources:['agy','kimi']}),settings.save({version:0,hiddenSources:['grok']})]);assert.equal(results[0].status,'fulfilled');assert.equal(results[1].reason.status,409);
 assert.deepEqual(await createViewSettings(file).read(),{version:1,hiddenSources:['agy','kimi']});
 await writeFile(file,'{"version":1,"hiddenSources":"broken"}');await assert.rejects(settings.save({version:1,hiddenSources:[]}),{status:502});assert.equal(await readFile(file,'utf8'),'{"version":1,"hiddenSources":"broken"}');
});

test('hiding a signed-in source removes it from the running gateway and Pi and showing it restores its models',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'daylight-view-http-'));let reads=0;
 const provider={cache:{},listModels:async()=>{reads++;return[{id:'m',enabled:true,contextWindows:[],reasoningEfforts:[]}];},mediaModels:async()=>[{id:'image',source:'qoder',status:'ready',enabled:true}],auth:{logout(){assert.fail('hiding a source must preserve its login');}}};
 const piDir=path.join(dir,'pi');
 const server=await createWorkbench({dataDir:dir,proxyOptions:{provider,includeGateway:false,includeGrok:false,includeAgy:false,piOptions:{piDir,getInfo:async()=>({installed:true})}},extensionsOptions:{agentsRoot:path.join(dir,'agents'),home:dir,environment:{PATH:'/usr/bin:/bin'}}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await server.closeProxy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
 const base='http://127.0.0.1:'+server.address().port,token=(await(await fetch(base+'/api/state')).json()).token;
 async function api(route,body,authenticated=true){const r=await fetch(base+'/api/proxy/'+route,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...(authenticated?{'X-Workbench-Token':token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});return{status:r.status,value:await r.json()};}
 assert.equal((await api('view',undefined,false)).status,403);assert.deepEqual((await api('view')).value,{version:0,hiddenSources:[]});assert.equal(reads,0);
 const serviceFile=path.join(dir,'qoder/service.json');let runtime=JSON.parse(await readFile(serviceFile));runtime.port=0;
 const probe=(await import('node:net')).createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));runtime.port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
 await api('settings',{port:runtime.port,autoStart:false});await api('service',{enabled:true});
 const pi=async(op,body)=>{const r=await fetch(base+'/api/cli/pi/'+op,{method:body?'POST':'GET',headers:{'Content-Type':'application/json','X-Workbench-Token':token},body:body&&JSON.stringify(body)});assert.equal(r.status,200);return r.json();};
 const configured=async()=>JSON.parse(await readFile(path.join(piDir,'models.json'))).providers.daylight.models.map(m=>m.id);
 await pi('automatic',{enabled:true,requestId:'enable-view-sync',expectedVersion:(await pi('state')).version,defaultModel:'m'});
 assert.deepEqual(await configured(),['m']);
 const before=(await api('status')).value,config=await readFile(serviceFile,'utf8'),calls=reads;
 assert.equal((await api('view',{version:0,hiddenSources:['qoder','agy','kimi','custom']})).status,200);assert.equal(reads,calls);
 const after=(await api('status')).value;assert.equal(after.state,'running');assert.equal(after.startedAt,before.startedAt);assert.equal(await readFile(serviceFile,'utf8'),config);assert.deepEqual((await api('routes')).value.routes,[]);
 const gateway=await fetch(`http://127.0.0.1:${runtime.port}/v1/models`,{headers:{Authorization:'Bearer '+runtime.apiKey}});assert.equal(gateway.status,200);assert.deepEqual((await gateway.json()).data,[]);
 const rejected=await fetch(`http://127.0.0.1:${runtime.port}/v1/responses`,{method:'POST',headers:{Authorization:'Bearer '+runtime.apiKey},body:JSON.stringify({model:'m',input:'test'})});assert.equal((await rejected.json()).error.code,'model_not_found');
 const image=await fetch(`http://127.0.0.1:${runtime.port}/v1/images/generations`,{method:'POST',headers:{Authorization:'Bearer '+runtime.apiKey,'Content-Type':'application/json'},body:JSON.stringify({model:'image',source:'qoder',prompt:'test'})});assert.equal((await image.json()).error.code,'model_not_found');
 assert.deepEqual(await configured(),[]);assert.equal((await pi('state')).pi.defaultModel,'');assert.equal(reads,calls);
 assert.equal((await api('view',{version:0,hiddenSources:[]})).status,409);
 assert.equal((await api('view',{version:1,hiddenSources:[]})).status,200);assert.deepEqual(await configured(),['m']);
 const file=path.join(piDir,'models.json'),edited=(await readFile(file,'utf8'))+'\n';await writeFile(file,edited);
 const saved=await api('view',{version:2,hiddenSources:['qoder']});assert.equal(saved.status,200);assert.match(saved.value.piSyncError,/外部修改/);
 assert.deepEqual((await api('routes')).value.routes,[]);assert.equal(await readFile(file,'utf8'),edited);
});

test('startup applies saved source choices to shared names, custom sources and legacy Pi configuration',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'daylight-hidden-start-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 await writeJson(path.join(dir,'qoder/view.json'),{version:3,hiddenSources:['agy','custom']});
 const piDir=path.join(dir,'pi');
 await writeJson(path.join(piDir,'models.json'),{providers:{daylight:{models:[{id:'hidden'},{id:'legacy-custom'}]},other:{models:[{id:'user-model'}]}}});
 let hiddenReads=0;
 const model=id=>({id,enabled:true}),hidden=async()=>{hiddenReads++;return [model('hidden'),model('shared')];};
 const custom={list:async()=>[{id:'local',name:'Local',enabled:true,models:[model('legacy-custom')]}],providers:async()=>({'custom:local':{source:{id:'local'},listModels:hidden}})};
 const server=await createWorkbench({dataDir:dir,proxyOptions:{provider:{listModels:async()=>[model('shared')]},agyProvider:{listModels:hidden},customSources:custom,includeGateway:false,includeGrok:false,piOptions:{piDir,getInfo:async()=>({installed:true})}}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{await server.closeProxy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const base='http://127.0.0.1:'+server.address().port,token=(await(await fetch(base+'/api/state')).json()).token;
 const state=await(await fetch(base+'/api/cli/pi/state',{headers:{'X-Workbench-Token':token}})).json();
 assert.deepEqual(state.models.map(m=>[m.id,m.usageSources]),[['shared',['qoder']]]);
 assert.deepEqual(state.obsolete.map(m=>m.id),['hidden','legacy-custom']);
 assert.equal(hiddenReads,0);
 assert.equal(state.automatic.enabled,false);
 assert.deepEqual(JSON.parse(await readFile(path.join(piDir,'models.json'))).providers.daylight.models.map(m=>m.id),['hidden','legacy-custom']);
});

test('hidden sources migrate at startup without discovery and reopen without Keychain access',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'daylight-hidden-logins-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 t.mock.method(os,'homedir',()=>home);
 const {Secrets}=await import('../proxy/shared/secrets.js'),{createProxyService}=await import('../proxy/service.js');
 const dir=path.join(home,'Library/Application Support/Daylight'),root=path.join(home,'.daylight/credentials');
 const view={version:1,hiddenSources:['qoder','qoder-cn','qwenwork','custom','agy','codex','kimi','workbuddy','grok','copilot']};
 await writeJson(path.join(dir,'qoder/view.json'),view);
 const ref='codex-oauth-'+crypto.randomUUID(),manifest=path.join(dir,'proxy/credentials/codex-oauth.json');
 await writeJson(manifest,{current:ref,retired:[]});
 await writeJson(path.join(dir,'qwenwork/account.json'),{id:'acc_example',environment:'https://gateway.qwenwork.cn',credential:{access:'fixture',uid:'example',refresh:'fixture'}});
 const calls=[];
 t.mock.method(Secrets.prototype,'run',async(action,id,value,options)=>{
  calls.push([action,id,options.interactive]);
  if(action==='get'&&id===ref)return {value:JSON.stringify({account:{id:'example'},access_token:'fixture'})};
  if(action==='delete'&&id===ref)return {};
  throw Error('unexpected helper call');
 });
 const fetchImpl=async()=>{calls.push('network');throw Error('unexpected network');};
 for(let i=0;i<2;i++){
  const service=await createProxyService({dataDir:dir,includeGateway:true,includeGrok:true,includeAgy:true,fetchImpl,pricingOptions:{enabled:false},piOptions:{piDir:path.join(home,'pi'),getInfo:async()=>({installed:false})}});
  try{await service.initialize();}finally{await service.close();}
  assert.deepEqual(calls,i?[]:[['get',ref,false],['delete',ref,false]]);calls.length=0;
  const {current}=JSON.parse(await readFile(manifest));
  assert.match(current,/^local-codex-oauth-/);
  assert.equal(JSON.parse(await readFile(path.join(root,current+'.json'))).account.id,'example');
  assert.equal(JSON.parse(await readFile(path.join(root,'qwenwork.json'))).credential.uid,'example');
  assert.deepEqual(JSON.parse(await readFile(path.join(dir,'qoder/view.json'))),view);
 }
});
