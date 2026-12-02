import {actionButton} from './components/button.js';
import {segmentedControl,mountSegmentedControl} from './components/segmented-control.js';
import {createProxyApi,savedWithPiStatus} from './proxy/api.js';
import {createProxyDrawer} from './components/proxy-drawer.js';
import { refreshButton, sectionHeading, setRefreshState } from './components/section.js';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// Enablement is configuration; availability is live health. Keep failed enabled routes visible.
export function selectModelRoutes(routes, { scope = 'all', query = '' } = {}) {
 return routes.filter(route => route.enabled && (scope !== 'multiple' || route.sources.filter(s => s.enabled).length > 1) && route.id.toLowerCase().includes(query.trim().toLowerCase()));
}

export function createRoutesPage({getToken,api:client=createProxyApi(getToken)}) {
 const root=document.createElement('section');root.id='proxy-panel-routes';root.className='proxy-provider-page';root.hidden=true;root.setAttribute('role','tabpanel');root.setAttribute('aria-labelledby','proxy-tab-routes');
 root.innerHTML=`<div class="workspace proxy-workspace"><section class="proxy-panel">${sectionHeading({title:'模型路由',className:'custom-proxy-heading route-heading',actions:refreshButton({ariaLabel:'刷新模型路由',attrs:{'data-refresh':true}})})}<div class="route-toolbar"><label class="route-search"><span>搜索模型</span><input type="search" data-search placeholder="搜索模型名称"></label>${segmentedControl({id:'route-scope',label:'模型范围',value:'multiple',options:[{value:'multiple',label:'多个来源'},{value:'all',label:'全部模型'}]})}</div><p class="proxy-hint" role="status" data-status></p><div data-routes-list></div></section></div>`;
 const $=s=>root.querySelector(s),drawer=createProxyDrawer(root);let routes=[],filter='multiple',visible=false,busy=false;
 const api=(body,query='')=>client.request('routes'+query,body);
 const sourceName=(r,id)=>r.sources.find(s=>s.id===id)?.name || id;
 function render(){const query=$('[data-search]').value,rows=selectModelRoutes(routes,{scope:filter,query});
  $('[data-routes-list]').innerHTML=rows.length?`<div class="route-table"><div class="route-table-head"><span>模型</span><span>来源</span><span>主用</span><span>备用顺序</span><span></span></div>${rows.map(r=>{
   const failed=r.sources.filter(s=>s.enabled&&s.participating&&!s.available),available=r.sources.filter(s=>s.available&&s.participating);
   return `<div class="route-table-row"><div><strong>${esc(r.id)}</strong>${failed.length?`<span class="ui-status-badge is-warning" title="${esc(failed.map(s=>s.name+'：'+s.reason).join('；'))}">${available.length?'部分来源连接失败':'连接失败'}</span>`:''}</div><span>${r.sources.filter(s=>s.enabled).length} 个已启用来源<small class="route-source-count">${available.length} 个可用</small></span><span>${esc(sourceName(r,r.primary))}${r.needsAttention?`<small class="route-warning">${available.length?'主用需调整 · 备用临时接管':'暂无可用来源'}</small>`:''}</span><span>${r.order.filter(id=>id!==r.primary&&!r.excluded.includes(id)).map(id=>esc(sourceName(r,id))).join(' → ') || '—'}</span><div class="route-row-actions">${failed.length?refreshButton({label:'重试',loadingLabel:'重试中…',ariaLabel:'重试 '+r.id+' 的失败来源',attrs:{'data-retry-route':r.id}}):''}${actionButton({variant:'text',label:'调整',attrs:{'data-route':r.id}})}</div></div>`;
  }).join('')}</div>`:'<p class="custom-model-empty">'+(query?'没有匹配的已启用模型':filter==='multiple'?'暂无多个已启用来源的模型，可切换到「全部模型」查看':'暂无已启用模型，请先在来源页面启用模型')+'</p>';
 }
 async function load({refresh=false,retry}={}) {
  if(busy)return;busy=true;const button=retry?[...root.querySelectorAll('[data-retry-route]')].find(b=>b.dataset.retryRoute===retry):$('[data-refresh]');
  setRefreshState(button,{loading:true});$('[data-refresh]').disabled=true;$('[data-status]').textContent=retry?'正在重试失败来源…':'正在读取模型路由…';
  try {routes=(await api(undefined,retry?'?'+new URLSearchParams({retry}):refresh?'?refresh=1':'')).routes;render();const failed=routes.find(r=>r.id===retry)?.sources.filter(s=>s.enabled&&s.participating&&!s.available);$('[data-status]').textContent=retry?failed?.length?'仍有来源连接失败，请检查登录状态与网络后重试。':'连接已恢复。':'';}
  catch(error){$('[data-status]').textContent=error.message;}
  finally{busy=false;setRefreshState(button);setRefreshState($('[data-refresh]'));}
 }
 function edit(route){let order=[...route.order],excluded=[...route.excluded];const sources=route.sources;
  drawer.open(`<form class="proxy-drawer-form"><header class="dialog-header proxy-drawer-header"><div><h2 id="route-drawer-title">调整模型路由</h2><p>${esc(route.id)}</p></div>${actionButton({variant:'text',label:'关闭',attrs:{'data-close':true,'aria-label':'关闭路由编辑'}})}</header><div class="form-body proxy-drawer-body"><p class="proxy-hint">第一项参与路由的来源是主用，其余按顺序作为备用。停用或移除主用后，备用临时接管。</p><div data-priority></div><p class="proxy-hint">已开始输出的请求不会自动切换来源。客户端传入对话标识时，成功的来源会用于该会话后续请求。</p><p data-result class="proxy-hint" role="status"></p></div><footer class="dialog-footer proxy-drawer-footer">${actionButton({label:'取消',attrs:{'data-cancel':true}})}${actionButton({variant:'primary',label:'保存路由',attrs:{type:'submit'}})}</footer></form>`,{titleId:'route-drawer-title',returnFocus:()=>[...root.querySelectorAll('[data-route]')].find(b=>b.dataset.route===route.id)});
  const dialog=drawer.element,form=dialog.querySelector('form'),list=dialog.querySelector('[data-priority]'),result=dialog.querySelector('[data-result]');
  function priorities(){const primary=order.find(id=>!excluded.includes(id));let backup=0;list.innerHTML=order.map((id,index)=>{const s=sources.find(s=>s.id===id);return `<div class="route-priority-row"><div><strong>${esc(s.name)}</strong><span class="route-badge">${excluded.includes(id)?'不参与':id===primary?'主用':'备用 '+(++backup)}</span><small>${s.available?'可用':esc(s.reason)}</small></div><div class="route-priority-actions">${actionButton({variant:'text',label:'设为主用',attrs:{'data-primary':id,disabled:!s.available||id===primary}})}${actionButton({variant:'text',label:'上移',attrs:{'data-move':id,'data-direction':'-1',disabled:index===0,'aria-label':'上移 '+s.name}})}${actionButton({variant:'text',label:'下移',attrs:{'data-move':id,'data-direction':'1',disabled:index===order.length-1,'aria-label':'下移 '+s.name}})}<label class="proxy-checkbox"><input type="checkbox" data-participate="${esc(id)}" ${excluded.includes(id)?'':'checked'}>参与路由</label></div></div>`;}).join('');}
  priorities();list.onclick=event=>{const button=event.target.closest('button');if(!button||button.disabled)return;if(button.dataset.primary){const id=button.dataset.primary;order=order.filter(p=>p!==id);order.unshift(id);excluded=excluded.filter(p=>p!==id);}else if(button.dataset.move){const index=order.indexOf(button.dataset.move),next=index+Number(button.dataset.direction);[order[index],order[next]]=[order[next],order[index]];}else return;drawer.markDirty();priorities();};
  list.onchange=event=>{const id=event.target.dataset.participate;if(!id)return;excluded=excluded.filter(p=>p!==id);if(!event.target.checked)excluded.push(id);drawer.markDirty();priorities();};dialog.querySelector('[data-cancel]').onclick=drawer.requestClose;
  form.onsubmit=async event=>{event.preventDefault();drawer.setBusy(true);const controls=[...form.querySelectorAll('button,input')],disabled=controls.map(c=>c.disabled);controls.forEach(c=>c.disabled=true);try{const saved=await api({id:route.id,order,excluded});await load();drawer.close();$('[data-status]').textContent=savedWithPiStatus('路由已保存',saved);}catch(error){result.textContent=error.message;}finally{drawer.setBusy(false);controls.forEach((c,i)=>c.disabled=disabled[i]);}};
 }
 $('[data-search]').oninput=render;$('[data-refresh]').onclick=()=>{void load({refresh:true});};
 const unmountSegments=mountSegmentedControl($('#route-scope'),{onChange(value){filter=value;render();}});
 $('[data-routes-list]').onclick=event=>{if(busy)return;const retry=event.target.closest('[data-retry-route]')?.dataset.retryRoute;if(retry){void load({retry});return;}const id=event.target.closest('[data-route]')?.dataset.route;if(id)edit(routes.find(r=>r.id===id));};
 return {element:root,dispose(){unmountSegments();},getModel(){return routes.find(r=>r.sources.some(s=>s.available&&s.participating))?.id;},setVisible(value){root.hidden=!value;if(value&&!visible)void load();visible=value;}};
}
