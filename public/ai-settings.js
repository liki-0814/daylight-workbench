import { selectField, updateSelectField } from './components/select.js';
import { actionButton } from './components/button.js';
import { sectionHeading, refreshButton, setRefreshState } from './components/section.js';
import { piBackend } from '../core/ai-backends.js';

export function mountAISettings(root, getToken) {
  const section = document.createElement('section');
  section.className = 'settings-panel ai-settings';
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

  function mountForm(saved) {
    const form = document.createElement('form');
    let models = [], detection, revision = 0;
    function modelField(value) {
      return { name: 'model', label: '默认模型', value, options: [
        { value: '', label: models.length ? '请选择模型' : '请先检测并选择模型' },
        ...(value && !models.some(m => m.id === value) ? [{ value, label: value }] : []),
        ...models.map(m => ({ value: m.id, label: m.name || m.id })),
      ] };
    }
    function effortField(model, value) {
      const efforts = models.find(m => m.id === model)?.efforts || [];
      return { name: 'effort', label: '思考强度', value, options: [
        { value: '', label: '使用 Pi 默认值' },
        ...(value && !efforts.includes(value) ? [{ value, label: value }] : []),
        ...efforts.map(level => ({ value: level, label: level })),
      ] };
    }

    form.innerHTML = `<label>Pi 路径<input name="path" placeholder="自动检测本机 Pi" spellcheck="false"></label>
      ${refreshButton({ label: '刷新模型', attrs: { 'data-detect': true } })}
      ${selectField(modelField(saved.model))}
      ${selectField(effortField(saved.model, saved.effort))}
      <p class="ai-setting-hint">⌥Space 打开快捷问答，使用本机 Pi 登录和所选模型。</p>
      <div class="ai-card-actions"><span class="ai-settings-status" role="status"></span>
        ${actionButton({ label: '保存设置', variant: 'primary', attrs: { type: 'submit' } })}
      </div>`;
    section.append(form);
    const path = form.elements.path, status = form.querySelector('.ai-settings-status');
    const refresh = form.querySelector('[data-detect]'), save = form.querySelector('[type=submit]');
    path.value = saved.path;

    async function discover(force) {
      const controller = new AbortController();
      detection = controller;
      setRefreshState(refresh, { loading: true });
      status.textContent = '正在检测 Pi 模型…';
      try {
        const catalog = await api('discover', { backend: piBackend.id, path: path.value, force }, controller.signal);
        if (controller.signal.aborted) return;
        models = catalog.models;
        path.placeholder = catalog.path;
        const { model, effort } = form.elements;
        updateSelectField(form, modelField(model.value));
        updateSelectField(form, effortField(model.value, effort.value));
        status.textContent = !models.length ? 'Pi 暂无可用模型，请检查登录和配置'
          : !model.value ? '请选择默认模型后保存'
          : !models.some(m => m.id === model.value) ? '当前模型不在 Pi 目录中，请重新选择'
          : revision ? '有未保存的修改' : '';
      } catch (error) {
        if (!controller.signal.aborted) status.textContent = error.message;
      } finally {
        if (detection === controller) {
          detection = null;
          setRefreshState(refresh);
        }
      }
    }
    refresh.addEventListener('click', () => void discover(true));
    path.addEventListener('input', () => {
      detection?.abort();
      models = [];
      path.placeholder = '自动检测本机 Pi';
      updateSelectField(form, modelField(form.elements.model.value));
      updateSelectField(form, effortField(form.elements.model.value, form.elements.effort.value));
      revision++;
      status.textContent = '路径已修改，请刷新模型';
    });
    form.addEventListener('change', event => {
      if (!event.target.matches('workbench-select')) return;
      if (event.target.querySelector('input').name === 'model') updateSelectField(form, effortField(event.target.value, ''));
      revision++;
      status.textContent = '有未保存的修改';
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      const pi = Object.fromEntries(new FormData(form));
      if (!pi.model) {
        status.textContent = '请选择 Pi 默认模型后保存';
        form.elements.model.closest('workbench-select').querySelector('button').focus();
        return;
      }
      detection?.abort();
      const submitted = revision;
      save.disabled = refresh.disabled = true;
      try {
        await api('settings', { backend: piBackend.id, pi });
        if (revision === submitted) {
          revision = 0;
          status.textContent = '已保存，下次快捷问答生效';
        }
      } catch (error) {
        status.textContent = error.message;
      } finally {
        save.disabled = refresh.disabled = false;
      }
    });
    void discover(false);
  }
  void load();
}
