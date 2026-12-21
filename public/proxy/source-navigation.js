import {savedWithPiStatus} from './api.js';
import {revealWithin} from '../components/focus.js';
import {createProxyDrawer} from '../components/proxy-drawer.js';
import {esc} from '../components/html.js';
import {actionButton} from '../components/button.js';
import {toggleSwitch} from '../components/switch.js';
import {clientIcon} from '../components/client-icons.js';
import {segmentedControl,mountSegmentedControl,setSegmentedValue,segmentKeyboardValue} from '../components/segmented-control.js';
import {proxySourceTabs} from '../../core/proxy-sources.js';

export const proxyTabs=[
 ...proxySourceTabs,
 {id:'routes',name:'模型路由',kind:'utility'},
 {id:'quota',name:'账户额度',kind:'utility'},
 {id:'statistics',name:'使用统计',kind:'utility'},
];
export function visibleTabs(tabs,hiddenSources=[]){return tabs.filter(tab=>tab.kind==='utility'||!hiddenSources.includes(tab.id));}
export function resolveTab(tabs,selected){return tabs.some(tab=>tab.id===selected)?selected:tabs[0]?.id;}
export function keyboardTab(tabs,selected,key){return segmentKeyboardValue(tabs.map(tab=>({...tab,value:tab.id})),selected,key);}
const sourceIconMarkup=tab=>clientIcon(tab.id,'source-brand');
function sortManagedTabs(managedTabs,hiddenSources){
 if(!Array.isArray(hiddenSources))return managedTabs;
 const hidden=new Set(hiddenSources),enabled=[],disabled=[];
 for(const tab of managedTabs)(hidden.has(tab.id)?disabled:enabled).push(tab);
 return [...enabled,...disabled];
}
function reorderSourceRows(list,orderedIds,keepId){
 if(!list)return;
 const byId=new Map([...list.children].map(row=>[row.dataset.sourceRow,row]));
 const desired=orderedIds.map(id=>byId.get(id)).filter(Boolean);
 if(desired.length!==list.children.length||desired.every((row,index)=>list.children[index]===row))return;
 const anchorIndex=keepId?orderedIds.indexOf(keepId):-1;
 if(anchorIndex>=0&&byId.has(keepId)){
  const anchor=byId.get(keepId);
  let beforeRef=anchor;
  for(let i=anchorIndex-1;i>=0;i--){
   const row=desired[i];
   if(beforeRef.previousElementSibling!==row)list.insertBefore(row,beforeRef);
   beforeRef=row;
  }
  let afterRef=anchor;
  for(let i=anchorIndex+1;i<desired.length;i++){
   const row=desired[i];
   if(afterRef.nextElementSibling!==row)list.insertBefore(row,afterRef.nextElementSibling);
   afterRef=row;
  }
  return;
 }
 for(let i=0;i<desired.length;i++){
  const row=desired[i];
  if(list.children[i]!==row)list.insertBefore(row,list.children[i]||null);
 }
}

export function createSourceNavigation({api,tabs=proxyTabs,onChange}){
 const managedTabs=tabs.filter(tab=>tab.kind!=='utility');
 const element=document.createElement('div');element.className='proxy-navigation';
 element.innerHTML=`<div class="proxy-navigation-row">${segmentedControl({id:'proxy-source-tabs',label:'反向代理页面',value:tabs[0]?.id,mode:'tabs',className:'proxy-tabs',hidden:true,options:tabs.map(tab=>({value:tab.id,label:tab.name,id:'proxy-tab-'+tab.id,controls:'proxy-panel-'+tab.id}))})}${actionButton({label:'来源管理',attrs:{'data-source-display':true}})}</div><p class="proxy-hint sr-only" data-navigation-status role="status">正在读取来源管理设置…</p>`;
 const $=selector=>element.querySelector(selector),trigger=$('[data-source-display]'),tablist=$('[role=tablist]'),navStatus=$('[data-navigation-status]');
 const drawer=createProxyDrawer(element);drawer.element.classList.add('source-manager-drawer');
 const buildDrawerMarkup=()=>`<div class="proxy-drawer-form"><header class="dialog-header proxy-drawer-header source-manager-header"><div class="source-manager-heading"><h2 id="source-manager-title">来源管理</h2><p class="source-manager-summary" data-display-count role="status">正在读取…</p></div><button type="button" data-close aria-label="关闭"></button></header><div class="form-body proxy-drawer-body source-manager-body"><div class="source-manager-feedback" data-display-feedback hidden><p class="proxy-error" data-display-error role="alert" hidden></p><p class="source-manager-status" data-display-status role="status" hidden></p>${actionButton({label:'重新读取',className:'small-button',attrs:{'data-display-reload':true,hidden:true}})}</div><ul class="source-manager-list" aria-label="来源开关">${sortManagedTabs(managedTabs,snapshot?.hiddenSources).map(tab=>`<li class="source-manager-row" data-source-row="${esc(tab.id)}" data-enabled="false">${toggleSwitch({labelHtml:`${sourceIconMarkup(tab)}<span class="source-manager-name">${esc(tab.name)}</span>`,labelPosition:'start',compact:true,ariaLabel:tab.name,className:'source-manager-toggle',inputAttrs:{value:tab.id,'data-source-switch':tab.id,disabled:true}})}</li>`).join('')}</ul></div><footer class="source-manager-footer"><p>关闭来源会停止转发和额度查询，账号保持登录。Pi 自动同步时会移除该来源独有的模型。</p></footer></div>`;
 const d=selector=>drawer.element.querySelector(selector);
 let snapshot,verified=false,selected=tabs[0].id,ready=false,disposed=false,pendingRead,saving=false,savingId=null,pendingHidden=null,readEpoch=0,displayError='',displayStatus='',displayTone='',reloadVisible=false;
 const lifetime=new AbortController();
 const available=()=>visibleTabs(tabs,snapshot?.hiddenSources);
 const activeHidden=()=>pendingHidden??snapshot?.hiddenSources??[];
 function paint(){
  const active=document.activeElement,wasFocused=tablist.contains(active),shown=available();selected=resolveTab(shown,selected);
  for(const tab of tabs){const button=$('#proxy-tab-'+tab.id),visible=shown.includes(tab);button.hidden=!visible;}
  setSegmentedValue(tablist,selected);tablist.hidden=!ready;
  onChange({selected,ready,hiddenSources:snapshot?[...snapshot.hiddenSources]:undefined});
  if(ready&&wasFocused&&active.hidden)$('#proxy-tab-'+selected)?.focus({preventScroll:true});
 }
 function select(id){selected=resolveTab(available(),id);paint();}
 function syncFeedback(){
  const errorEl=d('[data-display-error]'),statusEl=d('[data-display-status]'),reloadEl=d('[data-display-reload]'),feedback=d('[data-display-feedback]');
  if(!feedback)return;
  errorEl.textContent=displayError;errorEl.hidden=!displayError;
  statusEl.textContent=displayStatus;statusEl.hidden=!displayStatus;
  if(displayTone)statusEl.dataset.tone=displayTone;else statusEl.removeAttribute('data-tone');
  reloadEl.hidden=!reloadVisible;
  feedback.hidden=!displayError&&!displayStatus&&!reloadVisible;
 }
 function syncDrawer(){
  if(!drawer.element.open)return;
  const hidden=activeHidden(),count=d('[data-display-count]');
  const enabledCount=managedTabs.filter(tab=>!hidden.includes(tab.id)).length;
  if(count)count.textContent=snapshot?(verified||saving?`已启用 ${enabledCount} 个来源${saving?" · 正在保存…":""}`:'未能核实最新设置'):(reloadVisible?'暂未读取到设置':'正在读取…');
  if(!saving&&snapshot){
   const body=d('.source-manager-body'),scrollTop=body?.scrollTop||0;
   const active=document.activeElement,keepId=active?.matches?.('[data-source-switch]')?active.value:null;
   reorderSourceRows(d('.source-manager-list'),sortManagedTabs(managedTabs,snapshot.hiddenSources).map(tab=>tab.id),keepId);
   if(body&&body.scrollTop!==scrollTop)body.scrollTop=scrollTop;
   if(keepId&&active.matches(':focus-visible'))revealWithin(body,active.closest('[data-source-row]'));
  }
  for(const tab of managedTabs){
   const row=d(`[data-source-row="${CSS.escape(tab.id)}"]`),input=d(`[data-source-switch="${CSS.escape(tab.id)}"]`);
   if(!row||!input)continue;
   const enabled=Boolean(snapshot)&&!hidden.includes(tab.id),isBusy=saving&&savingId===tab.id;
   input.checked=enabled;
   row.dataset.enabled=String(enabled);
   row.dataset.busy=String(isBusy);
   input.disabled=!verified&&!saving;
   if(saving){input.setAttribute('aria-disabled','true');}else{input.removeAttribute('aria-disabled');}
   if(isBusy){input.setAttribute('aria-busy','true');}else{input.removeAttribute('aria-busy');}
  }
  syncFeedback();
  drawer.setBusy(saving);
 }
 const fetchView=()=>api.request('view',undefined,{signal:lifetime.signal});
 async function read({fromDrawer=false}={}){
  if(disposed||saving)return;
  if(pendingRead)return pendingRead;
  const epoch=readEpoch;
  if(fromDrawer){displayError='';displayStatus=snapshot?'':'正在读取已保存的设置…';displayTone='';reloadVisible=false;syncDrawer();}
  pendingRead=(async()=>{
   try{
    const result=await fetchView();
    if(disposed||epoch!==readEpoch||saving)return;
    readEpoch++;snapshot=result;verified=true;ready=true;
    displayError='';displayStatus='';displayTone='';reloadVisible=false;
    paint();navStatus.hidden=true;navStatus.classList.add('sr-only');
    syncDrawer();
   }catch(error){
    if(disposed||error.name==='AbortError'||epoch!==readEpoch||saving)return;
    verified=false;ready=true;
    displayError=error.message;displayStatus='读取成功后才能切换来源。';displayTone='';reloadVisible=true;
    paint();navStatus.hidden=false;navStatus.classList.remove('sr-only');
    navStatus.textContent='来源管理设置读取失败，已保留当前显示；可在“来源管理”中重试。';
    syncDrawer();
   }finally{pendingRead=null;}
  })();
  return pendingRead;
 }
 async function saveToggle(id,nextChecked){
  if(disposed||saving||!verified||!snapshot){syncDrawer();return;}
  const nextHidden=snapshot.hiddenSources.filter(item=>item!==id);
  if(!nextChecked)nextHidden.push(id);
  const expectedVersion=snapshot.version;
  saving=true;savingId=id;pendingHidden=nextHidden;
  displayError='';displayStatus='';displayTone='';reloadVisible=false;
  syncDrawer();
  let verifyFailed=false;
  try{
   const result=await api.request('view',{version:expectedVersion,hiddenSources:nextHidden},{signal:lifetime.signal});
   if(disposed)return;
   readEpoch++;snapshot=result;verified=true;pendingHidden=null;
   displayError='';
   displayStatus=result.piSyncError?savedWithPiStatus('已保存',result):'';
   displayTone=result.piSyncError?'warning':'';
   reloadVisible=false;
   paint();
   navStatus.hidden=false;navStatus.classList.toggle('sr-only',!result.piSyncError);
   navStatus.textContent=savedWithPiStatus('来源设置已保存',result);
  }catch(error){
   if(disposed||error.name==='AbortError')return;
   pendingHidden=null;displayError=error.message;displayTone='';
   navStatus.hidden=false;navStatus.classList.remove('sr-only');
   navStatus.textContent=`来源设置保存结果待核实：${error.message}`;
   try{
    const latest=await fetchView();
    if(disposed)return;
    readEpoch++;snapshot=latest;verified=true;reloadVisible=false;
    displayStatus='已重新核对最新设置。';
    navStatus.textContent=displayError+'。'+displayStatus;
    paint();
   }catch(verifyError){
    if(disposed||verifyError.name==='AbortError')return;
    verified=false;reloadVisible=true;verifyFailed=true;
    displayStatus='未能核实最新设置，请重新读取后再试。';
   }
  }finally{
   saving=false;savingId=null;pendingHidden=null;
   if(!disposed){
    const active=document.activeElement,hadSwitchFocus=drawer.element.open&&Boolean(active?.matches?.('[data-source-switch]'));
    syncDrawer();
    const after=document.activeElement;
    if(verifyFailed&&drawer.element.open&&hadSwitchFocus&&(after===document.body||after===drawer.element||after?.disabled))d('[data-display-reload]')?.focus({preventScroll:true});
   }
  }
 }
 function bindDrawer(){
  d('[data-display-reload]').onclick=()=>void read({fromDrawer:true});
  for(const input of drawer.element.querySelectorAll('[data-source-switch]')){
   input.addEventListener('click',event=>{
    if(saving||!verified||!snapshot)event.preventDefault();
   });
   input.addEventListener('change',()=>{
    if(saving||!verified||!snapshot){syncDrawer();return;}
    void saveToggle(input.value,input.checked);
   });
  }
 }
 function openDrawer(){
  if(drawer.element.open)return;
  drawer.open(buildDrawerMarkup(),{titleId:'source-manager-title',returnFocus:trigger,trackDirty:false,allowCloseWhileBusy:true});
  bindDrawer();
  if(saving||pendingRead){syncDrawer();return;}
  void read({fromDrawer:true});
 }
 trigger.onclick=openDrawer;
 const unmountTabs=mountSegmentedControl(tablist,{onChange:select});
 return{element,select,load:read,get ready(){return ready;},dispose(){disposed=true;lifetime.abort();unmountTabs();drawer.dispose();}};
}
