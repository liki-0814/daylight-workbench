import { icon } from './components/icons.js';

export const pageViews = ['proxy', 'settings', 'update', 'cli', 'extensions'];
export const isPage = value => pageViews.includes(value);
export const sectionFor = value => isPage(value) ? value : 'task';

export function empty(kind) {
  const content = {
    inbox: ['inbox', '未归类是空的', '未关联项目的任务会集中显示在这里。', '<button class="primary" data-action="new">' + icon('plus') + '新建任务</button>'],
    search: ['search', '没有找到匹配的任务', '换个关键词试试，或清空当前搜索条件。', '<button class="small-button" data-action="clear-search">清空搜索</button>'],
    project: ['tasks', '还没有任务', '在上方输入标题回车添加，或打开对话框填写详情。', '<button class="primary" data-action="new">' + icon('plus') + '新建任务</button>'],
  }[kind];
  return `<div class="empty"><span class="empty-icon" aria-hidden="true">${icon(content[0])}</span><h3>${content[1]}</h3><p>${content[2]}</p>${content[3]}</div>`;
}
