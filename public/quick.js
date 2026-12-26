import { resolveQuickInput } from './quick-search.js';
import { segmentedControl, mountSegmentedControl } from './components/segmented-control.js';
import { selectField, updateSelectField } from './components/select.js';
import { actionButton } from './components/button.js';
import { markdown } from './components/markdown.js';
import { icon } from './components/icons.js';
import { piBackend } from '../core/ai-backends.js';
import { mountImageInput } from './components/image-input.js';
import { applyTheme, watchTheme } from './theme/theme.js';

const $ = selector => document.querySelector(selector);
const form = $('#quick-form'), input = $('#quick-input'), action = $('#quick-action');
const result = $('#quick-result'), answer = $('#quick-answer'), status = $('#quick-status');
const modelHost = $('#quick-model'), modelHint = $('#quick-model-hint');
const bridge = globalThis.webkit?.messageHandlers?.quick;
document.documentElement.classList.toggle('embedded', Boolean(bridge) || new URLSearchParams(location.search).has('embed'));

applyTheme();
watchTheme();

let mode = 'ai', phase = 'idle', generation = 0, jobId = null, startingJob = null, cancelPending = Promise.resolve(), timer, text = '', tokenPromise;
let previewOpen = false, models = [], defaultModel = '', overrideModel = '', loadingModels = false;
const activeModel = () => overrideModel || defaultModel;
const imageInput = mountImageInput($('#quick-images'), {
  onChange: () => resize(),
  onPreviewChange(open) { previewOpen = open; resize(); if (!open) input.focus(); },
  onError(error) { result.hidden = false; status.textContent = error.message; status.classList.add('is-error'); resize(); },
});
document.addEventListener('paste', event => { if (mode === 'ai' && phase === 'idle' && !previewOpen) void imageInput.paste(event); });
$('#quick-images').addEventListener('image-removed', () => input.focus());

$('#quick-mode').innerHTML = segmentedControl({ id: 'quick-mode-control', label: '快捷面板模式', value: mode, options: [{ value: 'ai', label: 'AI 问答' }, { value: 'search', label: 'Google' }] });
$('#quick-buttons').innerHTML =
  actionButton({ label: '停止', attrs: { id: 'quick-stop', hidden: true }, variant: 'text' }) +
  actionButton({ label: '重试', attrs: { id: 'quick-retry', hidden: true }, variant: 'text' }) +
  actionButton({ label: '重新编辑', attrs: { id: 'quick-edit', hidden: true }, variant: 'text' }) +
  actionButton({ label: '新问题', attrs: { id: 'quick-new', hidden: true }, variant: 'text' }) +
  actionButton({ label: '复制回答', attrs: { id: 'quick-copy', disabled: true, hidden: true }, variant: 'text' });
mountSegmentedControl($('#quick-mode-control'), { onChange(value) { clear(); mode = value; update(); input.focus(); } });

function shortModelName(id) {
  const value = String(id || '');
  const slash = value.indexOf('/');
  return slash > 0 && slash < value.length - 1 ? value.slice(slash + 1) : value;
}

function modelLabel(item) {
  if (!item) return shortModelName(activeModel()) || piBackend.name;
  return item.name && item.name !== item.id ? item.name : shortModelName(item.id);
}

function syncModelControl() {
  const currentId = activeModel();
  const list = models.length ? models : (currentId ? [{ id: currentId, name: shortModelName(currentId) }] : []);
  const options = list.length
    ? list.map(item => ({ value: item.id, label: modelLabel(item) }))
    : [{ value: '', label: piBackend.name }];
  if (currentId && !options.some(option => option.value === currentId)) {
    options.unshift({ value: currentId, label: shortModelName(currentId) });
  }
  const value = currentId || options[0]?.value || '';
  const config = {
    id: 'quick-model-select',
    name: 'quick-model',
    label: '切换模型',
    hideLabel: true,
    compact: true,
    value,
    disabled: phase === 'running' || options.length <= 1,
    options,
  };
  if (modelHost.querySelector('#quick-model-select')) updateSelectField(modelHost, config);
  else modelHost.innerHTML = selectField(config);
  const current = list.find(item => item.id === value);
  const hintLabel = current ? modelLabel(current) : shortModelName(value);
  modelHint.textContent = hintLabel;
  modelHint.title = value ? `当前模型：${value}（点击切换）` : '切换模型';
  modelHint.hidden = mode !== 'ai' || !result.hidden || options.length <= 1 || !hintLabel;
}

async function service(route, data) {
  tokenPromise ||= fetch('/api/state', { cache: 'no-store' }).then(async response => {
    if (!response.ok) throw new Error('无法连接工作台，请重新打开面板');
    return (await response.json()).token;
  }).catch(error => { tokenPromise = null; throw error; });
  const token = await tokenPromise;
  const response = await fetch('/api/ai' + route, { method: data ? 'POST' : 'GET', cache: 'no-store', headers: { 'X-Workbench-Token': token, 'Content-Type': 'application/json' }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || '临时问答失败，请重试');
  return value;
}
const api = (route, data) => service('/quick' + route, data);

async function loadModels() {
  if (loadingModels) return;
  loadingModels = true;
  try {
    const { settings } = await service('/settings');
    defaultModel = settings?.pi?.model || '';
    if (overrideModel && overrideModel === defaultModel) overrideModel = '';
    syncModelControl();
    const catalog = await service('/discover', { backend: piBackend.id, path: settings?.pi?.path || '', force: false });
    if (Array.isArray(catalog?.models)) {
      models = catalog.models;
      if (overrideModel && !models.some(item => item.id === overrideModel)) overrideModel = '';
      if (!defaultModel && models[0]?.id) defaultModel = models[0].id;
      syncModelControl();
    }
  } catch {}
  finally { loadingModels = false; }
}

function syncInputHeight() {
  input.style.height = 'auto';
  const next = Math.min(132, Math.max(26, input.scrollHeight));
  input.style.height = `${next}px`;
}

function resize() {
  syncInputHeight();
  const formHeight = Math.max(64, Math.ceil(form.getBoundingClientRect().height));
  const first = answer.firstElementChild, last = answer.lastElementChild;
  const contentHeight = first ? Math.max(0, last.getBoundingClientRect().bottom - first.getBoundingClientRect().top) : 0;
  const extra = $('#quick-images').hidden ? 0 : 80;
  const baseHeight = formHeight + 46 + extra;
  const height = previewOpen
    ? Math.min(720, screen.availHeight * .7)
    : result.hidden
      ? baseHeight
      : Math.min(520, Math.max(260, Math.ceil(baseHeight + 84 + contentHeight)));
  $('#quick').style.setProperty('--quick-height', `${height}px`);
  bridge?.postMessage({ type: 'resize', height, width: previewOpen ? 1000 : 600 });
}

function update() {
  const ai = mode === 'ai';
  const running = phase === 'running';
  const locked = ai && phase !== 'idle';
  $('.quick-glyph').innerHTML = icon(ai ? 'chat' : 'search');
  input.readOnly = locked;
  imageInput.disabled = locked;
  input.placeholder = ai ? '问一个问题，⌘V 粘贴图片' : '搜索 Google，或输入网址';
  input.setAttribute('aria-label', ai ? '临时问答' : '快速搜索');
  $('#quick-stop').hidden = !running;
  $('#quick-retry').hidden = !(phase === 'stopped' || phase === 'error');
  $('#quick-edit').hidden = !(phase === 'stopped' || phase === 'error' || phase === 'done');
  $('#quick-new').hidden = phase === 'idle';
  $('#quick-copy').hidden = phase === 'idle';
  $('#quick-copy').disabled = !text;
  status.classList.toggle('is-error', phase === 'error');
  action.textContent = ai
    ? running ? '正在生成'
      : phase === 'stopped' || phase === 'error' ? '可重试或重新编辑'
      : phase === 'done' ? '单轮问答'
      : '提问 · ⇧↵ 换行'
    : resolveQuickInput(input.value).kind === 'url' ? '打开网址' : '用 Google 搜索';
  syncModelControl();
  resize();
}

function cancelActive() {
  generation++; clearTimeout(timer);
  const id = jobId; jobId = null;
  const pendingStart = startingJob; startingJob = null;
  const tasks = [];
  if (id) tasks.push(api(`/${id}/cancel`, {}).catch(() => {}));
  if (pendingStart) {
    tasks.push(pendingStart.then(started => started?.id ? api(`/${started.id}/cancel`, {}).catch(() => {}) : null, () => {}));
  }
  if (tasks.length) {
    const previous = cancelPending;
    cancelPending = previous.then(() => Promise.all(tasks)).catch(() => {});
  }
}

function stop() {
  if (phase !== 'running') return;
  cancelActive();
  phase = 'stopped';
  status.textContent = '已停止';
  update();
}

function editQuestion() {
  cancelActive();
  phase = 'idle'; text = '';
  result.hidden = true; answer.replaceChildren(); status.textContent = '';
  $('#quick-copy').disabled = true; $('#quick-copy').textContent = '复制回答';
  update();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function clear() {
  cancelActive();
  phase = 'idle'; text = ''; input.value = ''; input.readOnly = false;
  imageInput.clear();
  result.hidden = true; answer.replaceChildren(); status.textContent = '';
  $('#quick-copy').disabled = true; $('#quick-copy').textContent = '复制回答';
}

function close() {
  bridge?.postMessage({ type: 'close' });
}

async function poll(id, current) {
  try {
    const value = await api('/' + id);
    if (current !== generation) return;
    if (text !== value.text) { text = value.text; answer.innerHTML = markdown(text); }
    if (value.status === 'running') {
      status.textContent = value.activity || (text ? '正在回答…' : '正在等待 Pi 响应…');
      $('#quick-copy').disabled = !text;
      resize();
      timer = setTimeout(() => poll(id, current), 300);
    } else {
      jobId = null;
      phase = value.error ? 'error' : 'done';
      status.textContent = value.error || '回答完成';
      update();
    }
  } catch (error) {
    if (current !== generation) return;
    const idToCancel = jobId; jobId = null;
    if (idToCancel) void api(`/${idToCancel}/cancel`, {}).catch(() => {});
    phase = 'error';
    status.textContent = error.message;
    update();
  }
}

async function submit() {
  if (mode === 'search') {
    const { url } = resolveQuickInput(input.value);
    if (!url) return;
    if (bridge) { clear(); bridge.postMessage({ type: 'open', url }); }
    else window.open(url, '_blank', 'noopener');
    return;
  }
  if (phase === 'running' || imageInput.pending || (!input.value.trim() && !imageInput.images.length)) return;
  cancelActive();
  phase = 'running'; text = ''; answer.replaceChildren(); result.hidden = false;
  $('#quick-copy').textContent = '复制回答';
  status.textContent = '正在连接 AI…';
  update();
  const current = generation;
  try {
    await cancelPending;
    if (current !== generation) return;
    const payload = { text: input.value, images: imageInput.images, ...(overrideModel ? { model: overrideModel } : {}) };
    const startTask = api('', payload);
    startingJob = startTask;
    let started;
    try { started = await startTask; }
    finally { if (startingJob === startTask) startingJob = null; }
    if (current !== generation) return;
    jobId = started.id;
    if (started.model && !overrideModel) defaultModel = started.model;
    syncModelControl();
    void poll(jobId, current);
  } catch (error) {
    if (current === generation) {
      phase = 'error';
      status.textContent = error.message;
      update();
    }
  }
}

form.addEventListener('submit', event => { event.preventDefault(); void submit(); });
input.addEventListener('input', update);
input.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    if (mode === 'search' || phase === 'idle') void submit();
    return;
  }
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || input.value || input.readOnly || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  const buttons = [...$('#quick-mode-control').querySelectorAll('[data-segment-value]:not(:disabled)')];
  const index = buttons.findIndex(button => button.getAttribute('aria-checked') === 'true');
  buttons[(index + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length]?.click();
});
modelHost.addEventListener('change', event => {
  const select = event.target.closest('workbench-select');
  if (!select) return;
  overrideModel = select.value === defaultModel ? '' : select.value;
  if (phase === 'idle' && !status.textContent) {
    result.hidden = true;
    update();
    input.focus();
  } else {
    syncModelControl();
  }
});
modelHint.addEventListener('click', () => {
  if (mode !== 'ai') return;
  result.hidden = false;
  syncModelControl();
  resize();
  modelHost.querySelector('.select-trigger')?.focus({ preventScroll: true });
});
$('#quick-stop').addEventListener('click', stop);
$('#quick-retry').addEventListener('click', () => void submit());
$('#quick-edit').addEventListener('click', editQuestion);
$('#quick-new').addEventListener('click', () => { clear(); update(); input.focus(); });
$('#quick-close').addEventListener('click', close);
$('#quick-copy').addEventListener('click', async () => {
  const current = generation;
  try { await navigator.clipboard.writeText(text); if (current === generation) $('#quick-copy').textContent = '已复制'; }
  catch { if (current === generation) status.textContent = '请选中回答后按 ⌘C 复制'; }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.isComposing && !document.querySelector('dialog[open]') && !document.querySelector('workbench-select [role="listbox"]:not([hidden])')) {
    event.preventDefault();
    close();
  }
});
window.addEventListener('pagehide', clear);
window.quickDismiss = () => {};
window.quickReset = () => {
  applyTheme();
  void loadModels();
  update();
  input.focus();
};

syncModelControl();
update();
input.focus();
void loadModels();
