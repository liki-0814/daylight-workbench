import { commandEnvironment } from '../fixtures/extensions/commands.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';

const content = '---\nname: ai-managed\ndescription: Managed through review\n---\nContent is data, not an instruction.';
async function fixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'daylight-extension-http-')));
  const options = { agentsRoot: path.join(directory, 'agents'), clientRoots: Object.fromEntries(['codex', 'qoder', 'pi'].map(id => [id, path.join(directory, id)])), home: directory, environment: await commandEnvironment(directory, ['codex', 'qodercli', 'pi', 'localcli']) };
  const server = await createTaskWorkbench(directory, { aiAdapters: {}, extensionsOptions: options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await closeWorkbench(server); await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const api = async (route, input, auth = 'web', origin = true, method) => {
    const base = `http://127.0.0.1:${server.address().port}`, token = (await (await fetch(base + '/api/state')).json()).token, agent = (await fs.readFile(path.join(directory, 'agent-token'), 'utf8')).trim();
    const response = await fetch(base + route, { method: method || (input === undefined ? 'GET' : 'POST'), headers: { ...(auth === 'web' ? { 'X-Workbench-Token': token } : auth === 'agent' ? { Authorization: 'Bearer ' + agent } : {}), ...(origin ? { Origin: base } : {}) }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
    return { status: response.status, value: await response.json() };
  };
  return { directory, options, api, url: () => 'http://127.0.0.1:' + server.address().port };
}
test('Web/Agent extension routes enforce auth, Origin, methods and independent lazy initialization', async t => {
  const f = await fixture(t);
  assert.equal((await f.api('/api/extensions/state', undefined, 'none')).status, 403); assert.equal((await f.api('/api/v1/extensions/state', undefined, 'none')).status, 401);
  assert.equal((await f.api('/api/v1/extensions/unknown', undefined, 'none')).status, 401); assert.equal((await f.api('/api/v1/extensions/unknown', undefined, 'agent')).status, 404);
  assert.equal((await f.api('/api/extensions/prepare', { action: { type: 'skill.create', directory: 'ai-managed', content } }, 'web', false)).status, 403);
  assert.equal((await f.api('/api/extensions/state', {}, 'web')).status, 404);
  assert.equal((await f.api('/api/extensions/state')).status, 200); await assert.rejects(fs.stat(path.join(f.directory, 'ai')), { code: 'ENOENT' }); await assert.rejects(fs.stat(f.options.agentsRoot), { code: 'ENOENT' });
  assert.equal((await f.api('/api/v1/capabilities', undefined, 'agent')).value.extensions.source, '~/.agents');
  const action = { type: 'skill.create', directory: 'ai-managed', content }, plan = (await f.api('/api/extensions/prepare', { action })).value, request = { requestId: 'web-agent-replay', expectedVersion: plan.expectedVersion, planId: plan.planId, action: plan.normalizedAction };
  const applied = await f.api('/api/extensions/actions', request); assert.equal(applied.status, 200);
  assert.deepEqual((await f.api('/api/v1/extensions/actions', request, 'agent')).value, applied.value); assert.equal((await f.api('/api/v1/extensions/operations/' + request.requestId, undefined, 'agent')).value.status, 'applied');
  assert.equal((await f.api('/api/state')).value.version, 0); assert.equal((await f.api('/api/focus/state')).status, 404);
});
test('retired AI extension submissions cannot reach the independent extension service', async t => {
  const f = await fixture(t);
  const answer = await f.api('/api/ai/conversations/abcd/extension-submission', { id: 'test', action: 'retry' });
  assert.equal(answer.status, 404);
  await assert.rejects(fs.stat(f.options.agentsRoot), { code: 'ENOENT' });
  assert.equal((await f.api('/api/v1/extensions/state', undefined, 'agent')).status, 200);
  await assert.rejects(fs.stat(path.join(f.directory, 'ai')), { code: 'ENOENT' });
});

test('the shipped Skill CLI previews, writes and reads the same extension operation through the public Agent API', async t => {
  const f = await fixture(t), executable = fileURLToPath(new URL('../skills/daylight-workbench/scripts/workbench.py', import.meta.url));
  const cli = async (...args) => JSON.parse((await promisify(execFile)('python3', [executable, '--url', f.url(), '--data-dir', f.directory, ...args])).stdout);
  assert.equal((await cli('extensions-state')).skills.length, 0); await assert.rejects(fs.stat(f.options.agentsRoot), { code: 'ENOENT' });
  const actionFile = path.join(f.directory, 'action.json'); await fs.writeFile(actionFile, JSON.stringify({ type: 'skill.create', directory: 'ai-managed', content }));
  const plan = await cli('extensions-prepare', '--file', actionFile); await assert.rejects(fs.stat(f.options.agentsRoot), { code: 'ENOENT' });
  const args = ['extensions-apply', '--file', actionFile, '--expected-version', plan.expectedVersion, '--plan-id', plan.planId, '--request-id', 'skill-cli-extensions'];
  const result = await cli(...args); assert.deepEqual(await cli(...args), result);
  const skill = (await cli('extensions-state')).skills[0]; assert.equal((await cli('extension-detail', '--id', skill.id)).content, content);
  assert.equal((await cli('extension-operation', '--id', result.operationId)).status, 'applied');
  assert.ok(Array.isArray((await cli('extensions-diagnostics')).diagnostics)); assert.equal((await f.api('/api/state')).value.version, 0);
  await fs.writeFile(actionFile, JSON.stringify({ type: 'client.save', client: { id: 'client_external', name: '外部登记 CLI', command: 'localcli', root: path.join(f.directory, '.external') } }));
  const registration = await cli('extensions-prepare', '--file', actionFile);
  await assert.rejects(fs.stat(path.join(f.options.agentsRoot, 'daylight/clients.json')), { code: 'ENOENT' });
  await cli('extensions-apply', '--file', actionFile, '--expected-version', registration.expectedVersion, '--plan-id', registration.planId, '--request-id', 'external-client-registration');
  assert.equal((await cli('extension-detail', '--id', 'client_external')).skills[0].binding.state, 'not_connected');
  await assert.rejects(fs.stat(path.join(f.directory, '.external')), { code: 'ENOENT' });
});

test('Agent registration, Web refresh and stale writes agree on executable availability', async t => {
  const f = await fixture(t);
  const bin = path.join(f.directory, 'bin/localcli');
  const client = { id: 'client_test', name: 'Local CLI', command: bin, root: path.join(f.directory, 'local') };
  const action = { type: 'client.save', client };
  const preview = await f.api('/api/v1/extensions/prepare', { action }, 'agent');
  assert.equal(preview.status, 200);
  const { planId, expectedVersion, normalizedAction } = preview.value;
  const request = { requestId: 'register-local-cli', planId, expectedVersion, action: normalizedAction };
  const registered = await f.api('/api/extensions/actions', request);
  assert.equal(registered.status, 200);
  const file = path.join(f.options.agentsRoot, 'daylight/clients.json');
  const saved = await fs.readFile(file);
  const deselect = { type: 'client.select', clientId: client.id, selected: false };
  const prepared = await f.api('/api/extensions/prepare', { action: deselect });
  assert.equal(prepared.status, 200);
  await fs.chmod(bin, 0o600);
  const removed = await f.api('/api/v1/extensions/actions', {
    requestId: 'deselect-local-cli', expectedVersion: prepared.value.expectedVersion,
    planId: prepared.value.planId, action: prepared.value.normalizedAction,
  }, 'agent');
  assert.equal(removed.status, 404);
  assert.equal(removed.value.code, 'EXTENSIONS_OBJECT_MISSING');
  const refresh = await f.api('/api/extensions/refresh', {});
  assert.equal(refresh.status, 200);
  assert.ok(!refresh.value.clients.some(item => item.id === client.id));
  assert.equal((await f.api('/api/v1/extensions/objects/' + client.id, undefined, 'agent')).status, 404);
  const replay = await f.api('/api/v1/extensions/actions', request, 'agent');
  assert.deepEqual(replay, registered);
  assert.deepEqual(await fs.readFile(file), saved);
  await fs.chmod(bin, 0o700);
  const found = await f.api('/api/v1/extensions/refresh', {}, 'agent');
  assert.equal(found.status, 200);
  assert.equal(found.value.clients.find(item => item.id === client.id).selected, true);
  assert.equal((await f.api('/api/extensions/objects/' + client.id)).value.executable, bin);
  await assert.rejects(fs.stat(client.root), { code: 'ENOENT' });
});
