import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPiConfig, piAPIs, modelConfig } from '../cli/pi-config.js';
import { writeJson } from '../proxy/shared/store.js';
import { createWorkbench } from '../server.mjs';
import { closeWorkbench } from '../fixtures/workbench.mjs';

const extension = 'extensions/daylight-streaming-usage.js';
const speed = { tokenSpeed: { providerOverrides: { daylight: { useProviderTokens: true } } } };
async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'daylight-pi-'));
  let pi; t.after(async () => { await pi?.close(); await rm(dataDir, { recursive: true, force: true }); });
  const piDir = path.join(dataDir, 'pi');
  const models = { extra: true, providers: { other: { apiKey: 'other-private' }, daylight: { api: 'openai-completions', apiKey: 'old-private', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'old', name: 'Old', custom: 'keep' }, { id: 'a', name: 'Old A', maxTokens: 444, compat: { supportsDeveloperRole: false }, headers: { Authorization: 'model-private' } }] } } };
  const settings = { defaultProvider: 'other', defaultModel: 'old-default', defaultThinkingLevel: 'high', extensions: ['keep'] };
  await writeJson(path.join(piDir, 'models.json'), models); await writeJson(path.join(piDir, 'settings.json'), settings);
  let catalog = [{ id: 'a', name: 'A', source: 'codex', requestOutputBudget:false, pi: {'openai-completions':'Codex 通道需用 Responses，不能接收 Pi 的输出预算','anthropic-messages':'Codex 通道需用 Responses，不能接收 Pi 的输出预算'}, sourceName: 'Codex', contextWindow: 272000, isReasoning: true }, { id: 'b', name: 'B', source: 'kimi', pi: {'anthropic-messages':'此通道不能转换 Pi Messages 的缓存与思考字段，请选择 Responses 或 Chat Completions'}, sourceName: 'Kimi' }];
  let gateway = { baseUrl: 'http://127.0.0.1:4319/v1', apiKey: 'proxy-private', state: 'running' };
  const getCatalog = async () => catalog, getGateway = async () => gateway;
  const serviceOptions = { dataDir, piDir, getCatalog, getGateway, getInfo: async () => ({ installed: true, version: 'test' }), ...options };
  pi=createPiConfig(serviceOptions);
  return { dataDir, piDir, serviceOptions, pi, models, settings, setCatalog: value => { catalog = value; }, setGateway: value => { gateway = value; }, json: async name => JSON.parse(await readFile(path.join(piDir, name + '.json'), 'utf8')), text: name => readFile(path.join(piDir, name + '.json'), 'utf8') };
}
async function apply(pi, input, requestId = 'apply-one') { const state = await pi.state(input.api); return pi.apply({ ...input, expectedVersion: state.version, requestId }); }

test('Pi writes explicit input overrides and restores the catalog defaults after clearing', async t => {
  const f = await fixture(t);
  const catalog = [undefined, true, false].map(isVL => ({id:String(isVL),name:String(isVL),source:'custom:one',isVL}));
  f.setCatalog(catalog);
  for (const input of [['text','image'], ['text'], undefined]) {
    const modelOverrides = input ? Object.fromEntries(catalog.map(m => [m.id, {input}])) : {};
    await apply(f.pi, {modelOverrides}, 'input-' + (input?.length ?? 'clear'));
    const saved = (await f.json('models')).providers.daylight.models;
    assert.deepEqual(saved.map(m => m.input), input ? [input,input,input] : [['text'],['text','image'],['text']]);
  }
});

test('readable model IDs migrate the existing default and overrides without changing thinking or other providers', async t => {
  const f=await fixture(t);
  f.setCatalog([{id:'a',name:'A',source:'qoder'}]);
  await apply(f.pi,{defaultModel:'a',modelOverrides:{a:{maxTokens:1234}}},'initial');
  f.setCatalog([{id:'qwen3.8-flash',name:'Qwen3.8-Flash',aliases:['a'],source:'qoder'}]);
  const preview=await f.pi.prepare({});
  assert.equal(preview.settings.defaultModel,'qwen3.8-flash');
  await apply(f.pi,{},'rename');
  assert.deepEqual(await f.json('settings'),{...f.settings,...speed,defaultProvider:'daylight',defaultModel:'qwen3.8-flash'});
  assert.deepEqual((await f.json('models')).providers.daylight.models.map(m=>[m.id,m.maxTokens]),[['qwen3.8-flash',1234]]);
  const sync=JSON.parse(await readFile(path.join(f.dataDir,'cli/pi-sync.json')));
  assert.deepEqual(sync.modelOverrides,{'qwen3.8-flash':{maxTokens:1234}});
});

test('Pi Messages uses the SDK root base URL while OpenAI retains /v1',async t=>{
 const f=await fixture(t);f.setCatalog([{id:'native',name:'Native',source:'copilot'}]);
 await apply(f.pi,{api:'anthropic-messages'},'messages-base');assert.equal((await f.json('models')).providers.daylight.baseUrl,'http://127.0.0.1:4319');
 await apply(f.pi,{api:'openai-responses'},'responses-base');assert.equal((await f.json('models')).providers.daylight.baseUrl,'http://127.0.0.1:4319/v1');
});

test('Pi preview is read-only, shows real metadata and never exposes keys or model headers', async t => {
  const f = await fixture(t), before = await f.text('models');
  const state = await f.pi.state(), plan = await f.pi.prepare({});
  assert.equal(state.models[0].state, 'update'); assert.equal(state.models[1].state, 'new');
  assert.equal(state.pi.importedCount, 1); assert.equal(state.pi.configuredCount, 2); assert.equal(state.obsolete[0].id, 'old');
  assert(plan.changes.some(m => m.id === 'old' && m.state === 'removed'));
  assert.equal(plan.changes.find(change => change.id === extension).state, 'new');
  assert.deepEqual(plan.settings, speed);
  assert.equal(plan.config.providers.daylight.models[0].contextWindow, 272000);
  assert.equal(plan.config.providers.daylight.models[0].compat.supportsMaxOutputTokens, false);
  assert(!('contextWindow' in plan.config.providers.daylight.models[1]));
  for (const value of [state, plan]) assert(!JSON.stringify(value).includes('-private'));
  assert.equal(await f.text('models'), before);
});
test('Pi fully replaces Daylight with the complete catalog, removes stale definitions and preserves other providers/settings', async t => {
  const f = await fixture(t);
  const result = await apply(f.pi, {}), saved = await f.json('models');
  assert.equal(result.removed, 1); assert.equal(result.message, '已同步 2 个模型，移除 1 个旧模型');
  assert.equal(result.count, 2); assert.deepEqual(saved.providers.other, f.models.providers.other);
  assert.deepEqual(saved.providers.daylight.models.map(m => m.id), ['a', 'b']);
  assert.equal(saved.providers.daylight.models[0].api, 'openai-responses');
  assert.equal(saved.providers.daylight.models[0].maxTokens, undefined);
  assert.equal(saved.providers.daylight.models[0].headers, undefined);
  assert.equal(saved.providers.daylight.api, 'openai-responses');
  assert.equal(saved.providers.daylight.apiKey, 'proxy-private');
  assert.deepEqual(await f.json('settings'), { ...f.settings, ...speed });
  assert.equal((await stat(result.backupPath)).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(f.piDir, 'models.json'))).mode & 0o777, 0o600);
  assert((await f.pi.state()).models.every(m => m.state === 'connected'));
});
test('auto selects each available native Pi API and keeps Messages at the SDK root across partial sync', async t => {
  const f = await fixture(t);
  const root = 'http://127.0.0.1:4319';
  const catalog = [
    {id:'r', nativeProtocols:['messages','chat','responses']},
    {id:'c', nativeProtocols:['chat']},
    {id:'m', nativeProtocols:['chat','messages','responses'], supportsAdaptiveThinking:true},
    {id:'blocked', nativeProtocols:['responses','chat','messages'], supportsAdaptiveThinking:true,
      pi:{'anthropic-messages':'blocked', 'openai-responses':'blocked'}},
    {id:'unknown', nativeProtocols:[]},
  ].map(m=>({...m, name:m.id, source:m.id}));
  f.setCatalog(catalog);
  const state = await f.pi.state(), plan = await f.pi.prepare({api:'auto'});
  assert.equal(state.api, 'auto');
  const provider = plan.config.providers.daylight;
  assert.equal(provider.api, 'openai-responses');
  assert.equal(provider.baseUrl, root+'/v1');
  assert.deepEqual(provider.models, state.models.map(m=>m.configuration));
  assert.deepEqual(provider.models.map(m=>[m.api,m.baseUrl]), [
    ['openai-responses',undefined], ['openai-completions',undefined], ['anthropic-messages',root],
    ['openai-completions',undefined], ['openai-responses',undefined],
  ]);
  assert.equal(provider.models[2].compat.forceAdaptiveThinking,true);
  assert.equal(provider.models[1].compat.maxTokensField,'max_tokens');
  await apply(f.pi,{api:'auto',modelOverrides:{m:{maxTokens:2345}}});
  const saved = (await f.json('models')).providers.daylight.models;
  assert.deepEqual(saved, provider.models.map(m=>m.id==='m'?{...m,maxTokens:2345}:m));
  assert((await f.pi.state()).models.every(m=>m.state==='connected'));
  f.setCatalog({models:catalog.filter(m=>m.id!=='m'),failedSources:[{id:'m',name:'M'}]});
  const retained = (await f.pi.prepare({})).config.providers.daylight.models.at(-1);
  assert.equal(retained.api,'anthropic-messages');assert.equal(retained.baseUrl,root);
  await apply(f.pi,{},'partial');
  assert.deepEqual((await f.json('models')).providers.daylight.models.at(-1),saved[2]);
});
test('fixed API applies to all catalog models and survives restart for all three Pi protocols', async t => {
  const f = await fixture(t);
  f.setCatalog([{ id: 'a', name: 'A', source: 'qoder', nativeProtocols:['chat'] }, { id: 'b', name: 'B', source: 'agy', nativeProtocols:['messages'] }]);
  for (const [i, api] of piAPIs.filter(api=>api!=='auto').entries()) {
    const plan = await f.pi.prepare({ api });
    assert(plan.config.providers.daylight.models.every(m => m.api === api));
    await apply(f.pi, { api }, 'protocol-' + i);
    assert((await f.json('models')).providers.daylight.models.every(m => m.api === api));
    const restarted = createPiConfig(f.serviceOptions);
    await restarted.start();
    try { assert.equal((await restarted.state()).api,api); }
    finally { await restarted.close(); }
  }
  await assert.rejects(f.pi.state('other'), /接口无效/);
});
test('known incompatible Pi protocol combinations are blocked before any write', async t => {
  const f = await fixture(t), before = await f.text('models');
  assert((await f.pi.state('openai-completions')).models[0].unavailableReason);
  await assert.rejects(f.pi.prepare({ api: 'openai-completions' }), /Codex 通道/);
  f.setCatalog([{ id: 'b', name: 'B', source: 'kimi', pi: {'anthropic-messages':'此通道不能转换 Pi Messages 的缓存与思考字段，请选择 Responses 或 Chat Completions'} }]);
  await assert.rejects(apply(f.pi, { api: 'anthropic-messages' }), /缓存与思考/);
  f.setCatalog([{ id: 'native', name: 'Native', source: 'custom:one', nativeProtocol: 'messages' }]);
  assert.equal((await f.pi.prepare({ api: 'anthropic-messages' })).api, 'anthropic-messages');
  assert.equal(await f.text('models'), before);
});
test('default change is explicit; durable restore returns both files byte-for-byte', async t => {
  const f = await fixture(t), before = [await f.text('models'), await f.text('settings')];
  await apply(f.pi, { defaultModel: 'b' });
  assert.deepEqual(await f.json('settings'), { ...f.settings, ...speed, defaultProvider: 'daylight', defaultModel: 'b' });
  const restarted = createPiConfig(f.serviceOptions);
  assert.equal((await restarted.state()).pi.canRestore, true);
  await restarted.restore();
  assert.deepEqual([await f.text('models'), await f.text('settings')], before);
  assert.equal((await restarted.state()).pi.canRestore, false);
});
test('stale files, key changes and catalog changes reject apply; external edits reject restore', async t => {
  const f = await fixture(t), state = await f.pi.state();
  await writeJson(path.join(f.piDir, 'settings.json'), { ...f.settings, manual: true });
  await assert.rejects(f.pi.apply({ ids: ['a'], expectedVersion: state.version, requestId: 'stale-files' }), /已变化/);
  const current = await f.pi.state(); f.setGateway({ baseUrl: 'http://127.0.0.1:4319/v1', apiKey: 'rotated', state: 'running' });
  await assert.rejects(f.pi.apply({ ids: ['a'], expectedVersion: current.version, requestId: 'stale-key' }), /已变化/);
  const catalogBefore = await f.pi.state(); f.setCatalog([{ id: 'a', name: 'new', source: 'codex', requestOutputBudget:false, pi: {'openai-completions':'Codex 通道需用 Responses，不能接收 Pi 的输出预算','anthropic-messages':'Codex 通道需用 Responses，不能接收 Pi 的输出预算'} }]);
  await assert.rejects(f.pi.apply({ ids: ['a'], expectedVersion: catalogBefore.version, requestId: 'stale-catalog' }), /已变化/);
  await apply(f.pi, {});
  await writeFile(path.join(f.piDir, 'models.json'), '{broken');
  await assert.rejects(f.pi.restore(), /外部修改/); assert.equal(await f.text('models'), '{broken');
});
test('request replay is idempotent and cannot hide changed or restored files', async t => {
  const f = await fixture(t), state = await f.pi.state(), input = { expectedVersion: state.version, requestId: 'same-request' };
  await f.pi.apply(input); assert.equal((await f.pi.apply(input)).replayed, true);
  await assert.rejects(f.pi.apply({ ...input, ids: ['b'] }), /requestId/);
  await f.pi.restore(); await assert.rejects(f.pi.apply(input), /恢复或中断/);
});
test('malformed JSON, missing models and invalid defaults never overwrite user files', async t => {
  const f = await fixture(t);
  await assert.rejects(f.pi.prepare(null), error => error.status === 400);
  await assert.rejects(f.pi.apply(null), error => error.status === 400);
  await assert.rejects(f.pi.prepare({ ids: ['a'] }), /全量同步/);
  await assert.rejects(f.pi.prepare({ defaultModel: 'missing' }), /默认模型/);
  await writeFile(path.join(f.piDir, 'settings.json'), '{broken');
  await assert.rejects(f.pi.state(), /不是有效 JSON/); assert.equal(await f.text('settings'), '{broken');
});
test('failed second-file writes roll back the first file and preserve the original default', async t => {
  let failed = false;
  const f = await fixture(t, { writeText: async (file, text) => {
    if (file.endsWith('settings.json') && !failed) { failed = true; throw new Error('simulated write failure'); }
    await writeFile(file, text, { mode: 0o600 });
  } });
  const before = [await f.text('models'), await f.text('settings')];
  await assert.rejects(apply(f.pi, { defaultModel: 'a' }), /simulated/);
  assert.deepEqual([await f.text('models'), await f.text('settings')], before);
});
test('first-time import and restore preserve absent files rather than creating empty settings', async t => {
  const f = await fixture(t); await rm(f.piDir, { recursive: true });
  const result = await apply(f.pi, {});
  assert.equal(result.removed, 0); assert.equal(result.message, '已同步 2 个模型');
  assert.deepEqual(await f.json('settings'), speed);
  const file = path.join(f.piDir, extension);
  assert.equal(await readFile(file, 'utf8'), await readFile(new URL('../integrations/pi/daylight-streaming-usage.js', import.meta.url), 'utf8'));
  await f.pi.restore();
  for (const name of ['models.json', 'settings.json', extension]) await assert.rejects(readFile(path.join(f.piDir, name)), { code: 'ENOENT' });
});
test('Pi speed sync preserves other overrides and restores an existing extension byte for byte', async t => {
  const f = await fixture(t), file = path.join(f.piDir, extension);
  const settings = { ...f.settings, tokenSpeed: { enabled: true, providerOverrides: { other: { useProviderTokens: false }, daylight: { keep: 2, useProviderTokens: false } } } };
  await writeJson(path.join(f.piDir, 'settings.json'), settings);
  await mkdir(path.dirname(file)); await writeFile(file, 'previous');
  const before = await f.text('settings');
  await apply(f.pi, {});
  settings.tokenSpeed.providerOverrides.daylight.useProviderTokens = true;
  assert.deepEqual(await f.json('settings'), settings);
  assert.match(await readFile(file,'utf8'), /export default function daylightStreamingUsage/);
  const repeat = await apply(f.pi, {}, 'repeat');
  assert.equal(repeat.unchanged, true); assert.equal(repeat.message, '已是最新');
  await f.pi.restore();
  assert.equal(await f.text('settings'), before);
  assert.equal(await readFile(file,'utf8'), 'previous');
});
test('Pi extension write failure rolls back models and settings', async t => {
  const f = await fixture(t, { writeText: async (file, text) => {
    if (file.endsWith(extension)) throw new Error('extension write failed');
    await writeFile(file, text);
  } });
  const before = [await f.text('models'), await f.text('settings')];
  await assert.rejects(apply(f.pi, {}), /extension write failed/);
  assert.deepEqual([await f.text('models'), await f.text('settings')], before);
});
test('restoring a two-file backup leaves later extensions alone', async t => {
  const f = await fixture(t), file = path.join(f.piDir, extension);
  const { backupPath } = await apply(f.pi, {}), backup = JSON.parse(await readFile(backupPath));
  backup.before.pop(); backup.afterHashes.pop();
  await writeJson(backupPath, backup);
  await writeFile(file, 'external');
  assert.equal((await f.pi.state()).pi.canRestore, true);
  await f.pi.restore();
  assert.deepEqual(await f.json('models'), f.models);
  assert.deepEqual(await f.json('settings'), f.settings);
  assert.equal(await readFile(file, 'utf8'), 'external');
});
test('interrupted write and failed rollback remain recoverable after a service restart', async t => {
  let writes = 0;
  const f = await fixture(t, { writeText: async (file, text) => {
    if (++writes > 1) throw new Error('simulated unavailable disk');
    await writeFile(file, text, { mode: 0o600 });
  } });
  const before = [await f.text('models'), await f.text('settings')];
  await assert.rejects(apply(f.pi, { defaultModel: 'a' }), /写入未完成/);
  const restarted = createPiConfig({ ...f.serviceOptions, writeText: undefined });
  const state = await restarted.state();
  assert.equal(state.pending, true); assert.equal(state.pi.canRestore, true);
  await assert.rejects(restarted.prepare({ ids: ['b'] }), /写入中断/);
  await restarted.restore();
  assert.deepEqual([await f.text('models'), await f.text('settings')], before);
});
test('removed default is cleared without changing thinking, while a surviving default is kept', async t => {
  const f = await fixture(t);
  await writeJson(path.join(f.piDir, 'settings.json'), { ...f.settings, defaultProvider: 'daylight', defaultModel: 'old' });
  const plan = await f.pi.prepare({}); assert.equal(plan.settings.defaultModel, null);
  await apply(f.pi, {});
  const settings = await f.json('settings'); assert.equal(settings.defaultModel, undefined); assert.equal(settings.defaultProvider, undefined); assert.equal(settings.defaultThinkingLevel, 'high');
  await writeJson(path.join(f.piDir, 'settings.json'), { ...settings, defaultProvider: 'daylight', defaultModel: 'a' });
  const before = await f.text('settings'); await apply(f.pi, {}, 'keep-default'); assert.equal(await f.text('settings'), before);
});
test('automatic switch is durable, syncs additions/removals and metadata, and restore turns it off', async t => {
  const f = await fixture(t); await f.pi.start(); t.after(() => f.pi.close());
  const state = await f.pi.state();
  await f.pi.automatic({ enabled: true, expectedVersion: state.version, requestId: 'enable-auto' });
  assert.equal((await f.pi.state()).automatic.enabled, true);
  f.setCatalog([{ id: 'b', name: 'New B', source: 'kimi', pi: {'anthropic-messages':'此通道不能转换 Pi Messages 的缓存与思考字段，请选择 Responses 或 Chat Completions'}, contextWindow: 10000 }, { id: 'new', name: 'New', source: 'qoder' }]);
  assert.equal((await f.pi.autoSync()).ok, true);
  const saved = (await f.json('models')).providers.daylight;
  assert.deepEqual(saved.models.map(m => m.id), ['b', 'new']); assert.equal(saved.models[0].contextWindow, 10000);
  assert(saved.models.every(m => m.api === 'openai-responses'));
  await f.pi.close();
  const restarted = createPiConfig(f.serviceOptions); await restarted.start(); t.after(() => restarted.close());
  assert.equal((await restarted.state()).automatic.enabled, true);
  await restarted.restore(); assert.equal((await restarted.state()).automatic.enabled, false);
  assert.deepEqual((await f.json('models')).providers.daylight.models.map(m => m.id), ['a', 'b']);
  f.setCatalog([]); assert.equal((await restarted.autoSync()).skipped, true);
});
test('upgrading automatic Pi sync requires manual confirmation for a custom extension only', async t => {
  const bundled = await readFile(new URL('../integrations/pi/daylight-streaming-usage.js', import.meta.url), 'utf8');
  for (const existing of ['custom-private', null, bundled]) {
    const f = await fixture(t), file = path.join(f.piDir, extension);
    await apply(f.pi, {});
    const syncFile = path.join(f.dataDir, 'cli/pi-sync.json'), legacy = JSON.parse(await readFile(syncFile));
    delete legacy.lastExtensionHash;
    await writeJson(syncFile, { ...legacy, enabled: true });
    await writeJson(path.join(f.piDir, 'settings.json'), f.settings);
    if (existing === null) await rm(file);
    else await writeFile(file, existing);
    const restarted = createPiConfig(f.serviceOptions);
    try {
      await restarted.start();
      const result = await restarted.autoSync();
      if (existing === 'custom-private') {
        assert.equal(result.ok, false);
        assert.match((await restarted.state()).automatic.error, /速度扩展.*暂停.*手动/);
        const plan = await restarted.prepare({});
        const change = plan.changes.find(row => row.id === extension);
        assert.equal(change.state, 'update');
        assert.match(change.name, /替换/);
        assert.doesNotMatch(JSON.stringify(plan), /custom-private/);
        assert.equal(await readFile(file, 'utf8'), existing);
        assert.deepEqual(await f.json('settings'), f.settings);
        await apply(restarted, {}, 'confirm-replace');
      } else assert.equal(result.ok, true);
      assert.equal((await restarted.state()).automatic.error, '');
      assert.equal(await readFile(file, 'utf8'), bundled);
      assert.deepEqual(await f.json('settings'), { ...f.settings, ...speed });
      assert.equal((await restarted.prepare({})).changes.find(row => row.id === extension).state, 'connected');
      assert.ok(JSON.parse(await readFile(syncFile)).lastExtensionHash);
      if (existing === 'custom-private') {
        await restarted.restore();
        assert.equal(await readFile(file, 'utf8'), existing);
      }
    } finally { await restarted.close(); }
  }
});
test('external extension edits pause Pi automatic sync and prevent stale restore', async t => {
  const f = await fixture(t), file = path.join(f.piDir, extension);
  await f.pi.automatic({ enabled:true, expectedVersion:(await f.pi.state()).version, requestId:'enable' });
  await writeFile(file, 'manual edit');
  assert.equal((await f.pi.autoSync()).ok, false);
  assert.equal((await f.pi.state()).pi.canRestore, false);
  await assert.rejects(f.pi.restore(), /外部修改/);
  assert.equal(await readFile(file,'utf8'), 'manual edit');
});
test('automatic sync retains failed-source models and still stops on external Pi edits', async t => {
  const f = await fixture(t); await f.pi.start(); t.after(() => f.pi.close());
  await f.pi.automatic({ enabled: true, expectedVersion: (await f.pi.state()).version, requestId: 'enable-auto' });
  const before = await f.text('models');
  f.setCatalog({ models: [{ id: 'a', name: 'A', source: 'codex', requestOutputBudget:false, pi: {'openai-completions':'Codex 通道需用 Responses，不能接收 Pi 的输出预算','anthropic-messages':'Codex 通道需用 Responses，不能接收 Pi 的输出预算'} }], failedSources: [{ id: 'kimi', name: 'Kimi' }] });
  assert.equal((await f.pi.autoSync()).ok, true); assert.deepEqual((await f.json('models')).providers.daylight.models.find(m=>m.id==='b'),JSON.parse(before).providers.daylight.models.find(m=>m.id==='b'));
  assert.equal((await apply(f.pi, {}, 'unavailable')).retained,1);
  f.setCatalog([{ id: 'a', name: 'A', source: 'codex', requestOutputBudget:false, pi: {'openai-completions':'Codex 通道需用 Responses，不能接收 Pi 的输出预算','anthropic-messages':'Codex 通道需用 Responses，不能接收 Pi 的输出预算'} }]);
  await writeJson(path.join(f.piDir, 'models.json'), { ...await f.json('models'), manual: true });
  const edited = await f.text('models'); assert.match((await f.pi.autoSync()).error, /外部修改/); assert.equal(await f.text('models'), edited);
  await apply(f.pi, {}, 'manual-resume'); assert.equal((await f.pi.state()).automatic.error, '');
  assert.equal((await f.pi.autoSync()).ok, true);
  await f.pi.automatic({ enabled: false }); f.setCatalog([]); assert.equal((await f.pi.autoSync()).skipped, true);
});
test('a failed source keeps its models while healthy additions, metadata and prices continue syncing',async t=>{
 const f=await fixture(t);await f.pi.start();t.after(()=>f.pi.close());
 const cost={input:4,output:12,cacheRead:1,cacheWrite:4,tiers:[{inputTokensAbove:200000,input:6,output:18,cacheRead:1.5,cacheWrite:6}]};
 const grok={id:'a',name:'Grok',source:'grok',contextWindow:256000,cost,priceInfo:{complete:true,basis:'llm-pricing'}};
 f.setCatalog([grok,{id:'b',name:'B',source:'kimi'}]);
 await f.pi.automatic({enabled:true,expectedVersion:(await f.pi.state()).version,requestId:'prices-auto',modelOverrides:{a:{maxTokens:999},b:{contextWindow:1234}}});
 const before=await f.json('models'),settings=await f.text('settings'),syncPath=path.join(f.dataDir,'cli/pi-sync.json'),sync=JSON.parse(await readFile(syncPath,'utf8'));
 const changed={...grok,name:'Changed name',contextWindow:512000,cost:{...cost,output:15,tiers:[{...cost.tiers[0],input:8,cacheWrite:8}]}};
 f.setCatalog({models:[changed,{...changed,id:'new'},{id:'incomplete',source:'grok',cost:{input:1},priceInfo:{complete:false,basis:'llm-pricing'}}],failedSources:[{id:'kimi',name:'Kimi'}]});
 const result=await f.pi.autoSync();assert.equal(result.ok,true);assert.equal(result.partial,true);assert.equal(result.retained,1);assert.equal(result.count,4);
 const saved=(await f.json('models')).providers.daylight.models;assert.deepEqual(saved.map(m=>m.id),['a','new','incomplete','b']);assert.equal(saved[0].contextWindow,512000);assert.deepEqual(saved[0].cost,changed.cost);assert.deepEqual(saved[3],before.providers.daylight.models.find(m=>m.id==='b'));assert.equal(await f.text('settings'),settings);
 const afterSync=JSON.parse(await readFile(syncPath,'utf8'));assert.deepEqual(afterSync.modelOverrides,sync.modelOverrides);assert.match(afterSync.warning,/目录读取失败/);assert.equal(afterSync.error,'');
 assert.ok(result.message.includes(afterSync.warning));
 const partial=await apply(f.pi,{},'partial-manual');
 assert.equal(partial.unchanged,true);assert.equal(partial.message,afterSync.warning);
 assert.equal((await f.pi.autoSync()).unchanged,true);
 await f.pi.restore();assert.deepEqual(await f.json('models'),before);assert.equal(await f.text('settings'),settings);
});

test('a successfully read empty catalog clears only Daylight, with backup and exact recovery', async t => {
  const f = await fixture(t), before = await f.text('models'); f.setCatalog([]);
  assert.equal((await apply(f.pi, {})).count, 0); assert.deepEqual((await f.json('models')).providers.daylight.models, []);
  assert.deepEqual((await f.json('models')).providers.other, f.models.providers.other);
  await f.pi.restore(); assert.equal(await f.text('models'), before);
});

test('a hidden model is removed even during a catalog failure and recovers its personal settings when shown', async t => {
  const f=await fixture(t);
  await apply(f.pi,{defaultModel:'b',modelOverrides:{b:{maxTokens:1234}}});
  f.setCatalog({models:[],modelSources:{a:['codex']},failedSources:[{id:'codex',name:'Codex'}]});
  const state=await f.pi.state();assert.deepEqual(state.obsolete.map(m=>m.id),['b']);
  await apply(f.pi,{},'hide');assert.deepEqual((await f.json('models')).providers.daylight.models.map(m=>m.id),['a']);
  assert.equal((await f.json('settings')).defaultModel,undefined);
  await f.pi.configuration({expectedVersion:(await f.pi.state()).version,modelOverrides:{}});
  f.setCatalog([{id:'b',name:'B',source:'kimi'}]);await apply(f.pi,{},'show');
  assert.equal((await f.json('models')).providers.daylight.models[0].maxTokens,1234);
});

test('a source change during an automatic sync is applied before the change request completes', async t => {
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let models=[{id:'first',source:'qoder'}],slow=false;
  const f=await fixture(t,{getCatalog:async()=>{const snapshot=models;if(slow){slow=false;started.resolve();await release.promise;}return snapshot;}});
  await f.pi.automatic({enabled:true,requestId:'start',expectedVersion:(await f.pi.state()).version});
  slow=true;const pending=f.pi.autoSync();await started.promise;
  models=[];const changed=f.pi.autoSync();release.resolve();await Promise.all([pending,changed]);
  assert.deepEqual((await f.json('models')).providers.daylight.models,[]);
});
test('never configured sources do not block first setup; previously managed sources cannot disappear on a failed refresh after restart', async t => {
  const f = await fixture(t);
  await writeJson(path.join(f.piDir, 'models.json'), { ...f.models, providers: { other: f.models.providers.other } });
  const models = [{ id: 'a', name: 'A', source: 'codex', requestOutputBudget:false, pi: {'openai-completions':'Codex 通道需用 Responses，不能接收 Pi 的输出预算','anthropic-messages':'Codex 通道需用 Responses，不能接收 Pi 的输出预算'} }];
  f.setCatalog({ models, failedSources: [{ id: 'agy', name: 'AGY', unconfigured: true }] });
  await apply(f.pi, {});
  assert.equal((await f.pi.state()).catalogError, '');
  const before = await f.text('models');
  const restarted = createPiConfig(f.serviceOptions); await restarted.start(); t.after(() => restarted.close());
  f.setCatalog({ models: [], failedSources: [{ id: 'codex', name: 'Codex', unconfigured: true }] });
  assert.equal((await apply(restarted, {}, 'failed-after-restart')).retained,1);
  assert.equal(await f.text('models'), before);
});
test('the automatic timer updates the complete model set without an HTTP request', async t => {
  const f = await fixture(t, { syncIntervalMs: 20 }); await f.pi.start(); t.after(() => f.pi.close());
  await f.pi.automatic({ enabled: true, expectedVersion: (await f.pi.state()).version, requestId: 'timer-enable' });
  f.setCatalog([{ id: 'timer', name: 'Timer', source: 'qoder' }]);
  for (let i = 0; i < 40; i++) {
    if ((await f.json('models')).providers.daylight.models[0].id === 'timer') return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('automatic timer did not sync the catalog');
});
test('authenticated Node HTTP endpoints expose Pi state and execute only in the injected test directory', async t => {
  const f = await fixture(t), models = [{ id: 'test', enabled: true, displayName: 'Test', provider: 'qoder', contextWindow: 1000 },
    { id:'override', enabled:true, provider:'qoder', nativeProtocols:['messages'] }];
  const provider = { listModels: async () => models, cache: {}, credits: async () => ({}) };
  const server = await createWorkbench({ dataDir: f.dataDir, proxyOptions: { provider, includeGateway: false, includeAgy: false, includeGrok: false, piOptions: { piDir: f.piDir, getInfo: async () => ({ installed: true, version: 'test' }) } } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeWorkbench(server));
  const base = 'http://127.0.0.1:' + server.address().port, token = (await (await fetch(base + '/api/state')).json()).token;
  const call = (route, body, headers = {}) => fetch(base + '/api/cli/pi/' + route, { method: body ? 'POST' : 'GET', headers: { 'x-workbench-token': token, 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await fetch(base + '/api/cli/pi/state')).status, 403);
  assert.equal((await call('state', undefined, { Origin: 'https://example.com' })).status, 403);
  const state = await (await call('state')).json();
  assert.deepEqual(Object.fromEntries(state.models.map(m=>[m.id,m.nativeProtocols])),{test:['chat'],override:['messages']});
  const result = await call('apply', { ids: ['test','override'], requestId: 'http-test', expectedVersion: state.version });
  assert.equal(result.status, 200);
  assert.deepEqual(Object.fromEntries((await f.json('models')).providers.daylight.models.map(m=>[m.id,m.api])),{test:'openai-completions',override:'anthropic-messages'});
  assert.equal((await call('restore', {})).status, 200);
});

test('Pi writes declared thinking levels and configured output capacity', () => {
  const m=modelConfig({id:'m',name:'M',source:'qoder',isReasoning:true,reasoningEfforts:['low','high','ultra'],maxOutputTokens:32000});
  assert.equal(m.maxTokens,32000);
  assert.deepEqual(m.thinkingLevelMap,{off:null,minimal:null,low:'low',medium:null,high:'high',xhigh:null,max:'ultra'});
});
test('manual Pi capacity and thinking maps persist before sync, across restart, refresh and automatic sync', async t => {
  const f=await fixture(t);
  const overrides={a:{contextWindow:1000000,maxTokens:100000,reasoning:true,input:['text','image'],thinkingLevelMap:{high:'high',max:'high',off:null}}};
  const before=await f.text('models');
  await f.pi.configuration({expectedVersion:(await f.pi.state()).version,modelOverrides:overrides});
  assert.equal(await f.text('models'),before);
  const restarted=createPiConfig(f.serviceOptions);await restarted.start();t.after(()=>restarted.close());
  assert.deepEqual((await restarted.state()).models[0].overrides,overrides.a);
  await apply(restarted,{},'with-custom');
  let m=(await f.json('models')).providers.daylight.models[0];assert.equal(m.maxTokens,100000);assert.equal(m.contextWindow,272000);assert.equal(m.thinkingLevelMap.max,'high');
  const state=await restarted.state();await restarted.automatic({enabled:true,expectedVersion:state.version,requestId:'enable-custom'});
  f.setCatalog([{id:'a',name:'Changed A',source:'codex',contextWindow:200000,maxOutputTokens:16000}]);
  await restarted.autoSync();m=(await f.json('models')).providers.daylight.models[0];assert.equal(m.contextWindow,200000);assert.equal(m.maxTokens,16000);
  await restarted.configuration({expectedVersion:(await restarted.state()).version,modelOverrides:{}});
  await apply(restarted,{},'reset-custom');m=(await f.json('models')).providers.daylight.models[0];assert.equal(m.contextWindow,200000);assert.equal(m.maxTokens,16000);
  await restarted.close();
});
test('invalid Pi personal settings fail before changing files', async t => {
 const f=await fixture(t), version=(await f.pi.state()).version;
 for(const fields of [{maxTokens:0},{contextWindow:1.5},{thinkingLevelMap:{wrong:'high'}},{thinkingLevelMap:{high:42}},{input:['audio']}])await assert.rejects(f.pi.configuration({expectedVersion:version,modelOverrides:{a:fields}}));
 await assert.rejects(f.pi.configuration({expectedVersion:'stale',modelOverrides:{}}),e=>e.status===409);
});

test('ordinary Pi reads do not queue behind an explicit slow catalog refresh', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const models = [{ id: 'a', name: 'A', source: 'qoder' }];
  const f = await fixture(t, { getCatalog: async force => {
    if (force) { started.resolve(); await gate.promise; }
    return models;
  } });
  const refresh = f.pi.state(undefined, true); await started.promise;
  try {
    const state = await f.pi.state(); assert.equal(state.models[0].id, 'a');
  } finally { gate.resolve(); await refresh; }
});

test('automatic Pi sync reads the shared catalog without force and leaves unchanged files/receipts untouched', async t => {
  const flags = [], catalog = [{ id: 'a', name: 'A', source: 'qoder' }];
  const f = await fixture(t, { getCatalog: async force => { flags.push(force); return catalog; } });
  await f.pi.start();
  await f.pi.automatic({ enabled: true, expectedVersion: (await f.pi.state()).version, requestId: 'cached-auto' });
  const before = await f.text('models'), syncFile = path.join(f.dataDir, 'cli/pi-sync.json');
  const receipt = await readFile(syncFile, 'utf8'), lastSyncedAt = (await f.pi.state()).automatic.lastSyncedAt;
  for (let i = 0; i < 3; i++) assert.equal((await f.pi.autoSync()).unchanged, true);
  assert(flags.every(force => force === false));
  assert.equal(await f.text('models'), before); assert.equal(await readFile(syncFile, 'utf8'), receipt);
  assert.equal((await f.pi.state()).automatic.lastSyncedAt, lastSyncedAt);
});

test('Kimi thinking-only restriction preserves its declared effort mappings', () => {
  const configured = modelConfig({ id: 'kimi/k3', name: 'K3', source: 'kimi', pi: {'anthropic-messages':'此通道不能转换 Pi Messages 的缓存与思考字段，请选择 Responses 或 Chat Completions'}, isReasoning: true, reasoningEfforts: ['low', 'high', 'max'], thinkingLevelMap: { off: null } });
  assert.deepEqual(configured.thinkingLevelMap, { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' });
});

test('partial sync preserves legacy unknown models, defaults and private headers without exposing them',async t=>{
 const f=await fixture(t);f.setCatalog([{id:'a',name:'A',source:'qoder'}]);await apply(f.pi,{});
 const saved=await f.json('models');saved.providers.daylight.models.push({id:'legacy',name:'Legacy',headers:{Authorization:'private-retained'},apiKey:'private-retained'});await writeJson(path.join(f.piDir,'models.json'),saved);
 await writeJson(path.join(f.piDir,'settings.json'),{...f.settings,...speed,defaultProvider:'daylight',defaultModel:'legacy'});
 const before=await f.text('settings');f.setCatalog({models:[{id:'a',name:'New A',source:'qoder'},{id:'new',name:'New',source:'grok'}],failedSources:[{id:'agy',name:'AGY'}]});
 const state=await f.pi.state(),plan=await f.pi.prepare({});assert.equal(state.catalogError,'');assert.match(state.catalogWarning,/AGY/);assert.equal(state.models.find(m=>m.id==='legacy').state,'retained');assert(!JSON.stringify([state,plan]).includes('private-retained'));
 await apply(f.pi,{},'partial-legacy');assert.deepEqual((await f.json('models')).providers.daylight.models.find(m=>m.id==='legacy'),saved.providers.daylight.models[1]);assert.equal(await f.text('settings'),before);
 await assert.rejects(f.pi.prepare({api:'anthropic-messages'}),/等待来源恢复/);
 f.setCatalog([{id:'a',name:'A',source:'qoder'}]);await apply(f.pi,{},'recovered');assert.equal((await f.json('models')).providers.daylight.models.some(m=>m.id==='legacy'),false);
});
test('partial sync removes confirmed healthy stale models but keeps failed and shared-source rows across restart',async t=>{
 const f=await fixture(t);f.setCatalog({models:[{id:'a',source:'qoder'},{id:'b',source:'agy'},{id:'shared',source:'qoder'}],modelSources:{a:['qoder'],b:['agy'],shared:['qoder','agy']}});await f.pi.start();await apply(f.pi,{});
 const restarted=createPiConfig(f.serviceOptions);await restarted.start();t.after(()=>restarted.close());
 f.setCatalog({models:[{id:'new',source:'grok'}],failedSources:[{id:'agy',name:'AGY'}]});const state=await restarted.state();assert.deepEqual(state.obsolete.map(m=>m.id),['a']);assert.deepEqual(state.models.filter(m=>m.retained).map(m=>m.id),['b','shared']);
 await apply(restarted,{},'partial-shared');assert.deepEqual((await f.json('models')).providers.daylight.models.map(m=>m.id),['new','b','shared']);
});

test('Pi uses catalog-declared adaptive thinking with the extended context ceiling',async()=>{
 const {modelConfig}=await import('../cli/pi-config.js');
 const input={id:'future-claude',name:'Future Claude',contextWindow:1000000,maxOutputTokens:128000,isReasoning:true,supportsAdaptiveThinking:true,reasoningEfforts:['low','high','max']};
 const native=modelConfig(input,{},'anthropic-messages');
 assert.equal(native.contextWindow,1000000);assert.equal(native.compat.forceAdaptiveThinking,true);assert.equal(native.thinkingLevelMap.high,'high');
 assert.equal(modelConfig({...input,supportsAdaptiveThinking:false},native,'anthropic-messages').compat.forceAdaptiveThinking,false);
 assert.equal(modelConfig(input,{},'openai-responses').compat.forceAdaptiveThinking,undefined);
});
