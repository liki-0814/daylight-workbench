import { selectTasks } from './task-view.js';
import { parseRoute, taskRoute, viewProjectId } from './routes.js';
import { change, localDate } from './model.js';
import { selectField } from './components/select.js';
import { icon } from './components/icons.js';
import { actionButton } from './components/button.js';
import { sidebarContent, revealNavigationItem } from './components/sidebar.js';
import { settingsPage, mountSettingsNavigation } from './components/settings-page.js';
import { mountAISettings } from './ai-settings.js';
import { notesField, mountNotes } from './components/task-notes.js';
import { createTaskClient } from './task-client.js';
import { taskRow as renderTaskRow } from './components/task-row.js';
import { esc } from './components/html.js';
import { pageViews, isPage, sectionFor, empty } from './app-helpers.js';
import { createProxyDrawer } from './components/proxy-drawer.js';
import { applyTheme, watchTheme } from './theme/theme.js';

applyTheme();
watchTheme();

const app = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
let heldTaskFocus = null;
let state, version, token, busy = false;
let view = 'all', query = '', searchComposing = false, quickDraft = '', doneExpanded = false, doneDrawer = null, doneDrawerQuery = '', doneDrawerComposing = false, doneDrawerNotice = null, doneDrawerSource = null, modal = null, toastTimer;
let refreshing = false, taskReturn = null;
const hasBlockingDialog = () => [...document.querySelectorAll('dialog[open]')].some(element => element !== doneDrawer?.element);
const formDrafts = new Map();
const taskClient = createTaskClient({ getSnapshot: () => ({state, version}), getToken: () => token, onBusy(value) { if (value) heldTaskFocus = taskFocusTarget(); busy = value; doneDrawer?.setBusy(value); render(); if (!value) heldTaskFocus = null; dialog.querySelectorAll('button[type=submit]').forEach(button => button.disabled = value || Boolean(modal?.needsRefresh)); }, onCommitted(result) { state = result.state; version = result.version; if (result.token) token = result.token; if (doneDrawerNotice?.undoRef && doneDrawerNotice.undoRef !== taskClient.getUndo()) doneDrawerNotice = null; render(); if (!taskClient.getUndo()) toast.querySelector('[data-action=undo]')?.remove(); }, onConflict() { if (modal && modal.type !== 'choose') modal.needsRefresh = true; } });
let cliPage, extensionsPage;
let sidebarCollapsed = true;
try { sidebarCollapsed = localStorage.getItem('daylight-sidebar-expanded') !== 'true'; } catch {}
let sidebarRoot, taskRoot, proxyPage, settingsRoot, updatePage, updaterReady = false, appRelease, releaseCheck, lastTaskView = 'all', sidebarMarkup = '';
const scrollPositions = { task: 0, proxy: 0, settings: 0, update: 0, cli: 0, extensions: 0 };
const pageLoads = new Map();
function ensurePage(key, load) {
  if (!pageLoads.has(key)) pageLoads.set(key, load().catch(error => { pageLoads.delete(key); throw error; }));
  return pageLoads.get(key);
}
function ensureProxy() {
  return ensurePage('proxy', async () => {
    const { createProxyPage } = await import('./proxy.js');
    proxyPage = createProxyPage({ getToken: () => token });
    app.append(proxyPage.element);
  });
}
function ensureUpdate() {
  return ensurePage('update', async () => {
    const { createUpdatePage } = await import('./update-page.js');
    updatePage = createUpdatePage({ getToken: () => token, getRelease: () => appRelease, refreshRelease: force => refreshAppRelease(force), notify, onChange: updater => { updaterReady = updater?.phase === 'ready'; syncUpdateBadge(); } });
    app.append(updatePage.element);
  });
}
function ensureCLI() {
  return ensurePage('cli', async () => {
    const { createCLIPage } = await import('./cli-config.js');
    cliPage = createCLIPage({ getToken: () => token });
    app.append(cliPage.element);
  });
}
function ensureExtensions() {
  return ensurePage('extensions', async () => {
    const { createExtensionsPage } = await import('./extensions/page.js');
    extensionsPage = createExtensionsPage({ getToken: () => token });
    app.append(extensionsPage.element);
  });
}
function opening(message) {
  if (!taskRoot) return;
  taskRoot.hidden = false;
  taskRoot.innerHTML = `<p class="loading">${esc(message)}</p>`;
}
function loadFailed(message, retry) {
  if (!taskRoot) return;
  taskRoot.hidden = false;
  taskRoot.innerHTML = `<div class="load-error"><h1>暂时无法打开此页面</h1><p>${esc(message)}</p><button class="secondary" type="button" data-retry>重试</button></div>`;
  taskRoot.querySelector('[data-retry]').onclick = retry;
}

function writeTaskURL(replace = false) {
  if (!isPage(view)) history[replace ? 'replaceState' : 'pushState'](null, '', '/' + taskRoute(view, doneExpanded ? 'done' : 'all', query));
}
function navigate(next, updateURL = true) {
  if (['today', 'calendar', 'focus', 'ai'].includes(next)) next = 'all';
  if (busy || dialog.open) return;
  const previousSection = sectionFor(view), nextSection = sectionFor(next);
  if (previousSection !== nextSection) scrollPositions[previousSection] = window.scrollY;
  const keepNavFocus = sidebarRoot?.contains(document.activeElement);
  if (isPage(next) && !isPage(view)) taskReturn = { view, doneExpanded, query };
  if (!isPage(next)) {
    if (isPage(view) && taskReturn && next === lastTaskView) ({ view: next, doneExpanded, query } = taskReturn);
    else if (isPage(view)) { query = ''; doneExpanded = false; }
    lastTaskView = next;
  }
  view = next;
  if (updateURL) {
    if (isPage(next)) history.pushState(null, '', '/#' + next);
    else writeTaskURL();
  }
  render();
  if (previousSection !== nextSection) window.scrollTo(0, scrollPositions[nextSection]);
  if (keepNavFocus) [...sidebarRoot.querySelectorAll('[data-view]')].find(b => b.dataset.view === view)?.focus({ preventScroll: true });
}
function selection(status = 'open') {
  return { scope: 'all', status, query, ...(view === 'inbox' ? { unassigned: true } : state.projects.some(p => p.id === viewProjectId(view)) ? { projectId: viewProjectId(view) } : {}) };
}
function captureTaskDraft() { if (modal?.type === 'task' && modal.id && !modal.saved) { const form=dialog.querySelector('#task-form'); if (form) formDrafts.set(modal.id,{fields:[...new FormData(form)],version:formDrafts.get(modal.id)?.version ?? version}); } }
const button = (action, label, symbol, extra = '', style = 'icon-button') => actionButton({label,symbol,variant:'icon',iconOnly:true,className:style,attrs:{'data-action':action,disabled:busy},extra});

function notify(message, undo = false) {
  clearTimeout(toastTimer);
  toast.innerHTML = `${icon('check')}<span>${esc(message)}</span>${undo ? '<button data-action="undo">撤销</button>' : ''}`;
  toast.classList.add('visible');
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 6500);
}

async function load() {
  const response = await fetch('/api/state');
  if (!response.ok) throw new Error('无法连接本地服务');
  ({ state, version, token } = await response.json());
}

async function save(next, message, allowUndo = true) {
  if (busy) return false;
  dialog.querySelector('.dialog-error')?.remove();
  try {
    await taskClient.saveState(next, {allowUndo});
    notify(message, Boolean(taskClient.getUndo()));
    return true;
  } catch (error) {
    notify(error.message);
    if (dialog.open) {
      const warning = document.createElement('p'); warning.className = 'dialog-error'; warning.setAttribute('role', 'alert');
      warning.textContent = error.message + (modal?.needsRefresh ? '。当前输入已保留，请核对最新数据后再保存。' : '');
      (dialog.querySelector('.form-body') || dialog).append(warning);
    } else if (doneDrawer?.element.open) {
      doneDrawerNotice = { tone: 'error', message: error.message || '操作失败，请稍后重试', undoRef: null };
      render();
    }
    return false;
  }
}

async function mutate(action, message) {
  if (busy) return;
  try { return await save(change(state, action, localDate()), message); }
  catch (error) {
    notify(error.message);
    if (!dialog.open && doneDrawer?.element.open) {
      doneDrawerNotice = { tone: 'error', message: error.message || '操作失败，请稍后重试', undoRef: null };
      render();
    }
    return false;
  }
}

function sidebarOptions() { return { collapsed: sidebarCollapsed, state, view, busy, updateAvailable: appRelease?.status === 'available' || updaterReady }; }

function render() {
  if (!state) return;
  if (!['inbox', 'all', ...pageViews].includes(view) && !state.projects.some(p => p.id === viewProjectId(view))) { view = 'all'; query = ''; notify('项目已删除，已返回任务列表'); }
  if (!sidebarRoot) {
    sidebarRoot = document.createElement('aside'); sidebarRoot.className = 'sidebar';
    sidebarRoot.addEventListener('focusin', event => revealNavigationItem(event.target));
    taskRoot = document.createElement('main'); taskRoot.id = 'task-page';
    app.replaceChildren(sidebarRoot, taskRoot);
  }
  app.classList.toggle('sidebar-collapsed', sidebarCollapsed);
  const markup = sidebarContent(sidebarOptions());
  if (markup !== sidebarMarkup) {
    const scroll = sidebarRoot.scrollTop;
    sidebarRoot.innerHTML = markup; sidebarMarkup = markup;
    sidebarRoot.scrollTop = scroll;
  }
  sidebarRoot.querySelectorAll('[data-view]').forEach(button => {
    const active = button.dataset.view === 'all' ? !isPage(view) : button.dataset.view === view;
    button.classList.toggle('active', active);
    button.classList.toggle('parent-active', button.dataset.view === 'all' && state.projects.some(p => p.id === viewProjectId(view)));
    if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  });
  if (isPage(view) && doneDrawer?.element.open) {
    doneDrawer.close();
  }
  taskRoot.hidden = isPage(view);
  cliPage?.setVisible(view === 'cli');
  updatePage?.setVisible(view === 'update');
  extensionsPage?.setVisible(view === 'extensions');
  proxyPage?.setSettingsVisible(view === 'settings');
  if (view === 'extensions') {
    proxyPage?.setVisible(false); if (settingsRoot) settingsRoot.hidden = true;
    if (!extensionsPage) { opening('正在打开扩展管理…'); void ensureExtensions().then(() => { if (view === 'extensions') render(); }).catch(error => { notify(error.message); loadFailed(error.message, () => render()); }); return; }
    extensionsPage.updateRoute(parseRoute(location.hash, state)); extensionsPage.setVisible(true);
    document.title = 'Daylight · 扩展管理'; return;
  }
  if (view === 'update') {
    proxyPage?.setVisible(false); if (settingsRoot) settingsRoot.hidden = true;
    if (!updatePage) { opening('正在打开更新…'); void ensureUpdate().then(() => { if (view === 'update') render(); }).catch(error => { notify(error.message); loadFailed(error.message, () => render()); }); return; }
    updatePage.setVisible(true);
    document.title = 'Daylight · 更新';
    return;
  }
  if (view === 'cli') {
    proxyPage?.setVisible(false);
    if (settingsRoot) settingsRoot.hidden = true;
    if (!cliPage) { opening('正在打开 CLI 配置…'); void ensureCLI().then(() => { if (view === 'cli') render(); }).catch(error => { notify(error.message); loadFailed(error.message, () => render()); }); return; }
    cliPage.setVisible(true);
    document.title = 'Daylight · CLI 配置';
    return;
  }
  if (view === 'proxy') {
    if (settingsRoot) settingsRoot.hidden = true;
    if (!proxyPage) { opening('正在打开反向代理…'); void ensureProxy().then(() => { if (view === 'proxy') render(); }).catch(error => { notify(error.message); loadFailed(error.message, () => render()); }); return; }
    proxyPage.setVisible(true);
    document.title = 'Daylight · 反向代理';
    return;
  }
  if (view === 'settings') {
    proxyPage?.setVisible(false);
    if (!proxyPage) { opening('正在打开设置…'); void ensureProxy().then(() => { if (view === 'settings') render(); }).catch(error => { notify(error.message); loadFailed(error.message, () => render()); }); return; }
    if (!settingsRoot) {
      settingsRoot = document.createElement('main'); settingsRoot.id = 'settings-page'; settingsRoot.className = 'settings-page';
      settingsRoot.innerHTML = settingsPage; app.append(settingsRoot);
      mountAISettings(settingsRoot, () => token);
      settingsRoot.querySelector('.settings-appearance-panel').before(proxyPage.settingsElement);
      mountSettingsNavigation(settingsRoot);
    }
    settingsRoot.hidden = false;
    proxyPage.setSettingsVisible(true);
    document.title = 'Daylight · 设置';
    return;
  }
  proxyPage?.setVisible(false);
  if (settingsRoot) settingsRoot.hidden = true;
  document.title = 'Daylight · 任务管理';
  const currentProject = state.projects.find(p => p.id === viewProjectId(view));
  const openResult = selectTasks(state, selection('open'));
  const doneResult = selectTasks(state, selection('done'));
  const tasks = openResult.tasks, doneTasks = doneResult.tasks;
  const { open: openCount, done: doneCount } = openResult.counts;
  const heading = currentProject?.name || '任务';
  const rangeLabel = currentProject?.name || (view === 'inbox' ? '未归类' : '全部项目');
  const singleScope = Boolean(currentProject) || view === 'inbox';
  const groups = [];
  if (singleScope) {
    if (tasks.length) groups.push({ project: currentProject, items: tasks, showHeading: false });
  } else {
    for (const p of state.projects) {
      const items = tasks.filter(task => task.projectId === p.id);
      if (items.length) groups.push({ project: p, items, showHeading: true });
    }
    const unassigned = tasks.filter(task => task.projectId === null);
    if (unassigned.length) groups.push({ project: null, items: unassigned, showHeading: true });
  }
  const taskList = groups.map(group => `${group.showHeading ? `<h2 class="task-group-heading"><i class="dot ${esc(group.project?.color || 'neutral')}"></i><span>${esc(group.project?.name || '未归类')}</span><span data-count>${group.items.length} 项</span></h2>` : ''}${group.items.map(task => renderTaskRow(task, { busy })).join('')}`).join('');
  const allOpenCount = selectTasks(state, { scope: 'all', status: 'open', query: '' }).counts.open;
  const unassignedOpenCount = selectTasks(state, { scope: 'all', status: 'open', unassigned: true, query: '' }).counts.open;
  const projectOpenCounts = new Map(state.projects.map(p => [p.id, 0]));
  for (const task of state.tasks) {
    if (task.status !== 'done' && task.projectId && projectOpenCounts.has(task.projectId)) {
      projectOpenCounts.set(task.projectId, projectOpenCounts.get(task.projectId) + 1);
    }
  }
  const railItem = (target, label, count, dotColor = '') => {
    const active = view === target;
    return `<button type="button" class="task-rail-item${active ? ' is-active' : ''}" data-project-nav="${esc(target)}"${active ? ' aria-current="true"' : ''} title="${esc(label)}">${dotColor ? `<i class="dot ${esc(dotColor)}" aria-hidden="true"></i>` : ''}<span class="task-rail-label">${esc(label)}</span>${count ? `<small class="task-rail-count">${count}</small>` : ''}</button>`;
  };
  const projectRail = `<aside class="task-project-rail" aria-label="项目筛选">
    <div class="task-rail-group">
      ${railItem('all', '全部项目', allOpenCount)}
      ${railItem('inbox', '未归类', unassignedOpenCount)}
    </div>
    ${state.projects.length ? `<div class="task-rail-group task-rail-projects">${state.projects.map(p => railItem('project:' + p.id, p.name, projectOpenCounts.get(p.id) || 0, p.color || 'neutral')).join('')}</div>` : ''}
    <div class="task-rail-footer">${actionButton({ variant: 'text', symbol: 'plus', label: '新建项目', className: 'task-rail-add', attrs: { 'data-action': 'new-project' } })}</div>
  </aside>`;
  const projectActions = currentProject
    ? `${actionButton({ variant: 'text', label: '编辑', attrs: { 'data-action': 'edit-project', 'data-id': currentProject.id, 'aria-label': `编辑项目 ${currentProject.name}` } })}${currentProject.path ? actionButton({ variant: 'text', label: '复制路径', attrs: { 'data-action': 'copy', 'data-id': currentProject.id, 'aria-label': '复制项目路径' } }) : ''}`
    : '';
  const doneTrigger = (doneCount > 0 || doneExpanded)
    ? actionButton({ variant: 'text', label: `已完成 ${doneCount}`, className: 'task-done-trigger', attrs: { 'data-action': 'open-done', 'data-done-source': 'heading', 'aria-haspopup': 'dialog', 'aria-expanded': String(doneExpanded) } })
    : '';
  const doneSearchHint = query && doneCount > 0
    ? `<div class="task-done-search-hint"><span>另有 ${doneCount} 项已完成任务匹配当前搜索</span>${actionButton({ variant: 'text', label: '查看已完成', attrs: { 'data-action': 'open-done', 'data-done-source': 'search-hint' } })}</div>`
    : '';
  const summaryParts = query ? `找到 ${openCount} 项待办` : `${openCount} 项待办${!singleScope && groups.length > 1 ? `，分布在 ${groups.length} 个分组` : ''}`;
  const focusTarget = taskFocusTarget() || heldTaskFocus;
  const savedScrollY = window.scrollY;
  const quickDestination = currentProject?.name || '未归类';
  const quickFocused = document.activeElement?.id === 'quick-task-input';
  const quickSelection = quickFocused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  if (!taskRoot.querySelector('[data-task-workspace]')) {
    taskRoot.innerHTML = `
      <header class="topbar"><span data-task-breadcrumb></span><label class="search">${icon('search')}<input id="search" autocomplete="off"><button type="button" class="icon-button search-clear" data-action="clear-search" aria-label="清空搜索" hidden>${icon('close')}</button><kbd>/</kbd></label></header>
      <div class="workspace task-workspace" data-task-workspace></div>`;
  }
  taskRoot.querySelector('[data-task-breadcrumb]').innerHTML = `工作空间<span class="slash">/</span>任务${currentProject ? '<span class="slash">/</span>' + esc(currentProject.name) : view === 'inbox' ? '<span class="slash">/</span>未归类' : ''}`;
  const searchInput = taskRoot.querySelector('#search');
  searchInput.placeholder = `搜索${rangeLabel}…`;
  searchInput.setAttribute('aria-label', `搜索${rangeLabel}中的任务`);
  if (document.activeElement !== searchInput && searchInput.value !== query) searchInput.value = query;
  taskRoot.querySelector('.search-clear').hidden = !query;
  taskRoot.querySelector('.search kbd').hidden = Boolean(query);
  taskRoot.querySelector('[data-task-workspace]').innerHTML = `
      <section class="page-heading"><div><h1>${esc(heading)}</h1><p>${summaryParts}</p></div><div class="page-heading-actions">${projectActions}${doneTrigger}${actionButton({variant:'primary',symbol:'plus',label:'新建任务',attrs:{'data-action':'new'}})}</div></section>
      <div class="task-view-controls">
        ${selectField({ id: 'task-project-filter', name: 'task-filter', label: '项目筛选', hideLabel:true, value: view === 'all' ? '' : view === 'inbox' ? 'unassigned' : view, options: [{value:'',label:'全部项目'},{value:'unassigned',label:'未归类'},...state.projects.map(p=>({value:'project:'+p.id,label:p.name}))], compact:true })}
        <div class="task-filter-actions">${actionButton({variant:'text',symbol:'plus',label:'新建项目',attrs:{'data-action':'new-project'}})}</div>
      </div>
      <div class="task-layout">
        ${projectRail}
        <div class="task-main">
          ${query && singleScope ? `<div class="task-scope-banner"><span>正在「${esc(rangeLabel)}」中搜索</span>${actionButton({variant:'text',label:'搜索全部任务',attrs:{'data-action':'search-all'}})}</div>` : ''}
          <div class="task-surface">
            <form id="quick-task-form" class="task-quick-add" autocomplete="off">${icon('plus')}<input id="quick-task-input" name="title" maxlength="300" placeholder="添加任务到${esc(quickDestination)}…" aria-label="快速添加任务到${esc(quickDestination)}" value="${esc(quickDraft)}" ${busy ? 'disabled' : ''}><span class="task-quick-hint" aria-hidden="true">Enter</span>${actionButton({label:'添加',className:'small-button task-quick-submit',attrs:{type:'submit',disabled:busy || !quickDraft.trim()}})}</form>
            <section class="task-list-section" aria-label="任务列表">${tasks.length ? taskList : empty(query ? 'search' : view === 'inbox' ? 'inbox' : 'project')}</section>
          </div>
          ${doneSearchHint}
        </div>
      </div>`;
  if (quickSelection) {
    const quickInput = taskRoot.querySelector('#quick-task-input');
    quickInput?.focus({ preventScroll: true });
    quickInput?.setSelectionRange(quickSelection[0], quickSelection[1]);
  }
  restoreTaskFocus(focusTarget);
  if (window.scrollY !== savedScrollY) window.scrollTo(0, savedScrollY);
  syncDoneDrawer({ doneTasks, doneCount, rangeLabel });
}

function ensureDoneDrawer() {
  if (doneDrawer) return doneDrawer;
  doneDrawer = createProxyDrawer(document.body);
  doneDrawer.element.id = 'done-drawer';
  doneDrawer.element.classList.add('task-done-drawer');
  return doneDrawer;
}

function bindDoneDrawerSearch(drawer) {
  const searchInput = drawer.element.querySelector('#done-drawer-search');
  if (!searchInput) return;
  const refreshListOnly = () => {
    if (!state || !doneExpanded) return;
    const currentProject = state.projects.find(p => p.id === viewProjectId(view));
    const rangeLabel = currentProject?.name || (view === 'inbox' ? '未归类' : '全部项目');
    const doneResult = selectTasks(state, selection('done'));
    syncDoneDrawer({ doneTasks: doneResult.tasks, doneCount: doneResult.counts.done, rangeLabel });
  };
  searchInput.addEventListener('compositionstart', () => { doneDrawerComposing = true; });
  searchInput.addEventListener('compositionend', () => {
    doneDrawerComposing = false;
    doneDrawerQuery = searchInput.value;
    refreshListOnly();
  });
  searchInput.addEventListener('input', () => {
    doneDrawerQuery = searchInput.value;
    if (!doneDrawerComposing) refreshListOnly();
  });
}

function syncDoneDrawer({ doneTasks, doneCount, rangeLabel }) {
  if (!doneExpanded) {
    if (doneDrawer?.element.open) doneDrawer.close();
    return;
  }
  const drawer = ensureDoneDrawer();
  const wasOpen = drawer.element.open;
  if (!wasOpen) {
    const source = doneDrawerSource;
    drawer.open(`<div class="proxy-drawer-form">
      <div class="dialog-header proxy-drawer-header">
        <div><h2 id="done-drawer-title">已完成</h2><p id="done-drawer-subtitle"></p></div>
        <button type="button" data-close aria-label="关闭已完成"></button>
      </div>
      <div id="done-drawer-feedback" class="task-drawer-feedback" hidden></div>
      <div id="done-drawer-toolbar" class="task-drawer-toolbar" hidden><label class="task-drawer-search">${icon('search')}<input id="done-drawer-search" type="text" placeholder="筛选已完成任务…" aria-label="筛选已完成任务" autocomplete="off"></label></div>
      <div class="proxy-drawer-body task-drawer-body"></div>
    </div>`, {
      titleId: 'done-drawer-title',
      trackDirty: false,
      returnFocus: () => {
        const preferred = source
          ? taskRoot?.querySelector(`[data-action="open-done"][data-done-source="${CSS.escape(source)}"]`)
          : null;
        return preferred
          || taskRoot?.querySelector('[data-action="open-done"][data-done-source="heading"]')
          || taskRoot?.querySelector('.page-heading [data-action="new"]');
      },
      onBeforeClose() {
        doneExpanded = false;
        doneDrawerQuery = '';
        doneDrawerComposing = false;
        doneDrawerNotice = null;
        doneDrawerSource = null;
        writeTaskURL(true);
        queueMicrotask(() => { if (!isPage(view)) render(); });
      },
    });
    bindDoneDrawerSearch(drawer);
  }
  const host = drawer.element;
  drawer.setBusy(busy);
  const body = host.querySelector('.task-drawer-body');
  const prevScroll = body.scrollTop;
  const subtitle = `${rangeLabel}${query ? ` · 搜索「${query}」` : ''} · ${doneCount} 项`;
  host.querySelector('#done-drawer-subtitle').textContent = subtitle;
  const closeButton = host.querySelector('[data-close]');
  if (closeButton) closeButton.disabled = busy;
  const feedbackEl = host.querySelector('#done-drawer-feedback');
  if (doneDrawerNotice?.message) {
    const isError = doneDrawerNotice.tone === 'error';
    const canUndo = Boolean(!isError && doneDrawerNotice.undoRef && taskClient.getUndo() === doneDrawerNotice.undoRef);
    feedbackEl.hidden = false;
    feedbackEl.classList.toggle('is-error', isError);
    feedbackEl.setAttribute('role', isError ? 'alert' : 'status');
    feedbackEl.innerHTML = `<span>${esc(doneDrawerNotice.message)}</span>${canUndo ? actionButton({ variant: 'text', label: '撤销', attrs: { 'data-action': 'undo' } }) : ''}`;
  } else {
    feedbackEl.hidden = true;
    feedbackEl.classList.remove('is-error');
    feedbackEl.removeAttribute('role');
    feedbackEl.innerHTML = '';
  }
  const toolbar = host.querySelector('#done-drawer-toolbar');
  toolbar.hidden = !(doneCount > 0 || doneDrawerQuery);
  const searchInput = host.querySelector('#done-drawer-search');
  if (document.activeElement !== searchInput && searchInput.value !== doneDrawerQuery) {
    searchInput.value = doneDrawerQuery;
  }
  const keyword = doneDrawerQuery.trim().toLowerCase();
  const visibleDone = keyword
    ? doneTasks.filter(task => `${task.title || ''} ${task.notes || ''}`.toLowerCase().includes(keyword))
    : doneTasks;
  body.innerHTML = visibleDone.length
    ? `<div class="task-drawer-list">${visibleDone.map(task => renderTaskRow(task, { busy })).join('')}</div>`
    : `<div class="task-drawer-empty"><p>${keyword ? '没有匹配的已完成任务' : '当前范围下暂无已完成任务'}</p></div>`;
  if (prevScroll) body.scrollTop = prevScroll;
  if (!wasOpen && !dialog.open) {
    closeButton?.focus({ preventScroll: true });
  }
}

function taskFocusTarget() {
  const element = document.activeElement;
  if (!element || element === document.body || !taskRoot.contains(element) || element.id === 'search' || element.id === 'quick-task-input') return null;
  const select = element.closest('workbench-select');
  if(select) return {selector:`#${CSS.escape(select.id)} .select-trigger`};
  const attributes = ['data-action', 'data-id', 'data-tab', 'data-view', 'data-project', 'data-project-nav', 'data-range', 'data-segment-value'].filter(name => element.hasAttribute(name));
  const selector = element.tagName.toLowerCase() + attributes.map(name => `[${name}="${CSS.escape(element.getAttribute(name))}"]`).join('');
  const row = element.closest('[data-task]')?.dataset.task;
  return { selector: attributes.length ? selector : '', row, label: element.getAttribute('aria-label') || '' };
}
function restoreTaskFocus(target) {
  if (!target) return;
  const next = (target.selector && taskRoot.querySelector(target.selector))
    || (target.row && taskRoot.querySelector(`[data-task="${CSS.escape(target.row)}"] .task-text`));
  next?.focus({ preventScroll: true });
}

function renderDialog() {
  if (!modal) return;
  if (modal.type === 'delete') {
    const isTask = modal.kind === 'task';
    const item = (isTask ? state.tasks : state.projects).find(item => item.id === modal.id);
    const count = isTask ? 0 : state.tasks.filter(t => t.projectId === modal.id).length;
    dialog.innerHTML = `<form id="delete-form"><div class="dialog-header"><h2 id="dialog-title">确认删除${isTask ? '这项任务' : '这个项目'}？</h2>${button('close', '关闭', 'close')}</div><div class="form-body"><p class="delete-name">${esc(isTask ? item?.title : item?.name)}</p><p class="field-note">${isTask ? '可在删除后的提示中撤销。' : `将同时删除项目下全部 ${count} 项任务（包括已完成任务）。不会删除本地目录或文件。可在删除后的提示中撤销。`}</p></div><div class="dialog-footer">${actionButton({label:'取消',attrs:{'data-action':'close',autofocus:true}})}${actionButton({variant:'danger',label:isTask?'确认删除任务':count?`删除项目及 ${count} 项任务`:'确认删除项目',attrs:{type:'submit'}})}</div></form>`;
  } else if (modal.type === 'project') {
    const p = state.projects.find(p => p.id === modal.id);
    dialog.innerHTML = `<form id="project-form"><div class="dialog-header"><div><h2 id="dialog-title">${p ? '编辑项目' : '新建项目'}</h2></div>${button('close', '关闭', 'close')}</div><div class="form-body"><label>项目名称<input name="name" required maxlength="200" placeholder="输入项目名称" value="${esc(p?.name || '')}" autofocus></label><label>本地项目目录 <span>选填</span><input name="path" maxlength="1000" placeholder="/Users/…" value="${esc(p?.path || '')}"></label><p class="field-note">目录仅作为关联信息，不会自动读取其中的文件。</p></div><div class="dialog-footer">${p ? actionButton({variant:'text',className:'danger-link',label:'删除项目',attrs:{'data-action':'delete-project','data-id':p.id}}) : ''}<div class="footer-actions">${actionButton({label:'取消',attrs:{'data-action':'close'}})}${actionButton({variant:'primary',label:p?'保存修改':'创建项目',attrs:{type:'submit'}})}</div></div></form>`;
  } else {
    const savedTask = state.tasks.find(t => t.id === modal.id);
    const draft = formDrafts.get(modal.id);
    const t = savedTask && draft ? { ...savedTask, ...Object.fromEntries(draft.fields), projectId: Object.fromEntries(draft.fields).projectId || null } : savedTask;
    const taskView = isPage(view) ? lastTaskView : view;
    const projectId = t ? t.projectId : (modal.projectId || (state.projects.some(p => p.id === viewProjectId(taskView)) ? viewProjectId(taskView) : null));
    dialog.innerHTML = `<form id="task-form"><div class="dialog-header"><div><h2 id="dialog-title">${t ? '编辑任务' : '新建任务'}</h2></div>${button('close', '关闭', 'close')}</div><div class="form-body"><label>任务名称<input name="title" required maxlength="300" value="${esc(t?.title || '')}" placeholder="输入任务名称" autofocus></label>${selectField({ name: 'projectId', label: '所属项目', value: projectId || '', options: [{ value: '', label: '未归类' }, ...state.projects.map(p => ({ value: p.id, label: p.name }))] })}${notesField(t?.notes || '')}</div><div class="dialog-footer">${t ? actionButton({variant:'text',className:'danger-link',label:'删除任务',attrs:{'data-action':'delete-task','data-id':t.id}}) : ''}<div class="footer-actions">${actionButton({label:'取消',attrs:{'data-action':'close'}})}${actionButton({variant:'primary',label:t?'保存修改':'创建任务',attrs:{type:'submit'}})}</div></div></form>`;
  }
  const retained = formDrafts.get(modal.id);
  if (modal.type === 'task' && retained && retained.version !== version) {
    modal.needsRefresh = true;
    dialog.querySelector('[type="submit"]').disabled = true;
    dialog.querySelector('.form-body').insertAdjacentHTML('beforeend', '<p class="dialog-error" role="alert">编辑期间工作台已变化，输入已保留。请核对最新任务后再保存。<button type="button" class="text-button" data-action="discard-draft">读取最新任务（清除本地编辑草稿）</button></p>');
  }
  mountNotes(dialog);
}

function openModal(value) {
  modal = value;
  renderDialog();
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('[autofocus]')?.focus({ preventScroll: true });
}

document.addEventListener('click', async event => {
  const brand = event.target.closest('.brand');
  if (brand && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); navigate('all'); return; }
  const target = event.target.closest('button');
  if (!target || target.disabled || busy) return;
  if (target.dataset.view) { navigate(target.dataset.view); return; }
  if (target.dataset.projectNav && taskRoot?.contains(target)) { navigate(target.dataset.projectNav); return; }
  const { action, id } = target.dataset;
  if (action && ![taskRoot, sidebarRoot, dialog, toast, doneDrawer?.element].some(root => root?.contains(target))) return;
  if (action === 'toggle-sidebar') {
    sidebarCollapsed = !sidebarCollapsed;
    try { localStorage.setItem('daylight-sidebar-expanded', String(!sidebarCollapsed)); } catch {}
    app.classList.toggle('sidebar-collapsed', sidebarCollapsed);
    const label = sidebarCollapsed ? '展开导航' : '收起导航';
    target.setAttribute('aria-expanded', String(!sidebarCollapsed));
    target.setAttribute('aria-label', label); target.title = label;
    sidebarMarkup = sidebarContent(sidebarOptions());
    target.focus({preventScroll:true}); return;
  }
  if (action === 'open-done') { doneDrawerSource = target.dataset.doneSource || 'heading'; doneExpanded = true; doneDrawerQuery = ''; doneDrawerComposing = false; doneDrawerNotice = null; writeTaskURL(true); render(); return; }
  if (action === 'discard-draft') { formDrafts.delete(modal.id); modal.needsRefresh=false; renderDialog(); return; }
  if (action === 'search-all') { view='all'; lastTaskView=view; writeTaskURL(); render(); return; }
  if (action === 'new') openModal({ type: 'task' });
  if (action === 'edit') openModal({ type: 'task', id });
  if (action === 'delete-task' || action === 'delete-project') {
    if (modal?.needsRefresh) return;
    openModal({ type: 'delete', kind: action === 'delete-task' ? 'task' : 'project', id });
  }
  if (action === 'edit-project') openModal({ type: 'project', id });
  if (action === 'new-project') openModal({ type: 'project' });
  if (action === 'close') { captureTaskDraft(); dialog.close(); }
  if (action === 'clear-search') { query = ''; writeTaskURL(true); render(); taskRoot?.querySelector('#search')?.focus({ preventScroll: true }); }
  if (action === 'toggle') {
    const fromDrawer = Boolean(doneDrawer?.element.contains(target));
    const wasDone = state.tasks.find(t => t.id === id)?.status === 'done';
    const ok = await mutate({ type: 'toggle', id }, wasDone ? '任务已恢复为待办' : '任务已完成');
    if (ok && fromDrawer && doneExpanded) {
      doneDrawerNotice = { tone: 'status', message: wasDone ? '任务已恢复为待办' : '任务已完成', undoRef: taskClient.getUndo() };
      render();
    }
  }
  if (action === 'undo') {
    const fromDrawer = Boolean(doneDrawer?.element.contains(target));
    try {
      await taskClient.undo();
      if (fromDrawer && doneExpanded) { doneDrawerNotice = { tone: 'status', message: '已撤销上一次修改', undoRef: null }; render(); }
      notify('已撤销上一次修改');
    } catch(error) {
      if (fromDrawer && doneExpanded) { doneDrawerNotice = { tone: 'error', message: error.message || '撤销失败，请稍后重试', undoRef: null }; render(); }
      notify(error.message);
    }
  }
  if (action === 'copy') {
    try { await navigator.clipboard.writeText(state.projects.find(p => p.id === id).path); notify('项目路径已复制'); }
    catch { notify('复制失败，可在项目详情中选择并复制路径'); }
  }
});

document.addEventListener('submit', async event => {
  if (event.target.id === 'quick-task-form') {
    event.preventDefault();
    if (busy) return;
    const title = quickDraft.trim();
    if (!title) return;
    const projectId = state.projects.some(p => p.id === viewProjectId(view)) ? viewProjectId(view) : null;
    if (await mutate({ type: 'add', id: crypto.randomUUID(), title, projectId, notes: '' }, '任务已创建')) {
      quickDraft = '';
      render();
      taskRoot?.querySelector('#quick-task-input')?.focus({ preventScroll: true });
    }
    return;
  }
  if (!['task-form', 'project-form', 'delete-form'].includes(event.target.id)) return;
  event.preventDefault();
  if (busy || modal?.needsRefresh) return;
  if (event.target.id === 'delete-form') {
    if (await mutate({ type: `${modal.kind}.delete`, id: modal.id }, modal.kind === 'task' ? '任务已删除' : '项目已删除')) dialog.close();
    return;
  }
  const form = event.target, data = new FormData(form);
  if (form.id === 'task-form' && String(data.get('notes')).length > 10000) { notify('备注不能超过 10000 字符'); return; }
  const name = form.elements.namedItem(form.id === 'project-form' ? 'name' : 'title');
  if (!name.value.trim()) { name.setCustomValidity('请输入名称，不能只有空格'); name.reportValidity(); return; }
  let success;
  if (form.id === 'project-form') success = await mutate({ type: modal.id ? 'project.update' : 'project', id: modal.id || crypto.randomUUID(), name: data.get('name'), path: data.get('path') }, modal.id ? '项目修改已保存' : '项目已创建');
  else success = await mutate({ type: modal.id ? 'edit' : 'add', id: modal.id || crypto.randomUUID(), title: data.get('title'), projectId: data.get('projectId') || null, notes: data.get('notes') }, modal.id ? '修改已保存' : '任务已创建');
  if (success) { modal.saved = true; if (modal.id) formDrafts.delete(modal.id); dialog.close(); }
});

document.addEventListener('compositionstart', event => {
  if (event.target.id === 'search') searchComposing = true;
});
document.addEventListener('compositionend', event => {
  if (event.target.id !== 'search') return;
  searchComposing = false;
  query = event.target.value;
  writeTaskURL(true);
  render();
});
document.addEventListener('input', event => {
  event.target.setCustomValidity?.('');
  if (event.target.id === 'quick-task-input') {
    quickDraft = event.target.value;
    const submit = event.target.form?.querySelector('.task-quick-submit');
    if (submit) submit.disabled = busy || !quickDraft.trim();
    return;
  }
  if (event.target.id !== 'search' || searchComposing) return;
  query = event.target.value;
  writeTaskURL(true);
  render();
});
document.addEventListener('change', event => {
  const control = event.target.matches('workbench-select') ? event.target.querySelector('input') : event.target;
  if (control.name === 'task-filter') { const value=control.value; navigate(value.startsWith('project:') ? value : value === 'unassigned' ? 'inbox' : 'all'); }
});
dialog.addEventListener('close', () => { if (dialog.open) return; if (modal?.type === 'task' && modal.id && !modal.saved) { const form=dialog.querySelector('#task-form'); if (form) formDrafts.set(modal.id,{fields:[...new FormData(form)],version:formDrafts.get(modal.id)?.version ?? version}); } modal = null; });
dialog.addEventListener('click', event => {
  if (event.target !== dialog || busy) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
});
document.addEventListener('keydown', event => {
  if (!state || busy) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); if (!document.querySelector('dialog[open]')) openModal({ type: 'task' }); }
  if ((event.metaKey || event.ctrlKey) && event.code === 'Comma') { event.preventDefault(); navigate('settings'); }
  if (event.key === '/' && !isPage(view) && !document.querySelector('dialog[open]') && !['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) { event.preventDefault(); document.querySelector('#search')?.focus(); }
});
function syncUpdateBadge() {
  const button = sidebarRoot?.querySelector('[data-view="update"]');
  if (!button) return;
  const existing = button.querySelector('[data-app-update]');
  if (appRelease?.status === 'available' || updaterReady) {
    if (existing) return;
    const badge = document.createElement('small');
    badge.dataset.appUpdate = '';
    badge.textContent = '有更新';
    button.append(badge);
  } else existing?.remove();
}
async function refreshAppRelease(force = false) {
  if (!token) return;
  if (releaseCheck) return releaseCheck;
  releaseCheck = (async () => {
    try {
      const response = await fetch(`/api/app/update${force ? '?refresh=1' : ''}`, { headers: { 'x-workbench-token': token }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('暂时无法检查更新');
      appRelease = await response.json();
    } catch {
      if (!appRelease) appRelease = { current: '', status: 'unavailable', latest: null, error: '暂时无法检查更新', checkedAt: new Date().toISOString() };
    } finally { releaseCheck = null; }
    syncUpdateBadge();
    void updatePage?.paint();
  })();
  return releaseCheck;
}
setInterval(() => { if (!document.hidden) void refreshAppRelease(); }, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshAppRelease(); });

async function refreshExternal() {
  if (!state || busy || dialog.open || refreshing || document.hidden) return;
  const beforeVersion = version;
  refreshing = true;
  try {
    const response = await fetch('/api/state');
    if (!response.ok) return;
    const latest = await response.json();
    if (busy || dialog.open || version !== beforeVersion) return;
    token = latest.token;
    if (latest.version > version) {
      const search = document.activeElement?.id === 'search';
      const selection = search ? document.activeElement.selectionStart : 0;
      state = latest.state;
      version = latest.version;
      taskClient.invalidateUndo(); toast.querySelector('[data-action=undo]')?.remove();
      if (doneDrawerNotice?.undoRef) doneDrawerNotice = null;
      render();
      if (search) { const input = document.querySelector('#search'); input?.focus({ preventScroll: true }); input?.setSelectionRange(selection, selection); }
      notify('已同步工作台的最新修改');
    }
  } catch {   }
  finally { refreshing = false; }
}
setInterval(() => { void refreshExternal(); }, 3000);
window.addEventListener('focus', refreshExternal);
document.addEventListener('visibilitychange', refreshExternal);

async function openDesktopRoute() {
  if (hasBlockingDialog() || busy || !state) return;
  await refreshExternal();
  if (hasBlockingDialog() || busy) return;
  const route = parseRoute(location.hash, state);
  if (route.page !== 'task') {
    if (route.page === 'proxy' || route.page === 'settings') await ensureProxy();
    if (route.page === 'update') await ensureUpdate();
    if (route.page === 'cli') await ensureCLI();
    if (route.page === 'extensions') await ensureExtensions();
    doneExpanded = false;
    doneDrawerQuery = '';
    doneDrawerComposing = false;
    doneDrawerNotice = null;
    doneDrawerSource = null;
    navigate(route.page, false);
    if (route.page === 'update' && route.check) { history.replaceState(null, '', '/#update'); void updatePage?.check(); }
  } else {
    if (route.explicit || !sidebarRoot || doneExpanded !== (route.status === 'done')) {
      navigate(route.explicit ? route.view : 'all', false);
      doneExpanded = route.status === 'done';
      if (!doneExpanded) { doneDrawerQuery = ''; doneDrawerComposing = false; doneDrawerNotice = null; doneDrawerSource = null; }
      query = route.query;
      lastTaskView = view;
      render();
    }
    if (route.missing) notify(route.missing);
    if (route.taskId) openModal({ type:'task',id:route.taskId });
    else if (route.newTask || route.newProject) openModal({type:route.newProject ? 'project' : 'task'});
  }
}

window.addEventListener('hashchange', openDesktopRoute);
window.addEventListener('popstate', openDesktopRoute);

try {
  if (location.pathname === '/proxy.html') history.replaceState(null, '', `/${location.hash || '#proxy'}`);
  await load();
  const openingRoute = parseRoute(location.hash, state);
  if (openingRoute.page === 'task') {
    view = openingRoute.explicit ? openingRoute.view : 'all';
    doneExpanded = openingRoute.status === 'done';
    query = openingRoute.query || '';
    lastTaskView = view;
  }
  else if (openingRoute.page !== 'task') view = openingRoute.page;
  render();
  void refreshAppRelease(); await openDesktopRoute();
}
catch (error) { app.innerHTML = `<div class="load-error"><h1>暂时无法打开工作台</h1><p>${esc(error.message)}。请确认本地服务正在运行。</p><a href="/">重新连接</a></div>`; }
