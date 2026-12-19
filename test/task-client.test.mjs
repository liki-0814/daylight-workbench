import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskClient } from '../public/task-client.js';
import { initialState, change } from '../public/model.js';

function fixture() {
  const state = change(initialState(), { type: 'add', id: 'task-a', title: '原名称', notes: '', projectId: null });
  state.plans['2026-10-06'] = ['task-a'];
  let record = { state, version: 1 }, snapshot = structuredClone(record), failAfterWrite = false;
  const requests = [];
  const fetch = async (url, options = {}) => {
    requests.push({ url, ...options });
    assert.equal(url, '/api/state');
    if (!options.method) return Response.json(record);
    assert.equal(options.method, 'PUT');
    if (Number(options.headers['If-Match']) !== record.version) return Response.json({ error: '版本冲突' }, { status: 409 });
    record = { state: JSON.parse(options.body), version: record.version + 1 };
    if (failAfterWrite) { failAfterWrite = false; throw new Error('response dropped'); }
    return Response.json(record);
  };
  const client = createTaskClient({ getSnapshot: () => snapshot, getToken: () => 'test-token', fetch, onCommitted(result) { snapshot = structuredClone(result); } });
  return {
    client, requests, get snapshot() { return snapshot; }, get record() { return record; },
    drop() { failAfterWrite = true; },
    external() {
      record = structuredClone(record);
      record.version++;
      record.state.tasks[0].title = '另一窗口';
    },
  };
}

test('undo restores only the latest save and keeps the edited task and original historical plans', async () => {
  const f = fixture(), edited = structuredClone(f.snapshot.state);
  edited.tasks[0].title = '新名称';
  await f.client.saveState(edited);
  await f.client.saveState(change(edited, { type: 'task.delete', id: 'task-a' }));
  assert.equal(f.record.state.tasks.length, 0);
  assert.equal(f.client.getUndo().version, 3);
  await f.client.undo();
  assert.deepEqual(f.record.state, edited);
  assert.deepEqual(f.record.state.plans, { '2026-10-06': ['task-a'] });
  assert.equal(f.record.version, 4);
  assert.equal(f.client.getUndo(), null);
  assert.equal(f.client.act, undefined);
  assert.equal(f.client.retry, undefined);
});

test('external invalidation prevents stale undo without making any request', async () => {
  const f = fixture();
  await f.client.saveState(change(f.snapshot.state, { type: 'toggle', id: 'task-a' }));
  f.external();
  f.client.invalidateUndo();
  const count = f.requests.length;
  await assert.rejects(f.client.undo(), /失效/);
  assert.equal(f.requests.length, count);
});

test('undo racing a remote save reads back the winner on conflict and cannot be repeated', async () => {
  const f = fixture();
  await f.client.saveState(change(f.snapshot.state, { type: 'toggle', id: 'task-a' }));
  f.external();
  await assert.rejects(f.client.undo(), { status: 409 });
  assert.equal(f.snapshot.state.tasks[0].title, '另一窗口');
  assert.deepEqual(f.record, f.snapshot);
  assert.equal(f.client.getUndo(), null);
});

test('unknown PUT reads back confirmed state and clears undo without replay', async () => {
  const f = fixture();
  f.drop();
  const updated = structuredClone(f.snapshot.state);
  updated.tasks[0].title = '已保存但丢响应';
  await assert.rejects(f.client.saveState(updated), /结果待核对/);
  assert.deepEqual(f.snapshot.state, updated);
  assert.equal(f.client.getUndo(), null);
  assert.deepEqual(f.requests.map(r => r.method || 'GET'), ['PUT', 'GET']);
});

test('overlapping edits cannot dispatch a second write', async () => {
  const f = fixture(), updated = structuredClone(f.snapshot.state);
  updated.tasks[0].title = 'PUT 保存中';
  const saving = f.client.saveState(updated);
  await assert.rejects(f.client.saveState(f.snapshot.state), /正在保存/);
  await saving;
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.snapshot.state, updated);
});
