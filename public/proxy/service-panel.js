import {sectionHeading,refreshButton,setRefreshState,disclosureSection,mountDisclosures} from '../components/section.js';
import {actionButton} from '../components/button.js';
import {selectField} from '../components/select.js';
import {createDialogShell} from '../components/dialog-shell.js';
import {buttonSwitch,toggleSwitch} from '../components/switch.js';
const cleanupNotice=id=>`<p id="${id}" class="proxy-hint credential-cleanup-note" role="status" hidden>部分旧凭据未能清理，可能仍保留在钥匙串或原数据目录。请在手动清理前核对对应账号。</p>`;
const template=`<div class="workspace proxy-common"><section class="proxy-panel" aria-label="代理服务">        <div class="proxy-service">
          <div><h2><span id="service-dot" class="proxy-dot"></span><span id="service-state">正在读取状态…</span></h2><p id="service-note">代理默认关闭，按需开启。</p></div>
          <div class="proxy-service-actions">${toggleSwitch({label:'随 Daylight 启动',labelPosition:'start',compact:true,className:'proxy-autostart',inputAttrs:{id:'service-autostart'}})}${buttonSwitch({id:'service-switch',ariaLabel:'开启代理',checked:false,disabled:true,large:true})}</div>
        </div>
        ${cleanupNotice('credential-cleanup')}
        <div id="service-error" class="proxy-error" role="alert" hidden></div>
</section>${disclosureSection({id:'proxy-connect-details',className:'proxy-disclosure proxy-connect',title:'接入配置',appearance:'panel',content:`
        <div class="ui-form-row"><span class="proxy-caption">客户端协议</span><div id="protocol-control" class="proxy-protocol"></div></div>
        <div class="ui-form-row"><label class="proxy-caption" for="base-url">Base URL</label>
        <div class="proxy-copy"><input id="base-url" readonly value="正在读取…" spellcheck="false">${actionButton({label:'复制',className:'small-button',attrs:{id:'copy-url',disabled:true}})}</div></div>
        <div class="ui-form-row"><label class="proxy-caption" for="api-key">API Key</label>
        <div class="proxy-copy"><input id="api-key" type="password" readonly value="" placeholder="正在读取…" autocomplete="off" spellcheck="false">${actionButton({label:'显示',className:'small-button',attrs:{id:'show-key',disabled:true}})}${actionButton({label:'复制',className:'small-button',attrs:{id:'copy-key',disabled:true}})}</div></div>
        <div class="proxy-connect-actions ui-form-offset">${actionButton({label:'复制请求示例',attrs:{id:'copy-example',disabled:true}})}${actionButton({label:'测试连接',attrs:{id:'test-connection',disabled:true}})}</div>
        <p id="connection-result" class="proxy-hint ui-form-offset" role="status" hidden></p>
      `})}
</div>`;
const settingsTemplate=`${sectionHeading({title:'反向代理',description:'全局端口、自动启动与运行环境',actions:refreshButton({ariaLabel:'刷新代理设置',attrs:{id:'refresh-proxy-settings'}})})}<p id="proxy-settings-loading" class="proxy-hint" role="status">正在读取代理状态…</p><p id="proxy-settings-error" class="ui-feedback" role="alert" hidden></p><form id="settings-form" class="proxy-settings-form">
        ${cleanupNotice('settings-credential-cleanup')}
        <p id="settings-readonly" class="proxy-hint ui-feedback-row" hidden></p>
        ${toggleSwitch({label:'随 Daylight 启动代理',inputAttrs:{id:'auto-start'}})}
        <div id="settings-edit" hidden>
        <label class="proxy-field">本机端口<input id="proxy-port" type="number" min="1024" max="65535" required value="4319"></label>
        </div>
        <p class="proxy-hint">关闭窗口后继续运行，退出 Daylight 时停止。修改端口、运行环境或密钥前，请先在<a class="text-button" href="#proxy">反向代理</a>页停止服务。</p>
        <div class="proxy-node"><span class="proxy-caption">Node 运行环境</span><p id="node-info" class="proxy-hint">正在检测…</p><div id="node-setting" hidden><label class="proxy-field">Node 路径 <input id="node-path" placeholder="留空自动检测，或填写绝对路径" spellcheck="false"></label><button id="save-node" type="button" class="text-button">重新检测 / 应用路径</button></div></div>
        <div id="settings-actions" class="proxy-section-title" hidden><button id="save-settings" class="secondary" type="submit">保存设置</button><button id="rotate-key" class="danger-link" type="button">更换 API Key</button></div><p id="settings-result" class="proxy-hint" role="status"></p>
      </form>`;

export function createServicePanel({store,getExampleModel}){
 const root=document.createElement('div');root.innerHTML=template;
 const element=root.firstElementChild,settingsElement=document.createElement('section');settingsElement.className='settings-panel proxy-global-settings';settingsElement.setAttribute('aria-label','反向代理');settingsElement.innerHTML=settingsTemplate;
 mountDisclosures(element);
 const nodes=new Map([...root.querySelectorAll('[id]'),...settingsElement.querySelectorAll('[id]')].map(n=>[n.id,n]));const $=id=>nodes.get(id);
 $('protocol-control').innerHTML=selectField({id:'protocol',name:'protocol',label:'客户端协议',value:'chat',hideLabel:true,options:[{value:'chat',label:'Chat Completions'},{value:'responses',label:'Responses'},{value:'messages',label:'Anthropic Messages'}]});nodes.set('protocol',$('protocol-control').querySelector('#protocol'));
 let working=false,checking=false,savingSettings=false,savingNode=false,settingsDirty=false,key='',keyLoading,disposed=false;
 const names={stopped:'已停止',starting:'启动中…',running:'运行中',stopping:'停止中…'};
 function error(message=''){for(const id of ['service-error','proxy-settings-error']){$(id).textContent=message;$(id).hidden=!message;}}
 function paint(){
  const status=store.status;$('proxy-settings-loading').hidden=!!status;$('proxy-settings-loading').textContent=store.error?'代理状态读取失败，请点击刷新重试。':'正在读取代理状态…';if(!status){if(store.error)error(store.error);return;}
  const running=status.state==='running',transition=working||['starting','stopping'].includes(status.state),unavailable=!!status.runtimeError,locked=running||transition;
  $('service-state').textContent=working?(running?'停止中…':'启动中…'):unavailable?'运行环境待设置':names[status.state]||'正在准备…';
  $('service-dot').classList.toggle('running',running);$('service-switch').setAttribute('aria-checked',String(running));$('service-switch').setAttribute('aria-label',running?'停止代理':'开启代理');$('service-switch').setAttribute('aria-busy',String(transition));$('service-switch').disabled=transition||unavailable||checking;
  $('service-note').hidden=!unavailable;
  $('service-note').textContent=unavailable?'请在左侧“设置”的“反向代理”中选择 Node 22 或更新版本。':running?`${status.activeRequests} 个请求进行中 · 所有来源共用此开关`:'统一代理 · 至少一个来源可用即可开启';
  $('base-url').value=$('protocol').value==='messages'?status.baseUrl?.replace(/\/v1$/,'')||'':status.baseUrl||'';
  $('copy-url').disabled=!$('base-url').value;$('test-connection').disabled=!running||transition||checking;$('copy-example').disabled=!key||unavailable;
  $('settings-edit').hidden=locked;$('settings-readonly').hidden=!locked;$('settings-readonly').textContent=`本机端口 ${status.port}`;
  $('settings-actions').hidden=locked;$('settings-result').hidden=locked;$('save-settings').disabled=locked||unavailable||savingSettings;
  $('proxy-port').disabled=locked;$('auto-start').disabled=unavailable||savingSettings;$('service-autostart').disabled=unavailable||savingSettings;$('rotate-key').disabled=locked||unavailable;
  if(!settingsDirty){$('proxy-port').value=status.port||4319;$('auto-start').checked=!!status.autoStart;}
  if(!savingSettings)$('service-autostart').checked=!!status.autoStart;
  $('node-info').textContent=status.runtimeError||`${status.node?.version||''} · ${status.node?.path||''}`;$('node-setting').hidden=!status.native||locked;$('save-node').disabled=locked||savingNode;$('node-path').disabled=locked;
  for(const id of ['credential-cleanup','settings-credential-cleanup'])$(id).hidden=!status.credentialCleanupPending;
  error(store.error||status.runtimeError||status.lastError||'');
  if(!key&&!unavailable&&!keyLoading)void loadKey().catch(e=>error(e.message));
 }
 async function loadKey(){
  if(keyLoading)return keyLoading;
  keyLoading=store.api.request('key').then(result=>{if(disposed)return;key=result.apiKey;$('api-key').value=key;$('show-key').disabled=false;$('copy-key').disabled=false;paint();}).finally(()=>{keyLoading=null;});return keyLoading;
 }
 async function copy(button,value){try{await navigator.clipboard.writeText(value);const label=button.textContent;button.textContent='已复制';button.disabled=true;setTimeout(()=>{if(!disposed){button.textContent=label;button.disabled=false;}},1600);}catch{error('复制未完成，请选中输入框内容后手动复制。');}}
 let confirmResolve;
 const confirm=createDialogShell({title:'确认操作',onClose(){confirmResolve?.(false);confirmResolve=null;}});
 function confirmAction(title,message,label){return new Promise(resolve=>{
  if(confirmResolve){resolve(false);return;}
  confirm.element.querySelector('h2').textContent=title;
  const description=document.createElement('p');description.textContent=message;
  const actions=document.createElement('div');actions.className='dialog-footer';actions.innerHTML='<button type="button" class="secondary" data-confirm-cancel>取消</button><button type="button" class="primary" data-confirm-ok></button>';
  actions.querySelector('[data-confirm-ok]').textContent=label;const content=document.createElement('div');content.append(description,actions);confirm.setContent(content);
  const finish=value=>{confirmResolve=null;resolve(value);confirm.close();};actions.querySelector('[data-confirm-cancel]').onclick=()=>finish(false);actions.querySelector('[data-confirm-ok]').onclick=()=>finish(true);
  if(!confirm.open()){resolve(false);return;}confirmResolve=resolve;actions.querySelector('[data-confirm-cancel]').focus();
 });}
 $('refresh-proxy-settings').onclick=async()=>{const button=$('refresh-proxy-settings'),restore=document.activeElement===button;setRefreshState(button,{loading:true});await store.refresh();setRefreshState(button);if(restore&&document.activeElement===document.body)button.focus();};
 $('service-switch').onclick=async()=>{
  if(working||!store.status)return;const button=$('service-switch'),restore=document.activeElement===button,enabled=store.status.state!=='running';let force=false;
  if(!enabled&&store.status.activeRequests){force=await confirmAction('停止代理？',`将中断 ${store.status.activeRequests} 个正在进行的请求。`,'停止代理');if(!force)return;}
  working=true;error();paint();try{await store.api.request('service',{enabled,force});}catch(e){error(e.message);}finally{working=false;await store.refresh();paint();if(restore&&!disposed&&!button.disabled&&document.activeElement===document.body)button.focus({preventScroll:true});}
 };
 $('protocol').onchange=paint;$('copy-url').onclick=()=>copy($('copy-url'),$('base-url').value);$('copy-key').onclick=()=>copy($('copy-key'),key);
 $('show-key').onclick=()=>{const visible=$('api-key').type==='password';$('api-key').type=visible?'text':'password';$('show-key').textContent=visible?'隐藏':'显示';};
 $('copy-example').onclick=()=>{
  const protocol=$('protocol').value,model=getExampleModel()||'替换为模型 ID',body=protocol==='responses'?{model,input:'你好',stream:true}:{model,messages:[{role:'user',content:'你好'}],...(protocol==='messages'?{max_tokens:1024}:{}),stream:true};
  const route={chat:'/chat/completions',responses:'/responses',messages:'/messages'}[protocol],quote=value=>`'${value.replaceAll("'","'\\''")}'`;
  void copy($('copy-example'),`curl -N ${quote(store.status.baseUrl+route)} \\\n  -H ${quote(`Authorization: Bearer ${key}`)} \\\n  -H 'Content-Type: application/json' \\\n  -d ${quote(JSON.stringify(body))}`);
 };
 $('test-connection').onclick=async()=>{$('connection-result').hidden=false;checking=true;paint();$('test-connection').textContent='测试中…';$('connection-result').textContent='正在验证本机接口、鉴权与模型目录…';try{$('connection-result').textContent=(await store.api.request('check',{})).message;}catch(e){$('connection-result').textContent=e.message;}finally{checking=false;$('test-connection').textContent='测试连接';paint();}};
 async function saveAutoStart(enabled){
  if(!store.status||savingSettings)return;
  savingSettings=true;paint();
  try{await store.api.request('settings',{port:store.status.port,autoStart:enabled});$('auto-start').checked=enabled;$('settings-result').textContent=enabled?'已设为随 Daylight 启动':'已改为手动启动';error();await store.refresh();}
  catch(e){$('settings-result').textContent=e.message;error(e.message);}
  finally{savingSettings=false;paint();}
 }
 $('service-autostart').onchange=()=>void saveAutoStart($('service-autostart').checked);
 $('auto-start').onchange=()=>{
  if(settingsDirty&&!$('proxy-port').disabled)return;
  void saveAutoStart($('auto-start').checked);
 };
 $('settings-form').oninput=event=>{if(event.target.id==='proxy-port')settingsDirty=true;};
 $('settings-form').onsubmit=async e=>{e.preventDefault();if(savingSettings)return;savingSettings=true;$('save-settings').textContent='保存中…';paint();try{await store.api.request('settings',{port:Number($('proxy-port').value),autoStart:$('auto-start').checked});settingsDirty=false;$('settings-result').textContent='设置已保存';error();await store.refresh();}catch(e){$('settings-result').textContent=e.message;}finally{savingSettings=false;$('save-settings').textContent='保存设置';paint();}};
 $('save-node').onclick=async()=>{if(savingNode)return;savingNode=true;paint();try{await store.api.request('runtime',{nodePath:$('node-path').value.trim()});await store.refresh();error();}catch(e){error(e.message);}finally{savingNode=false;paint();}};
 $('rotate-key').onclick=async()=>{if(!await confirmAction('更换 API Key？','现有客户端中的旧密钥将立即失效，需要重新复制配置。','更换密钥'))return;try{await store.api.request('key/rotate',{});await loadKey();$('settings-result').textContent='密钥已更换，请更新客户端配置';}catch(e){error(e.message);}};
 function hideKey(){$('api-key').type='password';$('show-key').textContent='显示';}
 $('proxy-connect-details').addEventListener('toggle',()=>{if(!$('proxy-connect-details').open){hideKey();$('protocol-control').querySelector('workbench-select')?.setOpen(false);}});
 const unsubscribe=store.subscribe(paint);
 return{element,settingsElement,hideKey,confirmAction,dispose(){disposed=true;unsubscribe();hideKey();confirm.dispose();}};
}
