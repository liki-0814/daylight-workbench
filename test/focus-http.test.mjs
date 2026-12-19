import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';
import { fixtureState } from './fixtures.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'daylight-history-'));
  let server;
  t.after(async () => {
    await closeWorkbench(server);
    await rm(dataDir, { recursive: true, force: true });
  });
  const state = fixtureState();
  state.plans['2026-10-06'] = ['task-2', 'task-1'];
  const stateFile = path.join(dataDir, 'state.json');
  const seed = JSON.stringify({ version: 0, state });
  await writeFile(stateFile, seed);
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  await mkdir(path.join(dataDir, 'ai/conversations'), { recursive: true });
  const archives = {
    'focus.json': '{"schema":1,"version":8,"sessions":[{"id":"unmodified"}]}\n',
    'focus.previous.json': '{"schema":1,"version":7}\n',
    ['ai/conversations/' + id + '.json']: JSON.stringify({ id, title: '历史会话', status: 'running', messages: [] }),
  };
  for (const [file, data] of Object.entries(archives)) await writeFile(path.join(dataDir, file), data);
  async function boot() {
    server = await createTaskWorkbench(dataDir);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  const base = await boot();
  const initial = await (await fetch(base + '/api/state')).json();
  const web = { 'X-Workbench-Token': initial.token, Origin: base };
  return { base, initial, web, stateFile, seed, state, dataDir, id, archives, restart: async () => {
    await closeWorkbench(server);
    server = null;
    return boot();
  } };
}

test('retired HTTP endpoints cannot change tasks, focus archives or conversation history across restarts', async t => {
  const { base, web, stateFile, seed, state, dataDir, id, archives, restart } = await fixture(t);
  const agent = { Authorization: 'Bearer ' + (await readFile(path.join(dataDir, 'agent-token'), 'utf8')).trim() };
  const routes = [
    ['GET', '/calendar?from=2026-10-06&to=2026-10-07'],
    ...['state', 'statistics', 'sessions', 'task-summary', 'export'].map(name => ['GET', '/focus/' + name]),
    ['POST', '/focus/prepare'], ['POST', '/focus/actions'], ['GET', '/ai/state'], ['POST', '/ai/actions'],
  ];
  for (const [method, route] of routes) {
    const url = base + '/api/v1' + route;
    assert.equal((await fetch(url, { method })).status, 401, route);
    assert.equal((await fetch(url, { method, headers: agent })).status, 404, route);
    assert.equal((await fetch(base + '/api' + route, { method, headers: web })).status, 404, route);
  }
  assert.equal((await fetch(base + '/api/v1/ai/state', { headers: { ...agent, Origin: 'https://example.com' } })).status, 401);
  const recovery = base + '/api/ai/conversations/' + id + '/focus-submission';
  assert.equal((await fetch(recovery, { method: 'POST', headers: web })).status, 404);
  assert.equal(await readFile(stateFile, 'utf8'), seed);
  async function write(expectedVersion, action) {
    const body = JSON.stringify({ requestId: 'test-history-' + expectedVersion, expectedVersion, action });
    const response = await fetch(base + '/api/v1/actions', { method: 'POST', headers: agent, body });
    assert.equal(response.status, 200);
    return response.json();
  }
  const done = await write(0, { type: 'task.status', id: 'task-1', status: 'done' });
  assert.equal(done.state.tasks[0].status, 'done');
  assert.deepEqual(done.state.plans, state.plans);
  assert.deepEqual((await write(1, { type: 'undo' })).state, state);
  const restarted = await restart();
  assert.deepEqual((await (await fetch(restarted + '/api/state')).json()).state, state);
  for (const [file, data] of Object.entries(archives)) assert.equal(await readFile(path.join(dataDir, file), 'utf8'), data, file);
});

test('shared web task writes require origin and reject legacy rescheduling without a receipt', async t => {
  const { base, web, initial, stateFile, seed } = await fixture(t);
  const actionBody = JSON.stringify({
    requestId: 'retired-web-action', expectedVersion: 0,
    action: { type: 'plan.reschedule', id: 'task-1', fromDay: '2026-10-06', toDay: '2026-10-07' },
  });
  const webAction = headers => fetch(base + '/api/task-actions', { method: 'POST', headers, body: actionBody });
  assert.equal((await webAction({ 'X-Workbench-Token': initial.token })).status, 403);
  assert.equal((await webAction(web)).status, 400);
  assert.equal(await readFile(stateFile, 'utf8'), seed);
});
