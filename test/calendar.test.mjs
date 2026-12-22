import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureState } from './fixtures.mjs';
import { change } from '../public/model.js';
import { prepareTaskWrite } from '../core/task-write.js';

const day = '2026-10-06';

test('retired scheduling operations reject valid legacy payloads without committing any batch prefix', () => {
  const record = { version: 3, state: fixtureState(), receipts: [] };
  const before = structuredClone(record);
  const create = { type: 'task.create', id: 'new-task', title: '不能回退为普通任务' };
  for (const action of [
    { type: 'plan.add', id: 'task-3' },
    { type: 'plan.remove', id: 'task-1', preserveExecution: true },
    { type: 'plan.move', id: 'task-1', direction: -1 },
    { type: 'plan.set', ids: ['task-3'] },
    { type: 'plan.reschedule', id: 'task-2', fromDay: day, toDay: '2026-10-07' },
    { ...create, today: true }, { ...create, today: false }, { ...create, planDay: day },
    { type: 'task.delete', id: 'task-1', day },
  ]) {
    for (const candidate of [action, { type: 'batch', actions: [{ type: 'task.update', id: 'task-8', notes: '前缀' }, action] }]) {
      const request = { requestId: 'retired-calendar', expectedVersion: 3, action: candidate };
      const decision = prepareTaskWrite(record, request, 'fingerprint');
      assert.equal(decision.code, 400, JSON.stringify(candidate));
      assert.ok(decision.value.error);
      assert.equal(decision.receipt, undefined);
      assert.equal(decision.state, undefined);
      assert.deepEqual(record, before);
    }
  }
});

test('retired model commands fail without changing tasks', () => {
  const state = fixtureState();
  for (const type of ['plan', 'unplan', 'move']) {
    assert.throws(() => change(state, { type, id: 'task-1', direction: -1 }), type);
  }
  const toggle = { type: 'toggle', id: 'task-1' };
  const done = change(state, toggle);
  assert.equal(done.tasks[0].status, 'done');
  assert.deepEqual(change(done, toggle), state);
  assert.deepEqual(state, fixtureState());
});
