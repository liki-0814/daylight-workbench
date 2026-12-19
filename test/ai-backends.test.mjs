import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { AIStore } from '../ai/store.mjs';
import { createAIService } from '../ai/service.mjs';
import { createQuickAnswers } from '../ai/quick.mjs';
import { resolveRoute } from '../core/contracts.js';

const pi = { path: process.execPath, model: 'local/pi-model', effort: 'high', contextWindow: null };
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'daylight-backend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'ai'));
  return { dir, file: path.join(dir, 'ai/settings.json') };
}

test('stored defaults resolve to Pi without touching history, legacy settings, or retired credentials', async t => {
  const { dir, file } = await fixture(t);
  for (const backend of ['codex', 'qoder', 'pi']) {
    const legacy = JSON.stringify({ backend, codex: { model: 'a' }, qoder: { model: 'b' }, pi: { ...pi, accessMode: 'full' } });
    await writeFile(file, legacy);
    const store = new AIStore(dir);
    assert.deepEqual(store.settings, { backend: 'pi', pi });
    assert.equal(await readFile(file, 'utf8'), legacy);
    store.saveSettings(store.settings);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { backend: 'pi', pi });
  }
});

test('missing Pi configuration never selects a model or starts a provider', async t => {
  const { dir, file } = await fixture(t);
  let calls = 0;
  for (const old of [undefined, { backend: 'qoder', qoder: { model: 'local/paid' } }, { backend: 'codex', pi: { path: '/cli/pi', model: 'unqualified' } }]) {
    if (old) await writeFile(file, JSON.stringify(old));
    const store = new AIStore(dir);
    assert.equal(store.settings.backend, 'pi');
    assert.equal(store.settings.pi.model, '');
    const quick = createQuickAnswers({ store, providers: { pi: { run() { calls++; } } } });
    try { assert.throws(() => quick.start({ text: 'blocked' }), /选择并保存 Pi 默认模型/); }
    finally { await quick.close(); }
    if (old) assert.equal(await readFile(file, 'utf8'), JSON.stringify(old));
    else await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
  assert.equal(calls, 0);
});

test('backend detection only reports Pi and rejects a directory as an executable', async t => {
  const { dir } = await fixture(t);
  const store = new AIStore(dir);
  for (const [cli, available] of [[process.execPath, true], [dir, false], [path.join(dir, 'missing'), false]]) {
    store.saveSettings({ backend: 'pi', pi: { ...pi, path: cli } });
    const ai = await createAIService({ dataDir: dir, adapters: { pi: {}, codex: {}, qoder: {} } });
    const server = http.createServer(ai.handle);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/ai/backends');
      const { backends } = await response.json();
      assert.deepEqual(backends.map(item => item.id), ['pi']);
      assert.equal(backends[0].available, available);
      if (available) assert.equal(backends[0].path, cli);
    } finally {
      await ai.close();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    }
  }
  assert.equal(resolveRoute('/components/ai-backend.js', 'GET').file, null);
  assert.equal(resolveRoute('/core/ai-backends.js', 'GET').file, '../core/ai-backends.js');
});

test('quick answers reject per-request overrides and never dispatch an injected non-Pi backend', async () => {
  let received;
  const store = { settings: { backend: 'codex', pi } };
  const run = async args => { received = args; args.emit({ type: 'activity', text: 'Pi 将重试' }); };
  const quick = createQuickAnswers({ store, providers: { pi: { run }, codex: { run } } });
  try {
    assert.throws(() => quick.start({ text: 'blocked' }), /仅支持 Pi/);
    assert.equal(received, undefined);
    store.settings.backend = 'pi';
    assert.throws(() => quick.start({ backend: 'pi', text: 'hello' }), /设置中统一选择/);
    assert.throws(() => quick.start({ model: 'local/other', text: 'hello' }), /设置中统一选择/);
    const result = quick.start({ text: 'hello' });
    assert.equal(result.backend, 'pi');
    assert.equal(quick.get(result.id).activity, 'Pi 将重试');
    assert.deepEqual(received.config, pi);
    assert.equal(received.conversation, undefined);
    assert.deepEqual(store.settings, { backend: 'pi', pi });
  } finally { await quick.close(); }
});
