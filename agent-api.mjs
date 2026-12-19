import { randomUUID } from 'node:crypto';
import { change, validate } from './public/model.js';

export const operations = {
  'project.create': 'name, path?, id?',
  'project.update': 'id, name?, path?',
  'project.delete': 'id (deletes project, all its tasks including completed tasks, and their plan references; local files are untouched)',
  'task.create': 'title, projectId? (null = 未归类（旧称收件箱）), notes?, id?',
  'task.update': 'id, title?, projectId?, notes?',
  'task.status': 'id, status (todo | active | done)',
  'task.delete': 'id (also removes plan references)',
  batch: 'actions (1–100 actions, atomic; no nested batch or undo)',
  undo: 'restores the immediately previous successful write; expectedVersion required',
};

export function applyAction(state, action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error('action 必须是对象');
  if (!Object.hasOwn(operations, action.type) || action.type === 'undo') throw new Error('不支持的 action.type');
  if (action.day !== undefined || action.today !== undefined || action.planDay !== undefined) throw new Error('任务不再支持日期计划参数');
  if (action.type === 'batch') {
    if (!Array.isArray(action.actions) || !action.actions.length || action.actions.length > 100 || action.actions.some(a => !a || ['batch', 'undo'].includes(a.type))) throw new Error('batch 需要 1–100 条非嵌套操作');
    return action.actions.reduce((current, item) => applyAction(current, item), state);
  }
  const next = structuredClone(state);
  const task = next.tasks.find(t => t.id === action.id);
  const project = next.projects.find(p => p.id === action.id);
  const needsTask = ['task.update', 'task.status', 'task.delete'];
  if (needsTask.includes(action.type) && !task) throw new Error('任务不存在');
  if (['project.update', 'project.delete'].includes(action.type) && !project) throw new Error('项目不存在');
  switch (action.type) {
    case 'project.create': return change(next, { type: 'project', id: action.id ?? randomUUID(), name: action.name, path: action.path ?? '' });
    case 'project.update': return change(next, action);
    case 'project.delete': return change(next, action);
    case 'task.create': return change(next, { type: 'add', id: action.id ?? randomUUID(), title: action.title, projectId: action.projectId ?? null, notes: action.notes ?? '' });
    case 'task.update': return change(next, { type: 'edit', id: action.id, title: action.title ?? task.title, notes: action.notes ?? task.notes, projectId: action.projectId === undefined ? task.projectId : action.projectId });
    case 'task.status':
      if (!['todo', 'active', 'done'].includes(action.status)) throw new Error('status 必须为 todo、active 或 done');
      if (action.status === 'active') {
        next.tasks.forEach(t => { if (t.status === 'active') t.status = 'todo'; });
      }
      task.completedAt = action.status === 'done' ? task.completedAt || new Date().toISOString() : null;
      task.status = action.status;
      break;
    case 'task.delete': return change(next, action);
  }
  return validate(next);
}
