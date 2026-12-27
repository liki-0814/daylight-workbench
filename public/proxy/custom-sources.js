import { esc } from '../components/html.js';
import {savedWithPiStatus} from './api.js';
import {mergeDiscoveredModels} from '../../core/model-metadata.js';
import {capacityLimit} from './model-options.js';
import {createProxyDrawer} from '../components/proxy-drawer.js';
import {repaintKeepingControl,pinToggle,updateModelHeading} from '../components/model-row.js';
import {modelGroups,renderDraftModelRow,updateModelSummary,renderModelSpeed,updateModelSpeeds} from './model-list.js';
import {selectField} from '../components/select.js';
import {toggleSwitch} from '../components/switch.js';
import { refreshButton, sectionHeading, setRefreshState } from '../components/section.js';
export function createCustomPage({store,onRoutes=()=>{}}){
 const root=document.createElement('section');root.id='proxy-panel-custom';root.className='proxy-provider-page';root.hidden=true;root.setAttribute('role','tabpanel');root.setAttribute('aria-labelledby','proxy-tab-custom');
 root.innerHTML=`<div class="workspace"><section class="proxy-panel">${sectionHeading({title:'自定义上游',className:'custom-proxy-heading',actions:'<button type="button" class="secondary" data-add>新增上游</button>'})}<p data-status role="status" class="proxy-hint"></p><div data-list></div></section></div>`;
 const drawer=createProxyDrawer(root);drawer.element.dataset.editor='';
 const $=s=>root.querySelector(s);let sources=[],busy=false,visible=false,editSession=0;
 const timers=new Map();
 function showText(node,text,transient=false){node.textContent=text;clearTimeout(timers.get(node));if(transient&&text)timers.set(node,setTimeout(()=>{if(node.isConnected&&node.textContent===text)node.textContent='';},2500));else timers.delete(node);}
 function showStatus(text,transient=true){const status=$('[data-status]');if(!status)return;let note=status.querySelector('.proxy-status-note');if(!note){note=document.createElement('span');note.className='proxy-status-note';status.append(note);}showText(note,text,transient);}
 const api=store.api.custom;
 function paintSpeeds(){for(const container of root.querySelectorAll('[data-speed-source]'))updateModelSpeeds(container,store.source(container.dataset.speedSource)?.performance,{stale:!!store.error});}
 const unsubscribe=store.subscribe(paintSpeeds);
 async function load(){const list=$('[data-list]');list.setAttribute('aria-busy','true');if(!sources.length)$('[data-status]').textContent='正在读取已保存的上游…';try{const d=await store.resource('custom','sources',{refresh:true});if(!d)return;sources=d.sources;$('[data-list]').innerHTML=sources.length?sources.map(s=>`<div class="proxy-model" data-speed-source="${esc('custom:'+s.id)}"><div class="proxy-model-heading"><div><strong>${esc(s.name)}</strong><small>${esc(s.baseUrl)} · ${s.models.filter(m=>m.enabled!==false).length} 个模型 · ${s.auth!=='none'&&!s.hasKey?'待填写 Key':s.enabled?'已启用':'已停用'}</small></div><div class="ui-first-line-slot"><button class="text-button" data-edit="${esc(s.id)}">编辑</button></div></div>${s.models.filter(m=>m.enabled!==false).map(m=>`<div><span class="proxy-hint">${esc(m.displayName||m.id)}</span>${renderModelSpeed(m)}</div>`).join('')}</div>`).join(''):'<p class="custom-model-empty">暂无上游</p>';$('[data-status]').innerHTML='<button class="text-button" type="button" data-routes>同名模型的主用与备用，请在模型路由中管理 →</button>'; $('[data-routes]').onclick=onRoutes;paintSpeeds();}catch(e){if(e.name!=='AbortError')$('[data-status]').textContent=e.message;}finally{list.setAttribute('aria-busy','false');}}
 function edit(s={name:'',baseUrl:'',protocol:'chat',auth:'bearer',models:[],enabled:true}){
  const sessionToken=++editSession,sessionAbort=new AbortController();
  let renderAbort=new AbortController();
  let references=[],models=structuredClone(s.models),keys=structuredClone(s.keys||[{id:'default',hasKey:!!s.hasKey,models:s.models}]),auth=s.auth;
  const savedKeyIds=new Set(s.id?keys.map(k=>k.id):[]);
  const rowNotices=new Map();
  const isSavedKey=id=>Boolean(s.id&&savedKeyIds.has(id));
  const keyHint=()=>keys.some(k=>isSavedKey(k.id)&&k.hasKey&&k.needsMigration)?'点「授权迁移」并按 macOS 提示授权。':'';
  const panel=drawer.element;root.querySelector(`[data-edit="${s.id}"]`)?.closest('.proxy-model')?.setAttribute('data-editing','');
  drawer.open(`<form class="proxy-drawer-form"><header class="dialog-header proxy-drawer-header"><h2 id="custom-drawer-title">${s.id?'编辑 '+esc(s.name):'新增上游'}</h2><button type="button" class="text-button" data-close aria-label="关闭编辑">关闭</button></header><div class="form-body proxy-drawer-body"><div class="custom-proxy-grid"><label>名称<input name="name" value="${esc(s.name)}" required maxlength="100" placeholder="为这个服务起个名字"></label><label>Base URL<input name="baseUrl" value="${esc(s.baseUrl)}" placeholder="https://example.com/v1" required type="url"></label><div class="custom-key-field"><div class="custom-key-label ui-field-label"><span>API Key</span><span class="ui-field-label-action ui-section-actions"><button type="button" class="text-button" data-add-key>添加 Key</button>${s.id?'<button type="button" class="text-button" data-resave-keys>重新保存 Key</button>':''}</span></div><div data-key-list></div><p class="proxy-hint" data-key-hint>${keyHint()}</p></div>${selectField({id:'custom-protocol',name:'protocol',label:'API 协议',value:s.protocol,options:[{value:'chat',label:'Chat Completions'},{value:'responses',label:'Responses'},{value:'messages',label:'Anthropic Messages'}]})}</div>
  <section class="custom-model-picker" aria-label="选择模型">${sectionHeading({title:'选择模型 ',titleAddon:'<span data-count></span>',level:3,description:'未选模型保存时移除。',className:'custom-proxy-heading',actions:refreshButton({label:'获取模型',loadingLabel:'获取中…',attrs:{'data-discover':true}})})}<p data-discovery role="status" class="proxy-hint"></p><div data-model-list></div></section>
  <details data-advanced><summary>高级设置</summary><div class="custom-proxy-grid">${selectField({id:'custom-auth',name:'auth',label:'Key 传递方式',value:auth,options:[{value:'bearer',label:'Authorization · Bearer'},{value:'x-api-key',label:'x-api-key'},{value:'none',label:'无认证（本地服务）'}]})}<label>默认输出预算（可选）<input name="defaultMaxTokens" type="number" min="1" value="${s.defaultMaxTokens||''}" placeholder="跟随客户端与上游"></label><label>推理端点（可选）<input name="endpoint" value="${esc(s.endpoint||'')}" placeholder="按协议自动选择"></label><label>模型列表端点<input name="modelsEndpoint" value="${esc(s.modelsEndpoint||'models')}"></label><label>额外请求头（JSON，可选）<input name="extraHeaders" type="password" autocomplete="new-password" placeholder="${s.hasHeaders?'已配置 · 留空保留':'可选'}"></label><label class="proxy-checkbox"><input name="clearHeaders" type="checkbox">清除已保存请求头</label></div><div class="custom-manual"><label>手动添加模型<input data-manual placeholder="上游不支持发现时填写模型 ID"></label><button class="text-button" type="button" data-add-model>添加</button></div></details>
  <div class="custom-save-bar">${toggleSwitch({label:'启用来源',checked:Boolean(s.enabled),inputAttrs:{name:'enabled'}})}</div><p data-result role="status" class="proxy-hint"></p>${s.id?'<div class="custom-proxy-actions"><button class="text-button" type="button" data-test>测试已保存配置</button><button class="text-button" type="button" data-delete>删除来源</button></div>':''}</div><footer class="dialog-footer proxy-drawer-footer"><button class="secondary" type="button" data-cancel>取消</button><button class="primary" type="submit">保存配置</button></footer></form>`,{titleId:'custom-drawer-title',onBeforeClose:disposeSession,returnFocus:()=>s.id?(root.querySelector(`[data-edit="${s.id}"]`)||$('[data-add]')):$('[data-add]')});
  const form=$('form'),result=$('[data-result]'),discovery=$('[data-discovery]');form.dataset.speedSource='custom:'+(s.id||'');
  const activeSession=()=>sessionToken===editSession&&form.isConnected&&panel.open;
  const clearRevealedInputs=()=>{for(const input of form.querySelectorAll('[data-api-key]')){if(input.type==='text'){input.value='';input.type='password';}}};
  function disposeSession(){
   if(sessionToken===editSession)editSession++;
   sessionAbort.abort();renderAbort.abort();rowNotices.clear();
   for(const key of keys)delete key.apiKey;
   for(const input of form.querySelectorAll('[data-api-key]')){input.type='password';input.value='';}
  }
  function keyStateText(k){
   if(k.apiKey)return isSavedKey(k.id)&&k.needsMigration?'待保存（未迁移）':'待保存';
   if(isSavedKey(k.id)&&k.needsMigration&&k.hasKey)return '待授权迁移';
   return k.hasKey?'已保存 · 留空保留':'未配置';
  }
  function paintNotice(row,id){
   const node=row?.querySelector('[data-key-feedback]');if(!node)return;
   const notice=rowNotices.get(id);
   node.textContent=notice?.text||'';
   node.setAttribute('role',notice?.tone==='error'?'alert':'status');
   if(notice?.tone)node.dataset.tone=notice.tone;else node.removeAttribute('data-tone');
  }
  function migrateErrorText(error){
   const raw=String(error?.message||'').trim();
   if(!raw||error?.name==='AbortError'||error?.name==='TimeoutError'||/timeout|failed to fetch|load failed|network|暂时无法连接/i.test(raw))return '请求中断或超时，结果暂不确定；刷新确认后再重试或补填。';
   return raw;
  }
  function renderKeys(){
   renderAbort.abort();renderAbort=new AbortController();
   const cycleSignal=renderAbort.signal;
   clearRevealedInputs();
   const focusedId=document.activeElement?.closest?.('[data-key-id]')?.dataset.keyId;
   const focusKind=document.activeElement?.matches?.('[data-key-show]')?'show':document.activeElement?.matches?.('[data-migrate-key]')?'migrate':document.activeElement?.matches?.('[data-api-key]')?'input':null;
   const hint=$('[data-key-hint]');if(hint)hint.textContent=keyHint();
   $('[data-key-list]').innerHTML=keys.map((k,i)=>{
    const savedLegacy=isSavedKey(k.id)&&k.hasKey&&!!k.needsMigration,notice=rowNotices.get(k.id),showDisabled=busy||(savedLegacy&&!k.apiKey);
    return `<div class="custom-key-row" data-key-id="${esc(k.id)}"${savedLegacy?' data-needs-migration="true"':''}><div class="custom-key-control"><div class="custom-key-input"><input data-api-key type="password" autocomplete="new-password" aria-label="API Key ${i+1}" placeholder="粘贴 API Key ${i+1}"${busy?' disabled':''}><button type="button" class="text-button" data-key-show aria-label="显示 API Key ${i+1}"${showDisabled?' disabled':''}${savedLegacy&&!k.apiKey?' title="请先授权迁移或补填新 Key"':''}>显示</button></div>${savedLegacy?`<button type="button" class="secondary custom-key-migrate" data-migrate-key aria-label="授权迁移 API Key ${i+1}"${busy?' disabled':''}>授权迁移</button>`:''}</div><div class="custom-key-state"><span data-key-state>${esc(keyStateText(k))}</span>${keys.length>1?`<button type="button" class="text-button" data-remove-key${busy?' disabled':''}>移除</button>`:''}</div><p class="custom-key-feedback" data-key-feedback role="${notice?.tone==='error'?'alert':'status'}"${notice?.tone?` data-tone="${esc(notice.tone)}"`:''}>${esc(notice?.text||'')}</p></div>`;
   }).join('');
   for(const row of form.querySelectorAll('[data-key-id]')){
    const index=keys.findIndex(item=>item.id===row.dataset.keyId),k=keys[index];
    const input=row.querySelector('[data-api-key]'),show=row.querySelector('[data-key-show]'),migrate=row.querySelector('[data-migrate-key]');
    input.value=k.apiKey||(k.hasKey?'••••••••••••':'');
    let visible=false,rowAbort=null,loadingKey=false;
    const cancelRead=()=>{rowAbort?.abort();rowAbort=null;loadingKey=false;};
    cycleSignal.addEventListener('abort',cancelRead,{once:true});
    input.onfocus=()=>{if(k.hasKey&&!k.apiKey&&!visible)input.select();};
    input.oninput=()=>{
     cancelRead();
     rowNotices.delete(k.id);
     k.apiKey=input.value;
     const savedLegacy=isSavedKey(k.id)&&k.hasKey&&!!k.needsMigration;
     if(savedLegacy&&!k.apiKey){visible=false;input.type='password';show.textContent='显示';show.setAttribute('aria-label',`显示 API Key ${index+1}`);show.disabled=true;show.title='请先授权迁移或补填新 Key';}
     else{show.disabled=busy;show.removeAttribute('title');}
     show.removeAttribute('aria-busy');
     row.querySelector('[data-key-state]').textContent=keyStateText(k);
     paintNotice(row,k.id);
    };
    show.onclick=async()=>{
     if(busy||loadingKey)return;
     const savedLegacy=isSavedKey(k.id)&&k.hasKey&&!!k.needsMigration;
     if(visible){
      cancelRead();visible=false;
      input.type='password';input.value=k.apiKey||(k.hasKey?'••••••••••••':'');
      show.textContent='显示';show.setAttribute('aria-label',`显示 API Key ${index+1}`);
      return;
     }
     if(k.apiKey){
      cancelRead();rowNotices.delete(k.id);visible=true;
      input.type='text';input.value=k.apiKey;
      show.textContent='隐藏';show.setAttribute('aria-label',`隐藏 API Key ${index+1}`);
      paintNotice(row,k.id);
      return;
     }
     if(savedLegacy){
      rowNotices.set(k.id,{text:'请先授权迁移或补填新 Key。',tone:'error'});
      paintNotice(row,k.id);
      return;
     }
     if(!k.hasKey||!isSavedKey(k.id)){
      visible=true;input.type='text';
      show.textContent='隐藏';show.setAttribute('aria-label',`隐藏 API Key ${index+1}`);
      return;
     }
     cancelRead();
     const controller=new AbortController();rowAbort=controller;loadingKey=true;

     rowNotices.set(k.id,{text:'正在读取…',tone:'busy'});
     show.disabled=true;show.setAttribute('aria-busy','true');
     paintNotice(row,k.id);
     try{
      const data=await api('key',{id:s.id,keyId:k.id},{signal:controller.signal});
      if(controller.signal.aborted||!activeSession()||!row.isConnected||k.apiKey)return;
      if(typeof data?.apiKey!=='string')throw Error('未能读取 Key 内容，请重试或补填');
      rowNotices.delete(k.id);
      input.value=data.apiKey;input.type='text';visible=true;
      show.textContent='隐藏';show.setAttribute('aria-label',`隐藏 API Key ${index+1}`);
     }catch(e){
      if(e.name==='AbortError'||controller.signal.aborted||!activeSession()||!row.isConnected)return;
      visible=false;input.type='password';input.value=k.apiKey||(k.hasKey?'••••••••••••':'');
      rowNotices.set(k.id,{text:e.message||'显示失败，请重试',tone:'error'});
     }finally{
      if(rowAbort===controller){rowAbort=null;loadingKey=false;}
      if(activeSession()&&row.isConnected){
       show.removeAttribute('aria-busy');
       const liveLegacy=isSavedKey(k.id)&&k.hasKey&&!!k.needsMigration;
       show.disabled=busy||(liveLegacy&&!k.apiKey);
       paintNotice(row,k.id);
      }
     }
    };
    if(migrate)migrate.onclick=async()=>{
     if(busy||!isSavedKey(k.id)||!k.hasKey||!k.needsMigration)return;
     renderAbort.abort();clearRevealedInputs();
     rowNotices.set(k.id,{text:'等待 macOS 授权中…（最长 45 秒）',tone:'busy'});
     migrate.textContent='等待授权…';migrate.setAttribute('aria-busy','true');
     paintNotice(row,k.id);
     let migratedOk=false;
     await run(async()=>{
      try{
       const data=await api('migrate-key',{id:s.id,keyId:k.id,revision:s.revision??null},{signal:sessionAbort.signal});
       if(!activeSession())return;
       if(!data||data.migrated!==true)throw Error('迁移结果未确认');
       s.revision=data.revision;
       const savedKey=s.keys?.find(item=>item.id===k.id);if(savedKey){savedKey.needsMigration=false;savedKey.hasKey=true;}
       k.needsMigration=false;k.hasKey=true;
       rowNotices.set(k.id,{text:'已迁移',tone:'success'});
       migratedOk=true;
      }catch(e){
       if(!activeSession())return;
       rowNotices.set(k.id,{text:migrateErrorText(e),tone:'error'});
      }
     });
     if(!activeSession()||!keys.includes(k))return;
     renderKeys();
     const live=form.querySelector(`[data-key-id="${CSS.escape(k.id)}"]`);
     if(migratedOk)(k.apiKey?live?.querySelector('[data-api-key]'):live?.querySelector('[data-key-show]'))?.focus({preventScroll:true});
     else (live?.querySelector('[data-migrate-key]')||live?.querySelector('[data-api-key]'))?.focus({preventScroll:true});
    };
    const remove=row.querySelector('[data-remove-key]');if(remove)remove.onclick=()=>{if(busy)return;cancelRead();rowNotices.delete(k.id);drawer.markDirty();collectModels();keys=keys.filter(n=>n!==k);models=models.filter(m=>keys.some(n=>n.models.some(x=>x.upstreamId===m.upstreamId)));renderKeys();renderModels();showText(result,'待保存');};
   }
   if(focusedId&&focusKind){
    const live=form.querySelector(`[data-key-id="${CSS.escape(focusedId)}"]`);
    const target=focusKind==='show'?live?.querySelector('[data-key-show]'):focusKind==='migrate'?live?.querySelector('[data-migrate-key]'):live?.querySelector('[data-api-key]');
    if(target&&!target.disabled)target.focus({preventScroll:true});
   }
  }
  $('[data-add-key]').onclick=()=>{if(keys.length>=50){showText(result,'最多支持 50 个 Key');return;}drawer.markDirty();keys.push({id:crypto.randomUUID(),enabled:true,hasKey:false,models:[]});renderKeys();};
  renderKeys();
  const resave=$('[data-resave-keys]');if(resave)resave.onclick=()=>{
   const entered=keys.filter(k=>k.apiKey).map(k=>({id:k.id,apiKey:k.apiKey}));
   if(!entered.length){showText(result,'请先重新填写需要恢复的 API Key');return;}
   if(entered.some(k=>!s.keys?.some(saved=>saved.id===k.id))){showText(result,'新 Key 请用「保存配置」');return;}
   run(async()=>{await api('credentials',{id:s.id,keys:entered});await load();await store.refresh();drawer.close();showStatus('Key 已重新保存');});
  };
  function collectModels(){for(const row of form.querySelectorAll('[data-model-index]')){
   const m=models[Number(row.dataset.modelIndex)];m.referenceId=row.querySelector('[data-draft-field="referenceId"] input').value;m.enabled=row.querySelector('[data-selected]').checked;m.id=row.querySelector('[data-alias]').value.trim()||m.upstreamId;
   const vision=row.querySelector('[data-vision]');if(vision&&(vision.checked||typeof m.isVL==='boolean'))m.isVL=vision.checked;
   const contextLimit=Number(row.querySelector('[data-context-limit]').value)||undefined,outputLimit=Number(row.querySelector('[data-output-limit]').value)||undefined;
   let context=Number(row.querySelector('[data-draft-field="contextWindow"] input').value)||contextLimit,output=Number(row.querySelector('[data-draft-field="maxOutputTokens"] input').value)||outputLimit;
   if(context===capacityLimit(m,'contextWindow')&&contextLimit!==capacityLimit(m,'contextWindow'))context=contextLimit;
   if(output===capacityLimit(m,'maxOutputTokens')&&outputLimit!==capacityLimit(m,'maxOutputTokens'))output=outputLimit;
   m.contextLimit=contextLimit;m.outputLimit=outputLimit;m.contextWindow=contextLimit?Math.min(context||contextLimit,contextLimit):undefined;m.maxOutputTokens=outputLimit?Math.min(output||outputLimit,outputLimit):undefined;
   const efforts=[...row.querySelectorAll('[data-effort]:checked')].map(input=>input.value);m.reasoningEfforts=efforts.length?efforts:undefined;
   const effort=row.querySelector('[data-draft-field="effort"] input')?.value;m.effort=effort&&effort!=='auto'&&m.reasoningEfforts?.includes(effort)?effort:undefined;
  }return models;}

  function count(){$('[data-count]').textContent=`已选 ${models.filter(m=>m.enabled!==false).length} / ${models.length}`;}
  const pins=new Map();
  function renderModels(options){const keepPins=Boolean(options?.keepPins||options?.index!==undefined);if(!keepPins)pins.clear();const list=$('[data-model-list]'),open=options?.keepOpen||list.querySelector('.proxy-disabled-models')?.open||false,openIds=new Set([...list.querySelectorAll('[data-model-index]')].filter(row=>row.querySelector('details')?.open).map(row=>models[Number(row.dataset.modelIndex)]?.upstreamId)),active=document.activeElement,focus=active?.closest?.('[data-model-index]')?{id:models[Number(active.closest('[data-model-index]').dataset.modelIndex)]?.upstreamId,selected:active.matches('[data-selected]'),vision:active.matches('[data-vision]'),undo:active.matches('.proxy-undo'),value:active.matches('[data-effort]')?active.value:null,field:active.closest('[data-draft-field]')?.dataset.draftField}:null;const paintRows=()=>{list.innerHTML=models.length?modelGroups(models,(m,i,state)=>renderDraftModelRow(m,i,references,state),{open,pins,key:m=>m.upstreamId,selected:m=>m.enabled!==false}):'<div class="custom-model-empty">填写连接信息后，点击「获取模型」</div>';for(const row of list.querySelectorAll('[data-model-index]')){const id=models[Number(row.dataset.modelIndex)]?.upstreamId;if(openIds.has(id))row.querySelector('details').open=true;if(focus&&focus.id===id){if(focus.selected)row.querySelector('[data-selected]')?.focus({preventScroll:true});else if(focus.vision)row.querySelector('[data-vision]')?.focus({preventScroll:true});else if(focus.undo)(row.querySelector('.proxy-undo')||row.querySelector('[data-selected]'))?.focus({preventScroll:true});else if(focus.field)row.querySelector(`[data-draft-field="${focus.field}"] .select-trigger`)?.focus({preventScroll:true});else if(focus.value)row.querySelector(`[data-effort="${CSS.escape(focus.value)}"]`)?.focus({preventScroll:true});}}};if(options?.index!==undefined)repaintKeepingControl(list,`[data-model-index="${options.index}"] [data-selected]`,paintRows,{focus:true});else if(keepPins)repaintKeepingControl(list,null,paintRows);else paintRows();count();paintSpeeds();}
  const previews=new WeakMap();
  async function previewModel(model){
   const snapshot=structuredClone(model);
   previews.set(model,snapshot);
   const current=()=>form.isConnected&&models.includes(model)&&previews.get(model)===snapshot;
   try{
    const {models:[preview]}=await store.api.request('model-metadata/preview',{source:s.id,models:[snapshot]});
    if(!current())return;
    collectModels();
    for(const key of Object.keys(model)){
     if(JSON.stringify(model[key])!==JSON.stringify(snapshot[key]))preview[key]=model[key];
    }
    models[models.indexOf(model)]=preview;
    renderModels({keepPins:true});
   }catch(error){if(current())showText(result,error.message);}
  }
  $('[data-model-list]').onchange=async e=>{collectModels();if(e.target.closest('[data-draft-field="referenceId"]')){
   return previewModel(models[Number(e.target.closest('[data-model-index]').dataset.modelIndex)]);
  }if(e.target.matches('[data-selected]')){const row=e.target.closest('[data-model-index]'),model=models[Number(row.dataset.modelIndex)];pinToggle(pins,model.upstreamId,!e.target.checked);updateModelHeading(row.querySelector('.proxy-model-heading'),model,{pending:pins.has(model.upstreamId),selected:model.enabled!==false});count();}else if(e.target.matches('[data-context-limit],[data-output-limit],[data-effort]'))renderModels({keepPins:true});else{const row=e.target.closest('[data-model-index]');if(row)updateModelSummary(row,models[Number(row.dataset.modelIndex)]);count();paintSpeeds();}};renderModels();
  void store.api.request('model-metadata').then(data=>{if(!form.isConnected)return;collectModels();references=data.models;renderModels({keepPins:true});if(data.error)discovery.textContent=data.error;}).catch(error=>{if(form.isConnected)discovery.textContent=error.message;});
  function body(){const b=Object.fromEntries(new FormData(form));b.id=s.id;b.keys=keys;b.models=collectModels();b.defaultMaxTokens=b.defaultMaxTokens?Number(b.defaultMaxTokens):undefined;b.enabled=form.elements.enabled.checked;b.clearHeaders=form.elements.clearHeaders.checked;return b;}
  async function run(action){if(busy)return;busy=true;drawer.setBusy(true);form.setAttribute('aria-busy','true');const controls=[...root.querySelectorAll('button,input,workbench-select')];const disabled=controls.map(c=>c.hasAttribute('disabled'));controls.forEach(c=>c.setAttribute('disabled',''));try{await action();}catch(e){showText(result,e.message);}finally{controls.forEach((c,i)=>{if(!disabled[i])c.removeAttribute('disabled');});form.removeAttribute('aria-busy');busy=false;drawer.setBusy(false);}}
  form.addEventListener('change',e=>{if(e.target.id==='custom-protocol'){auth=e.target.value==='messages'?'x-api-key':'bearer';const select=form.querySelector('#custom-auth');if(select)select.value=auth;}});
  $('[data-discover]').onclick=()=>{if(!form.reportValidity())return;const config=body();config.enabled=false;run(async()=>{setRefreshState($('[data-discover]'),{loading:true});discovery.textContent='正在获取模型…';showText(result,'');try{const d=await api('discover',{config});drawer.markDirty();for(const k of keys){const found=d.keys.find(n=>n.id===k.id);if(found)k.models=found.models;}pins.clear();const prior=collectModels();models=(await store.api.request('model-metadata/preview',{source:s.id,models:mergeDiscoveredModels(d.models,prior)})).models;renderModels();discovery.textContent=d.models.length?`发现 ${d.models.length} 个模型`:'上游未返回模型';}catch(e){discovery.textContent='获取失败';throw e;}finally{setRefreshState($('[data-discover]'));}});};
  form.onsubmit=e=>{e.preventDefault();const b=body();b.models=b.models.filter(m=>m.enabled!==false);run(async()=>{const saved=await api('save',b);await load();await store.refresh();drawer.close();showStatus(savedWithPiStatus(`已保存 ${saved.source.name}`,saved),!saved.piSyncError);});};
  $('[data-add-model]').onclick=()=>{
   const input=$('[data-manual]'),id=input.value.trim();if(!id)return;
   collectModels();input.value='';
   if(models.some(m=>m.upstreamId===id))return;
   drawer.markDirty();
   const model={id,upstreamId:id,enabled:false};
   models.push(model);keys[0].models.push({...model});
   renderModels({keepPins:true});
   void previewModel(model);
  };
  $('[data-cancel]').onclick=drawer.requestClose;
  const test=$('[data-test]');if(test)test.onclick=()=>run(async()=>{showText(result,'测试中…');showText(result,(await api('test',{id:s.id})).message,true);});
  const remove=$('[data-delete]');if(remove)remove.onclick=async()=>{if(!await drawer.confirmAction({title:`删除来源“${s.name}”？`,message:'将移除此来源、模型配置及已保存的 Key。'}))return;run(async()=>{const saved=await api('delete',{id:s.id});await load();await store.refresh();drawer.close();showStatus(savedWithPiStatus('来源已删除',saved),!saved.piSyncError);});};
 }
 $('[data-add]').onclick=()=>edit();$('[data-list]').onclick=e=>{const id=e.target.closest('[data-edit]')?.dataset.edit;if(id&&!busy)edit(sources.find(s=>s.id===id));};
 return{element:root,getModel(){return sources.filter(s=>s.enabled).flatMap(s=>s.models).find(m=>m.enabled!==false)?.id;},setVisible(value){root.hidden=!value;if(value&&!visible)void load();visible=value;},dispose(){unsubscribe();for(const timer of timers.values())clearTimeout(timer);timers.clear();}};
}
