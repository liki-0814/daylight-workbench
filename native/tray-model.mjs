export function getTrayState(state) {
  const pending = state.tasks.filter(task => task.status !== 'done');
  return { pending, title: `待办 ${pending.length}` };
}
