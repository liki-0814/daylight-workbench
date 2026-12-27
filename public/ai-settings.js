import { selectField, updateSelectField } from './components/select.js';
import { actionButton } from './components/button.js';
import { sectionHeading, refreshButton, setRefreshState } from './components/section.js';
import { piBackend } from '../core/ai-backends.js';

export function mountAISettings(root, getToken) {
  const section = document.createElement('section');
  section.id = 'settings-section-ai';
  section.className = 'settings-panel ai-settings';
  section.setAttribute('aria-label', 'Pi 快捷问答');
  root.querySelector('.settings-grid').prepend(section);
  section.innerHTML = `${sectionHeading({ title: 'Pi 快捷问答', className: 'settings-heading' })}
    <p class="ui-feedback" role="status">正在读取 Pi 设置…</p>
    ${actionButton({ label: '重新读取', attrs: { hidden: true, 'data-retry': true } })}`;

  async function api(route, data, signal) {
    const response = await fetch('/api/ai/' + route, {
      method: data ? 'POST' : 'GET', signal,
      headers: { 'X-Workbench-Token': getToken(), 'Content-Type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '请稍后重试');
    return result;
  }

  const feedback = section.querySelector('.ui-feedback'), retry = section.querySelector('[data-retry]');
  retry.addEventListener('click', load);
  async function load() {
    retry.disabled = true;
    try {
      const { settings } = await api('settings');
      if (settings?.backend !== piBackend.id || !settings.pi) throw new Error('请刷新后重试');
      const refocus = !retry.hidden;
      feedback.remove();
      retry.remove();
      mountForm(settings.pi);
      if (refocus && !root.hidden) section.querySelector('[name=path]').focus({ preventScroll: true });
    } catch (error) {
      feedback.textContent = '读取 Pi 设置失败，' + error.message;
      retry.hidden = false;
      retry.disabled = false;
    }
  }

  function formatModelRef(id) {
    const text = String(id || '');
    const slash = text.indexOf('/');
    return slash > 0 && slash < text.length - 1 ? `${text.slice(slash + 1)} · ${text.slice(0, slash)}` : text;
  }

  function mountForm(saved) {
    const form = document.createElement('form');
    let models = [], detection, saving = false, revision = 0, catalogState = 'loading', savedTimer;
    const clearSaved = () => { clearTimeout(savedTimer); savedTimer = undefined; };
    let selectedModel = saved.model || '', selectedEffort = saved.effort || '';
    const hasValidModel = () => catalogState === 'ready' && Boolean(selectedModel) && models.some(m => m.id === selectedModel);
    const hasInvalidModel = () => models.length > 0 && Boolean(selectedModel) && !hasValidModel();
    const currentEfforts = () => models.find(m => m.id === selectedModel)?.efforts || [];
    function modelField() {
      const placeholder = catalogState === 'loading' ? '正在检测模型…'
        : catalogState === 'stale-path' ? '请先刷新模型'
        : catalogState === 'failed' ? '暂时无法获取模型'
        : models.length ? '请选择模型' : '暂无可选模型';
      const available = catalogState === 'ready' && models.length > 0;
      const value = hasValidModel() ? selectedModel : '';
      return { name: 'model', label: '默认模型', hideLabel: true, value, disabled: !available, options: [
        { value: '', label: placeholder },
        ...(available ? models.map(m => ({ value: m.id, label: m.name && m.name !== m.id ? m.name : formatModelRef(m.id) })) : []),
      ] };
    }
    function effortField() {
      const efforts = currentEfforts();
      const value = hasValidModel() && efforts.includes(selectedEffort) ? selectedEffort : '';
      return { name: 'effort', label: '思考强度', hideLabel: true, value, disabled: !hasValidModel(), options: [
        { value: '', label: '使用 Pi 默认值' },
        ...efforts.map(level => ({ value: level, label: level })),
      ] };
    }

    form.innerHTML = `<div class="setting-row">
        <div class="setting-row-copy"><label class="setting-row-label" for="ai-pi-path">Pi 路径</label></div>
        <div class="setting-row-control setting-inline-control"><input id="ai-pi-path" name="path" placeholder="自动检测本机 Pi" spellcheck="false">${refreshButton({ label: '刷新模型', attrs: { 'data-detect': true } })}</div>
      </div>
      <div class="setting-row">
        <div class="setting-row-copy"><span class="setting-row-label">默认模型</span></div>
        <div class="setting-row-control ai-model-group">
          ${selectField(modelField())}
          <p class="ai-model-warning" data-model-warning role="alert" hidden></p>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-row-copy"><span class="setting-row-label">思考强度</span></div>
        <div class="setting-row-control">${selectField(effortField())}</div>
      </div>
      <div class="setting-footer ai-card-actions"><span class="ai-settings-status" role="status"></span>
        ${actionButton({ label: '保存设置', variant: 'primary', attrs: { type: 'submit' } })}
      </div>`;
    section.append(form);
    const path = form.elements.path, status = form.querySelector('.ai-settings-status');
    const warning = form.querySelector('[data-model-warning]');
    const refresh = form.querySelector('[data-detect]'), save = form.querySelector('[type=submit]');
    path.value = saved.path || '';

    function syncFields() {
      updateSelectField(form, modelField());
      updateSelectField(form, effortField());
      save.disabled = saving || !hasValidModel();
      const invalid = hasInvalidModel();
      warning.hidden = !invalid;
      warning.textContent = invalid ? `原模型 ${formatModelRef(selectedModel)} 已失效，请重新选择` : '';
    }

    function cancelDetection() {
      detection?.abort();
      detection = null;
      setRefreshState(refresh, { disabled: saving });
    }

    async function discover(force) {
      cancelDetection();
      clearSaved();
      const controller = new AbortController();
      detection = controller;
      catalogState = 'loading';
      models = [];
      syncFields();
      setRefreshState(refresh, { loading: true });
      status.textContent = '正在检测 Pi 模型…';
      try {
        const catalog = await api('discover', { backend: piBackend.id, path: path.value, force }, controller.signal);
        if (controller.signal.aborted) return;
        models = Array.isArray(catalog.models) ? catalog.models : [];
        catalogState = 'ready';
        path.placeholder = catalog.path || '自动检测本机 Pi';
        if (hasValidModel() && selectedEffort && !currentEfforts().includes(selectedEffort)) selectedEffort = '';
        syncFields();
        status.textContent = !models.length ? 'Pi 暂无可用模型，请检查登录和配置'
          : hasInvalidModel() ? ''
          : !selectedModel ? '请选择默认模型后保存'
          : revision ? '有未保存的修改' : '';
      } catch (error) {
        if (controller.signal.aborted) return;
        catalogState = 'failed';
        models = [];
        syncFields();
        status.textContent = error.message;
      } finally {
        if (detection === controller) {
          detection = null;
          setRefreshState(refresh);
        }
      }
    }
    refresh.addEventListener('click', () => void discover(true));
    path.addEventListener('input', () => {
      cancelDetection();
      clearSaved();
      models = [];
      catalogState = 'stale-path';
      path.placeholder = '自动检测本机 Pi';
      syncFields();
      revision++;
      status.textContent = '路径已修改，请刷新模型';
    });
    form.addEventListener('change', event => {
      if (!event.target.matches('workbench-select')) return;
      const input = event.target.querySelector('input');
      if (input.name === 'model') {
        selectedModel = input.value;
        const efforts = currentEfforts();
        if (!efforts.includes(selectedEffort)) selectedEffort = '';
        syncFields();
      } else if (input.name === 'effort') {
        selectedEffort = input.value;
      }
      clearSaved();
      revision++;
      status.textContent = hasInvalidModel() ? '' : '有未保存的修改';
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (saving || !hasValidModel()) return;
      const effort = currentEfforts().includes(selectedEffort) ? selectedEffort : '';
      const pi = { path: path.value, model: selectedModel, effort };
      const submitted = revision;
      clearSaved();
      saving = save.disabled = refresh.disabled = true;
      try {
        await api('settings', { backend: piBackend.id, pi });
        if (revision === submitted) {
          revision = 0;
          selectedEffort = effort;
          status.textContent = '已保存';
          savedTimer = setTimeout(() => { if (revision === 0 && !saving && status.textContent === '已保存') status.textContent = ''; }, 2500);
        }
      } catch (error) {
        if (revision === submitted) status.textContent = error.message;
      } finally {
        saving = refresh.disabled = false;
        save.disabled = !hasValidModel();
      }
    });
    void discover(false);
  }
  void load();
}
