import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAIService, validateSettings } from '../ai/service.mjs';

const settings = { backend: 'pi', pi: { path: '', model: 'local/test-model', effort: 'low' } };
async function fixture(t, adapter) {
  const dir = await mkdtemp(path.join(tmpdir(), 'daylight-quick-http-'));
  const root = path.join(dir, 'ai');
  await mkdir(path.join(root, 'conversations'), { recursive: true });
  await writeFile(path.join(root, 'conversations/abc.json'), '{broken-history');
  let ai, server;
  async function boot() {
    ai = await createAIService({ dataDir: dir, adapters: { pi: adapter, codex: adapter, qoder: adapter } });
    server = http.createServer(ai.handle);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  }
  async function stop() {
    await ai.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  async function api(route, data, method = data === undefined ? 'GET' : 'POST') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/ai/' + route, { method, body: JSON.stringify(data) });
    return { status: response.status, value: await response.json() };
  }
  await boot();
  t.after(async () => { if (server.listening) await stop(); await rm(dir, { recursive: true, force: true }); });
  return { root, api, boot, stop };
}

test('retired routes and wrong methods cannot create, resume or delete history, write settings or run a provider', async t => {
  let calls = 0;
  const count = () => { calls++; };
  const { api, root } = await fixture(t, { discover: count, run: count });
  for (const route of ['state', 'actions', 'conversations', 'conversations/abc', ...['message', 'answer', 'cancel', 'model', 'scope', 'extension-submission', 'focus-submission'].map(op => 'conversations/abc/' + op)]) {
    assert.equal((await api(route)).status, 404);
    assert.equal((await api(route, { text: 'question', action: { type: 'ai.conversation.delete', id: 'abc' } })).status, 404);
  }
  assert.equal((await api('settings', settings, 'PUT')).status, 404);
  assert.equal((await api('discover')).status, 404);
  assert.equal((await api('quick')).status, 404);
  assert.equal((await api('backends', {})).status, 404);
  assert.deepEqual(await readdir(root), ['conversations']);
  assert.equal((await api('settings', settings)).status, 200);
  for (const data of [null, [], { text: 'hello', sessionId: 'abc' }, { text: 'hello', skills: [] }, { text: 'hello', accessMode: 'full' }]) {
    assert.equal((await api('quick', data)).status, 400);
  }
  assert.equal(calls, 0);
  assert.equal(await readFile(path.join(root, 'conversations/abc.json'), 'utf8'), '{broken-history');
});

test('Pi settings reject executable injection, unqualified models and unsupported controls', () => {
  for (const invalid of [{ path: 'pi; rm' }, { model: 'auto' }, { model: 'provider/' }, { model: '/id' },
    { contextWindow: 1000 }, { maxOutputTokens: 100 }, { effort: 'ultra' }, { accessMode: 'full' }]) {
    assert.throws(() => validateSettings({ ...settings, pi: { ...settings.pi, ...invalid } }), { status: 400 });
  }
  assert.equal(validateSettings(settings).pi.contextWindow, null);
});

test('retired backend requests cannot select, discover, execute, or overwrite a saved Pi model', async t => {
  let calls = 0;
  const count = () => { calls++; };
  const { api, root } = await fixture(t, { discover: count, run: count });
  assert.equal((await api('settings', settings)).status, 200);
  const original = await readFile(path.join(root, 'settings.json'), 'utf8');
  for (const backend of ['codex', 'qoder', 'other']) {
    assert.equal((await api('settings', { ...settings, backend })).status, 400);
    assert.equal((await api('settings', { ...settings, [backend]: { model: 'other' } })).status, 400);
    assert.equal((await api('discover', { backend, path: '/fake/cli' })).status, 400);
    assert.equal((await api('quick', { backend, text: 'blocked' })).status, 400);
  }
  assert.equal(calls, 0);
  assert.equal(await readFile(path.join(root, 'settings.json'), 'utf8'), original);
});

test('model-only discovery coalesces requests, persists across restarts, refreshes aliases and isolates paths', async t => {
  const directories = [];
  const f = await fixture(t, { discover: async (config, cwd) => {
    directories.push(cwd);
    return { path: config.path || '/cli/pi', models: [{ id: 'local/model-' + directories.length, efforts: ['high'], private: 'hidden' }], skills: [{ path: '/private' }] };
  } });
  const detect = (options = {}) => f.api('discover', { backend: 'pi', ...options });
  for (const value of ['relative', '/a\nb', '/bad\0path', true, {}]) assert.equal((await detect({ path: value })).status, 400);
  const [a, b] = await Promise.all([detect(), detect()]);
  assert.equal(a.status, 200);
  assert.deepEqual(a, b);
  assert.equal(a.value.skills, undefined);
  assert.equal(a.value.models[0].private, undefined);
  assert.equal(directories.length, 1);
  await f.stop();
  await f.boot();
  assert.deepEqual(await detect(), a);
  assert.equal(directories.length, 1);
  const forced = await detect({ path: '/cli/pi', force: true });
  assert.equal(forced.value.models[0].id, 'local/model-2');
  assert.deepEqual(await detect(), forced);
  await detect({ path: '/cli/other' });
  assert.equal(directories.length, 3);
  assert(directories.every(cwd => !existsSync(cwd)));
  assert.deepEqual(await readdir(f.root), ['catalogs.json', 'conversations']);
  assert(!/hidden|private/.test(await readFile(path.join(f.root, 'catalogs.json'), 'utf8')));
});

test('legacy catalogs refresh once, failed discovery is retryable and never exposes raw CLI errors', async t => {
  let count = 0;
  const f = await fixture(t, { discover: async () => {
    if (++count === 1) throw new Error('secret from CLI');
    return { path: '/cli/pi', models: [{ id: 'local/new' }] };
  } });
  const detect = () => f.api('discover', { backend: 'pi' });
  const file = path.join(f.root, 'catalogs.json');
  const old = JSON.stringify({ '["qoder",""]': { models: [{ id: 'old' }] } });
  await writeFile(file, old);
  const first = await detect();
  assert.equal(first.status, 502);
  assert(!JSON.stringify(first).includes('secret'));
  assert.equal(await readFile(file, 'utf8'), old);
  assert.equal((await detect()).value.models[0].id, 'local/new');
  assert.equal((await detect()).value.models[0].id, 'local/new');
  assert.equal(count, 2);
});

test('closing cancels in-flight discovery and removes temporary files without caching a late response', async t => {
  const entered = Promise.withResolvers();
  const f = await fixture(t, { discover: async (config, cwd, signal) => {
    entered.resolve(cwd);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { path: '/cli/pi', models: [{ id: 'local/late' }] };
  } });
  const pending = f.api('discover', { backend: 'pi' });
  const cwd = await entered.promise;
  await f.stop();
  assert.equal((await pending).status, 503);
  assert(!existsSync(cwd));
  assert.deepEqual(await readdir(f.root), ['conversations']);
});
