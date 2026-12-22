import { applyAction } from '../agent-api.mjs';
import { fixtureState } from './fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initialState, change, validate } from '../public/model.js';
import { createWorkbench } from '../server.mjs';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';

test('first launch starts with no projects, tasks or plans', () => {
  assert.deepEqual(initialState(), { schema: 1, projects: [], tasks: [] });
});

test('switching active tasks, completing and restoring ignore obsolete fields', () => {
  let state = fixtureState();
  state.plans = { '2026-02-30': ['missing'] };
  for (const id of ['task-1', 'task-7']) state = applyAction(state, { type: 'task.status', id, status: 'active' });
  assert.deepEqual(state.tasks.filter(t => t.status === 'active').map(t => t.id), ['task-7']);
  state = change(state, { type: 'toggle', id: 'task-7' });
  assert.equal(state.tasks[6].status, 'done');
  assert.ok(state.tasks[6].completedAt);
  assert.equal('plans' in state, false);
  state = change(state, { type: 'toggle', id: 'task-7' });
  assert.equal(state.tasks[6].status, 'todo');
  assert.equal(state.tasks.length, 8);
  assert.equal('plans' in state, false);
});

test('creation, editing, project assignment and validation reject broken references', () => {
  let state = change(fixtureState(), { type: 'add', id: 'custom', title: ' 临时任务 ', projectId: null });
  assert.equal(state.tasks.at(-1).title, '临时任务');
  assert.equal(state.tasks.at(-1).projectId, null);
  state = change(state, { type: 'edit', id: 'custom', title: '已明确的任务', projectId: 'project-a', notes: '保留上下文' });
  assert.equal(state.tasks.at(-1).notes, '保留上下文');
  assert.throws(() => change(state, { type: 'edit', id: 'custom', title: '错误关联', projectId: 'missing', notes: '' }));
  assert.throws(() => change(state, { type: 'add', id: 'custom', title: '重复 ID', projectId: null }));
  assert.deepEqual(validate({ ...state, plans: 'obsolete' }), state);
});

test('HTTP: durable writes, restart, conflict detection, unauthorized and invalid writes', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'daylight-test-'));
  let server;
  const boot = async () => {
    server = await createTaskWorkbench(dataDir);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const stop = () => closeWorkbench(server);
  try {
    let url = await boot();
    const initial = await (await fetch(`${url}/api/state`)).json();
    assert.deepEqual(initial.state, initialState());
    const next = fixtureState();
    next.plans = { '2026-09-07': ['task-1'] };
    const headers = { Origin: url, 'X-Workbench-Token': initial.token, 'If-Match': String(initial.version) };
    let response = await fetch(`${url}/api/state`, { method: 'PUT', headers, body: JSON.stringify(next) });
    assert.equal(response.status, 200);
    response = await fetch(`${url}/api/state`, { method: 'PUT', headers, body: JSON.stringify(initial.state) });
    assert.equal(response.status, 409);
    response = await fetch(`${url}/api/state`, { method: 'PUT', headers: { ...headers, 'If-Match': '1', Origin: 'https://example.com' }, body: JSON.stringify(next) });
    assert.equal(response.status, 403);
    response = await fetch(`${url}/api/state`, { method: 'PUT', headers: { ...headers, 'If-Match': '1' }, body: JSON.stringify({ schema: 1 }) });
    assert.equal(response.status, 400);
    assert.equal((await fetch(`${url}/server.mjs`)).status, 404);
    assert.equal((await fetch(`${url}/.local/state.json`)).status, 404);
    const backup = JSON.parse(await readFile(path.join(dataDir, 'state.previous.json'), 'utf8'));
    assert.deepEqual(backup.state, initial.state);
    await stop();
    url = await boot();
    const restored = await (await fetch(`${url}/api/state`)).json();
    assert.equal('plans' in restored.state, false);
    assert.equal(restored.state.tasks.length, 8);
    assert.equal(restored.version, 1);
  } finally {
    if (server?.listening) await stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('corrupted data is preserved rather than replaced with sample data', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'daylight-corrupt-'));
  try {
    await writeFile(path.join(dataDir, 'state.json'), 'broken');
    await assert.rejects(createWorkbench({ dataDir }), /原文件已保留/);
    assert.equal(await readFile(path.join(dataDir, 'state.json'), 'utf8'), 'broken');
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});
