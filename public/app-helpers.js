import { icon } from './components/icons.js';
import { actionButton } from './components/button.js';

export const pageViews = ['proxy', 'settings', 'update', 'cli', 'extensions'];
export const isPage = value => pageViews.includes(value);
export const sectionFor = value => isPage(value) ? value : 'task';

export function empty(kind) {
  const content = {
    inbox: ['inbox', '未归类是空的', '', ''],
    search: ['search', '没有找到匹配的任务', '换个关键词试试，或清空当前搜索条件。', actionButton({ label: '清空搜索', className: 'small-button', attrs: { 'data-action': 'clear-search' } })],
    project: ['tasks', '还没有待办任务', '', ''],
  }[kind];
  return `<div class="empty"><span class="empty-icon" aria-hidden="true">${icon(content[0])}</span><h3>${content[1]}</h3>${content[2] ? `<p>${content[2]}</p>` : ''}${content[3]}</div>`;
}
