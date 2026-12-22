import { localDate } from './model.js';
import { buildTaskIndex, selectIndexedTasks } from '../core/task-selection.js';

export function selectTasks(state, input = {}) {
  if (input.scope !== undefined && input.scope !== 'all') throw Object.assign(new Error('scope 必须为 all'), { status: 400 });
  const result = selectIndexedTasks(buildTaskIndex(state), state.tasks, input);
  return { ...result, selection: { scope: 'all', ...result.selection } };
}

export function taskQuery(state, version, params = {}) {
  if (params.unassigned !== undefined && !['1', true].includes(params.unassigned)) throw Object.assign(new Error('unassigned 必须为 1'), { status: 400 });
  return { version, localDate: localDate(), ...selectTasks(state, params) };
}

export const taskQueryCapability = { path: '/api/v1/tasks', scope: ['all'], status: ['all', 'open', 'done'], parameters: ['projectId', 'unassigned', 'query'], counts: 'before status filtering' };
