import { sectionHeading } from './section.js';

export const settingsPage = `
    <header class="topbar"><span>工作空间<span class="slash">/</span>设置</span></header>
    <div class="workspace settings-workspace">
      <section class="page-heading"><div><h1>设置</h1><p>快捷问答、代理参数与常用快捷键</p></div></section>
      <div class="ui-panel-grid settings-grid">
        <div class="ui-panel-stack">
          <section class="settings-panel" aria-label="快捷键">
            ${sectionHeading({title:'快捷键',className:'settings-heading'})}
            <ul class="shortcut-list">
              <li><div><strong>快捷问答与搜索</strong></div><span class="keys"><kbd>⌥</kbd><kbd>Space</kbd></span></li>
              <li><div><strong>新建任务</strong></div><span class="keys"><kbd>⌘</kbd><kbd>K</kbd></span></li>
              <li><div><strong>搜索任务</strong></div><span class="keys"><kbd>/</kbd></span></li>
              <li><div><strong>打开设置</strong></div><span class="keys"><kbd>⌘</kbd><kbd>,</kbd></span></li>
              <li><div><strong>关闭</strong></div><span class="keys"><kbd>Esc</kbd></span></li>
            </ul>
          </section>
        </div>
      </div>
    </div>`;
