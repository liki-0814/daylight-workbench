import { sectionHeading } from './section.js';
import { segmentedControl, mountSegmentedControl, setSegmentedValue } from './segmented-control.js';
import { readTheme, setTheme, watchTheme, themeOptions } from '../theme/theme.js';

export const settingsPage = `
    <header class="topbar"><span>工作空间<span class="slash">/</span>设置</span></header>
    <div class="workspace settings-workspace">
      <div class="settings-layout">
        <div class="settings-rail">
          <section class="page-heading"><div><h1>设置</h1></div></section>
          <nav class="settings-nav" aria-label="设置分区">
            <button type="button" class="settings-nav-item is-active" data-settings-target="settings-section-ai" aria-current="true">快捷问答</button>
            <button type="button" class="settings-nav-item" data-settings-target="settings-section-proxy">反向代理</button>
            <button type="button" class="settings-nav-item" data-settings-target="settings-section-appearance">外观</button>
            <button type="button" class="settings-nav-item" data-settings-target="settings-section-shortcuts">快捷键</button>
          </nav>
        </div>
        <div class="settings-content settings-grid">
          <section id="settings-section-appearance" class="settings-panel settings-appearance-panel" aria-label="外观">
            ${sectionHeading({title:'外观',className:'settings-heading'})}
            <div class="setting-row">
              <div class="setting-row-copy"><span class="setting-row-label">主题</span></div>
              <div class="setting-row-control settings-appearance-control" data-theme-control></div>
            </div>
          </section>
          <section id="settings-section-shortcuts" class="settings-panel settings-shortcuts-panel" aria-label="快捷键">
            ${sectionHeading({title:'快捷键',className:'settings-heading'})}
            <ul class="shortcut-list">
              <li><div><strong>快捷问答与搜索</strong></div><span class="keys"><kbd>⌃</kbd><kbd>Space</kbd></span></li>
              <li><div><strong>新建任务</strong></div><span class="keys"><kbd>⌘</kbd><kbd>K</kbd></span></li>
              <li><div><strong>搜索任务</strong></div><span class="keys"><kbd>/</kbd></span></li>
              <li><div><strong>打开设置</strong></div><span class="keys"><kbd>⌘</kbd><kbd>,</kbd></span></li>
              <li><div><strong>关闭弹窗与抽屉</strong></div><span class="keys"><kbd>Esc</kbd></span></li>
            </ul>
          </section>
        </div>
      </div>
    </div>`;

export function mountSettingsNavigation(root) {
  const themeHost = root.querySelector('[data-theme-control]');
  if (themeHost) {
    themeHost.innerHTML = segmentedControl({ id: 'settings-theme', label: '主题', value: readTheme(), options: themeOptions });
    const control = themeHost.querySelector('#settings-theme');
    mountSegmentedControl(control, { onChange(value) { setTheme(value); } });
    watchTheme(mode => { setSegmentedValue(control, mode); });
  }
  const nav = root.querySelector('.settings-nav');
  if (!nav) return;
  const items = () => [...nav.querySelectorAll('[data-settings-target]')];
  let pinnedTarget = null;
  function setActive(id) {
    items().forEach(item => {
      const active = item.dataset.settingsTarget === id;
      item.classList.toggle('is-active', active);
      if (active) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    });
  }
  nav.addEventListener('click', event => {
    const button = event.target.closest('[data-settings-target]');
    if (!button) return;
    const id = button.dataset.settingsTarget;
    pinnedTarget = id;
    setActive(id);
    const section = root.querySelector('#' + CSS.escape(id));
    if (!section) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    section.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  });
  nav.addEventListener('keydown', event => {
    const list = items();
    const index = list.indexOf(document.activeElement);
    if (index === -1) return;
    const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : (index + delta + list.length) % list.length;
    list[next]?.focus({ preventScroll: true });
  });
  const releasePin = () => { pinnedTarget = null; };
  window.addEventListener('wheel', releasePin, { passive: true });
  window.addEventListener('touchmove', releasePin, { passive: true });
  window.addEventListener('keydown', event => {
    if (root.hidden || nav.contains(event.target)) return;
    if (['PageDown', 'PageUp', 'Home', 'End', 'ArrowDown', 'ArrowUp', ' '].includes(event.key)) {
      if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) releasePin();
    }
  });
  let scrollFrame = 0;
  function syncActiveOnScroll() {
    scrollFrame = 0;
    if (root.hidden) return;
    if (pinnedTarget) {
      setActive(pinnedTarget);
      return;
    }
    const sections = items().map(item => root.querySelector('#' + CSS.escape(item.dataset.settingsTarget))).filter(Boolean);
    if (!sections.length) return;
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (maxScroll > 0 && window.scrollY >= maxScroll - 4) {
      setActive(sections[sections.length - 1].id);
      return;
    }
    if (window.scrollY <= 4) {
      setActive(sections[0].id);
      return;
    }
    const threshold = 160;
    let current = sections[0].id;
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= threshold) current = section.id;
    }
    setActive(current);
  }
  window.addEventListener('scroll', () => {
    if (!scrollFrame && !root.hidden) scrollFrame = requestAnimationFrame(syncActiveOnScroll);
  }, { passive: true });
}
