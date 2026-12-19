import { esc } from './html.js';
import { toggleSwitch } from './switch.js';

export function modelGroups(models,row,{open=false,selected=m=>m.enabled!==false,pins,key=m=>m.id}={}) {
  const placed=m=>pins?.has(key(m))?pins.get(key(m)):selected(m);
  const all=models.map((m,i)=>({m,i,pending:!!pins?.has(key(m))}));
  const enabled=all.filter(({m})=>placed(m)),disabled=all.filter(({m})=>!placed(m));
  const html=({m,i,pending})=>row(m,i,{pending,selected:selected(m)});
  return enabled.map(html).join('')+(disabled.length?`<details class="proxy-disabled-models" ${open?'open':''}><summary>未启用模型 <span>${disabled.length}</span></summary>${disabled.map(html).join('')}</details>`:'');
}

export function pinToggle(pins,k,wasSelected){if(pins.has(k))pins.delete(k);else pins.set(k,wasSelected);}

export function regroupPins(pins,paint){if(!pins.size)return false;pins.clear();paint();return true;}

export function onTabReturn(handler,doc=globalThis.document){
  if(!doc?.addEventListener)return()=>{};
  const listener=()=>{if(!doc.hidden)handler();};
  doc.addEventListener('visibilitychange',listener);
  return()=>doc.removeEventListener('visibilitychange',listener);
}

function pendingNote(m,{pending=false,selected=m.enabled!==false}={}){
  if(!pending)return '';
  const state=selected?'启用':'停用';
  return `已${state}<button type="button" class="proxy-undo" aria-label="撤销${state} ${esc(m.id)}">撤销</button>`;
}

export function modelHeading(m,inputAttrs,{pending=false,selected=m.enabled!==false,rowKey}={}){
  const key=rowKey??m.id, label=`启用 ${m.id}`;
  return `<div class="proxy-model-heading${pending?' is-pending':''}" data-model-key="${esc(key)}">
    <div>${esc(m.displayName||m.upstreamId||m.id)}<small>${esc(m.id)}</small></div>
    <div class="proxy-model-actions ui-first-line-slot">
      <span class="proxy-pending" role="status">${pendingNote(m,{pending,selected})}</span>
      ${toggleSwitch({className:'proxy-model-toggle',title:label,ariaLabel:label,checked:selected,inputAttrs})}
    </div>
  </div>`;
}

export function updateModelHeading(heading,m,{pending=false,selected=m.enabled!==false}={}){
  if(!heading)return;
  heading.classList.toggle('is-pending',pending);
  const note=heading.querySelector('.proxy-pending');
  if(note)note.innerHTML=pendingNote(m,{pending,selected});
}

if(typeof document!=='undefined'&&!globalThis.__modelUndoBound){
  globalThis.__modelUndoBound=true;
  document.addEventListener('click',event=>{
    const button=event.target.closest?.('.proxy-undo');if(!button)return;
    const box=button.closest('.proxy-model-heading')?.querySelector('input[type=checkbox]');
    if(box&&!box.disabled){box.click();box.focus({preventScroll:true});}
  });
}

function scrollParent(element){
  for(let node=element.parentElement;node;node=node.parentElement){
    const{overflowY}=getComputedStyle(node);
    if(/(auto|scroll)/.test(overflowY)&&node.scrollHeight>node.clientHeight)return node;
  }
  return document.scrollingElement||document.documentElement;
}

const allowsMotion=()=>typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: no-preference)').matches;

function headingFrame(heading){
  if(!heading||!allowsMotion())return [];
  return [['.ui-switch-thumb','transform'],['.ui-switch-fill','opacity'],['.proxy-pending','opacity']]
    .map(([selector,property])=>{
      const node=heading.querySelector(selector);
      return node?[selector,property,getComputedStyle(node)[property]]:null;
    }).filter(Boolean);
}

function toggleFrame(control){
  return headingFrame(control?.closest?.('.proxy-model-toggle')?.closest('.proxy-model-heading'));
}

function applyHeadingFrame(heading,frame){
  return frame.map(([selector,property,value])=>{
    const node=heading?.querySelector(selector);
    if(!node)return null;
    const {style}=node;
    style.transition='none';
    style[property]=value;
    return {node,style,property};
  }).filter(Boolean);
}

export function repaintKeepingControl(list,selector,paint,{focus=false}={}){
  const before=selector?list.querySelector(selector):null;
  const keyFrames=new Map();
  if(allowsMotion()){
    for(const heading of list.querySelectorAll?.('.proxy-model-heading[data-model-key]')||[]){
      const key=heading.dataset?.modelKey;
      if(key)keyFrames.set(key,headingFrame(heading));
    }
  }
  const top=before?.getBoundingClientRect().top,hadFocus=focus||before&&before===document.activeElement;
  const beforeHeading=before?.closest?.('.proxy-model-toggle')?.closest('.proxy-model-heading');
  const beforeKey=beforeHeading?.dataset?.modelKey;
  const anchorFrame=beforeKey&&keyFrames.has(beforeKey)?keyFrames.get(beforeKey):toggleFrame(before);
  paint();
  const after=before&&list.querySelector(selector);
  const parts=[];
  if(keyFrames.size){
    for(const heading of list.querySelectorAll?.('.proxy-model-heading[data-model-key]')||[]){
      const frame=keyFrames.get(heading.dataset?.modelKey);
      if(frame?.length)parts.push(...applyHeadingFrame(heading,frame));
    }
  }
  if(after){
    const afterHeading=after.closest?.('.proxy-model-toggle')?.closest('.proxy-model-heading');
    const afterKey=afterHeading?.dataset?.modelKey;
    if(!afterKey||!keyFrames.has(afterKey))parts.push(...applyHeadingFrame(afterHeading,anchorFrame));
    const delta=after.getBoundingClientRect().top-top;
    for(const {style,property} of parts){style.transition='';style[property]='';}
    if(delta){const scroller=scrollParent(after);scroller.scrollTop+=delta;}
    if(hadFocus)after.focus({preventScroll:true});
    return;
  }
  if(parts.length){
    parts[0].node.getBoundingClientRect?.();
    for(const {style,property} of parts){style.transition='';style[property]='';}
  }
}
