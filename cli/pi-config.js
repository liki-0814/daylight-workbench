import {piModelCost} from '../core/model-metadata.js';
// 静态依赖让原生打包保留扩展，写入 Pi 时直接复制完整源码。
import './pi/daylight-streaming-usage.js';
import os from 'node:os';
import path from 'node:path';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { constants, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { readJson, writeJson, serial } from '../proxy/shared/store.js';
import { operationError } from '../proxy/shared/operation-error.js';

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';
const positive = value => Number.isSafeInteger(value) && value > 0;
const filenames = ['models.json', 'settings.json', 'extensions/daylight-streaming-usage.js'];
const streamingUsage = readFileSync(new URL('./pi/daylight-streaming-usage.js', import.meta.url), 'utf8');
const restorable = (backup, latest, files) => backup.before.every((before, i) =>
  hash(files[i]) === backup.afterHashes[i] || latest.phase === 'pending' && files[i] === before);
const matchesModel = (model, id) => model.id === id || model.aliases?.includes(id);
const savedOverride = (model, overrides = {}) => overrides[model.id] ?? (model.aliases || []).map(id=>overrides[id]).find(value=>value !== undefined);
const nativeAPIs = { responses: 'openai-responses', chat: 'openai-completions', messages: 'anthropic-messages' };
export const piAPIs = ['auto', ...Object.values(nativeAPIs)];
function unavailableReason(model, api) {
  return typeof model.pi?.[api] === 'string' ? model.pi[api] : '';
}
function preferredAPI(model) {
  const order = model.supportsAdaptiveThinking ? ['messages', 'responses', 'chat'] : ['responses', 'chat', 'messages'];
  const protocol = order.find(p => model.nativeProtocols?.includes(p) && !unavailableReason(model, nativeAPIs[p]));
  return nativeAPIs[protocol] ?? nativeAPIs.responses;
}
const messagesRoot = baseUrl => baseUrl.replace(/\/v1\/?$/, '');

async function piInfo() {
  const candidates = [...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map(p => path.join(p, 'pi')), path.join(os.homedir(), '.npm-global/bin/pi'), '/opt/homebrew/bin/pi', '/usr/local/bin/pi'];
  for (const file of [...new Set(candidates)]) {
    try {
      await access(file, constants.X_OK);
      const { stdout } = await promisify(execFile)(file, ['--version'], { timeout: 3000, maxBuffer: 4096, env: { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '') } });
      return { installed: true, version: stdout.trim(), binary: file };
    } catch {}
  }
  return { installed: false, version: '' };
}

async function atomicText(file, text) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  if (text === null) { await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; }); return; }
  const temp = file + '.' + randomUUID() + '.tmp';
  try { await writeFile(temp, text, { mode: 0o600, flag: 'wx' }); await rename(temp, file); }
  finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

const thinkingLevels = ['off','minimal','low','medium','high','xhigh','max'];
function validateOverrides(value, models) {
  if (!object(value)) fail('Pi 个性化配置需为对象');
  const result = {};
  for (const [id, fields] of Object.entries(value)) {
    if (!models.some(m=>m.id===id) || !object(fields)) fail('Pi 个性化配置包含未知模型');
    const next = {};
    for (const [key, v] of Object.entries(fields)) {
      if (['contextWindow','maxTokens'].includes(key)) { if (!positive(v)) fail('Token 参数需为正整数'); next[key]=v; }
      else if (key==='reasoning') { if(typeof v!=='boolean') fail('思考能力需为布尔值'); next[key]=v; }
      else if (key==='cost') {const cost=piModelCost(v);if(!cost)fail('价表需包含完整的四项非负价格及有效分档');next.cost=cost;}
      else if (key==='input') { if(!Array.isArray(v)||!v.includes('text')||v.some(x=>!['text','image'].includes(x))||new Set(v).size!==v.length) fail('输入类型无效'); next[key]=v; }
      else if (key==='thinkingLevelMap') {
        if(!object(v)) fail('思考档位映射无效'); next[key]={};
        for(const [level, mapped] of Object.entries(v)) { if(!thinkingLevels.includes(level)||mapped!==null&&(typeof mapped!=='string'||!mapped.trim()||mapped.length>100)) fail('思考档位映射无效'); next[key][level]=mapped; }
      } else fail('未知 Pi 个性化配置字段');
    }
    result[id]=next;
  }
  return result;
}

function keepInactiveOverrides(previous, models, active) {
  const inactive = { ...previous };
  for (const model of models) {
    delete inactive[model.id];
    for (const alias of model.aliases || []) delete inactive[alias];
  }
  return { ...inactive, ...active };
}

export function modelConfig(model, previous = {}, mode = 'auto', override = {}, baseUrl) {
  const api = mode === 'auto' ? preferredAPI(model) : mode;
  const next = { ...previous, id: model.id, name: model.name, api };
  if (mode === 'auto' && api === 'anthropic-messages' && baseUrl) next.baseUrl = messagesRoot(baseUrl);
  else delete next.baseUrl;
  const cost=piModelCost(model.cost);if(cost)next.cost=cost;
  if (positive(model.contextWindow)) next.contextWindow = model.contextWindow;
  if (positive(model.maxOutputTokens)) next.maxTokens = model.maxOutputTokens;
  if (typeof model.isReasoning === 'boolean') next.reasoning = model.isReasoning;
  else if(model.reasoningEfforts?.some(level=>!['off','none'].includes(level)))next.reasoning=true;
  if (model.reasoningEfforts?.length || model.reasoningEffortsProvided) {
    next.thinkingLevelMap = Object.fromEntries(thinkingLevels.map(level=>[level, model.reasoningEfforts.includes(level) ? level : level==='off' && model.reasoningEfforts.includes('none') ? 'none' : level==='max' && model.reasoningEfforts.includes('ultra') ? 'ultra' : null]));
  }
  if (model.thinkingLevelMap) next.thinkingLevelMap = { ...next.thinkingLevelMap, ...model.thinkingLevelMap };
  const levelMap = next.thinkingLevelMap;
  for (const key of ['contextWindow','maxTokens','reasoning']) if (next[key] === undefined && override[key] !== undefined) next[key] = override[key];
  if (override.cost) next.cost = override.cost;
  if (override.thinkingLevelMap && !model.reasoningEfforts?.length && !model.reasoningEffortsProvided && model.isReasoning !== false) next.thinkingLevelMap = {...override.thinkingLevelMap, ...levelMap};
  next.input = override.input ?? (model.isVL === true ? ['text', 'image'] : ['text']);

  next.compat = { ...previous.compat, supportsLongCacheRetention: false };
  if (api === 'anthropic-messages' && typeof model.supportsAdaptiveThinking === 'boolean') next.compat.forceAdaptiveThinking = model.supportsAdaptiveThinking;
  if (api === 'openai-responses') {
    next.compat.supportsStrictMode = false;
    if (model.requestOutputBudget===false) next.compat.supportsMaxOutputTokens = false;
  }
  if (api === 'openai-completions') Object.assign(next.compat, { supportsStore: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens' });
  return next;
}

export function createPiConfig({ dataDir, getCatalog, getGateway, piDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi/agent'), getInfo = piInfo, writeText = atomicText, syncIntervalMs = 60000 }) {
  piDir = path.resolve(piDir);
  const run = serial(), folder = path.join(dataDir, 'cli/pi-backups'), latestFile = path.join(dataDir, 'cli/pi-latest.json');
  const syncFile = path.join(dataDir, 'cli/pi-sync.json');
  let sync = { enabled: false, api: piAPIs[0] }, timer, closed = false, queuedSync;
  let info;
  const currentFiles = () => Promise.all(filenames.map(async name => {
    try { return await readFile(path.join(piDir, name), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }));
  function parse(text, index) {
    let value;
    try { value = text === null ? {} : JSON.parse(text); } catch { fail(`${filenames[index]} 不是有效 JSON，原文件已保留`); }
    if (!object(value)) fail(`${filenames[index]} 格式无效，原文件已保留`);
    if (index === 0) {
      if (value.providers !== undefined && !object(value.providers)) fail('Pi providers 格式无效，原文件已保留');
      const provider = value.providers?.daylight;
      if (provider !== undefined && (!object(provider) || provider.models !== undefined && (!Array.isArray(provider.models) || provider.models.some(m => !object(m) || typeof m.id !== 'string')))) fail('Pi Daylight 模型配置无效，原文件已保留');
    }
    return value;
  }
  async function snapshot(api = sync.api, force = false) {
    if (!piAPIs.includes(api)) fail('Pi 接口无效');
    const [files, result, rawGateway, latest] = await Promise.all([currentFiles(), getCatalog(force), getGateway(), readJson(latestFile, null)]);
    const gateway = { ...rawGateway, api: api === 'auto' ? nativeAPIs.responses : api,
      baseUrl: api === 'anthropic-messages' ? messagesRoot(rawGateway.baseUrl) : rawGateway.baseUrl };
    const catalog = Array.isArray(result) ? result : result.models;
    const models = parse(files[0], 0), settings = parse(files[1], 1), provider = models.providers?.daylight || {};
    const failed = (result.failedSources || []).filter(s => !s.unconfigured || sync.sources?.includes(s.id) || (!sync.lastModelHash || !catalog.length) && provider.models?.length);
    const failedIds=new Set(failed.map(s=>s.id));
    const healthy=catalog.filter(m=>!failedIds.has(m.source));
    const owners=id=>result.modelSources ? result.modelSources[id] || [] : sync.modelSources?.[id];
    const retained=(provider.models||[]).filter(m=>!healthy.some(row=>matchesModel(row,m.id))&&failed.length&&(!owners(m.id)||owners(m.id).some(id=>failedIds.has(id))));
    const catalogWarning=failed.length?`来源 ${failed.map(s=>s.name).join('、')} 的目录读取失败；健康来源继续同步，${retained.length} 个已有模型保留配置。`:'';
    const catalogError=retained.length&&(provider.api!==gateway.api||provider.baseUrl!==gateway.baseUrl||provider.apiKey!==gateway.apiKey||api!=='auto'&&retained.some(m=>m.api&&m.api!==api))?'存在目录不可用的保留模型，请等待来源恢复后再更换 Pi 接口、地址或 Key。':'';
    const modelSources=Object.fromEntries([...healthy.map(m=>[m.id,result.modelSources?.[m.id]||[m.source]]),...retained.filter(m=>owners(m.id)).map(m=>[m.id,owners(m.id).filter(id=>failedIds.has(id))])]);
    const version = hash({ files, catalog:healthy, modelSources, retained, catalogError, catalogWarning, api, modelOverrides: sync.modelOverrides, baseUrl: gateway.baseUrl, apiKey: gateway.apiKey });
    const rows = healthy.map(model => {
      const prior = provider.models?.find(m => matchesModel(model,m.id)), desired = modelConfig(model, {}, api, savedOverride(model,sync.modelOverrides), gateway.baseUrl);
      const same = prior && hash(prior) === hash(desired) && provider.baseUrl === gateway.baseUrl && provider.apiKey === gateway.apiKey;
      return { ...model, usageSources:modelSources[model.id] || [model.source], state: !prior ? 'new' : same ? 'connected' : 'update', unavailableReason: unavailableReason(model, desired.api), configuration: desired, overrides: savedOverride(model,sync.modelOverrides) || {} };
    });
    for(const model of retained){
      const source=modelSources[model.id]?.[0]||'unknown';
      const configuration=Object.fromEntries(['id','name','api','baseUrl','contextWindow','maxTokens','reasoning','input','cost','thinkingLevelMap'].filter(key=>model[key]!==undefined).map(key=>[key,model[key]]));
      configuration.api ??= provider.api;
      rows.push({id:model.id,name:model.name||model.id,source,sourceName:failed.find(s=>s.id===source)?.name||'来源待恢复',state:'retained',retained:true,configuration,overrides:sync.modelOverrides?.[model.id]||{}});
    }
    let canRestore = false;
    if (latest && latest.phase !== 'restored') {
      const backup = await readJson(path.join(folder, latest.id + '.json'), null);
      canRestore = !!backup && restorable(backup, latest, files);
    }
    info ||= getInfo();
    const obsolete = (provider.models || []).filter(m => !rows.some(c => c.id === m.id)).map(m => ({ id: m.id, name: m.name || m.id, state: 'removed' }));
    return { files, models, settings, gateway, latest, failedSources:failed, retained, modelSources, public: { version, api, models: rows, obsolete, catalogError, catalogWarning, automatic: { enabled: sync.enabled, api: sync.api, lastSyncedAt: sync.lastSyncedAt, error: sync.error || '' }, pi: { ...await info, directory: piDir, modelsPath: path.join(piDir, filenames[0]), importedCount: rows.filter(m => provider.models?.some(p => p.id === m.id)).length, configuredCount: provider.models?.length || 0, defaultProvider: settings.defaultProvider || '', defaultModel: settings.defaultModel || '', canRestore }, service: { state: gateway.state, baseUrl: gateway.baseUrl }, pending: latest?.phase === 'pending' } };
  }
  function build(s, input) {
    if (!object(input)) fail('Pi 配置操作需为对象');
    if (s.public.pending) fail('上次写入中断，请先恢复上次接入', 409);
    if (s.public.catalogError) fail(s.public.catalogError, 409);
    const selected = s.public.models;
    if (input.ids !== undefined && (!Array.isArray(input.ids) || input.ids.length !== selected.length || new Set(input.ids).size !== selected.length || selected.some(m => !input.ids.includes(m.id)))) fail('现在使用全量同步，请刷新后同步全部中转模型', 409);
    if (selected.some(m => m.unavailableReason)) fail(selected.find(m => m.unavailableReason).unavailableReason);
    if (input.defaultModel !== undefined && !selected.some(m => m.id === input.defaultModel)) fail('默认模型需属于当前中转目录');
    const activeOverrides = input.modelOverrides === undefined ? Object.fromEntries(selected.flatMap(model=>{const value=savedOverride(model,sync.modelOverrides);return value===undefined?[]:[[model.id,value]];})) : validateOverrides(input.modelOverrides, selected);
    const modelOverrides = keepInactiveOverrides(sync.modelOverrides, selected, activeOverrides);
    const configurations = selected.map(m => m.retained || input.modelOverrides === undefined ? m.configuration
      : modelConfig(m, {}, s.public.api, modelOverrides[m.id], s.gateway.baseUrl));
    const next = structuredClone(s.models), provider = { ...s.models.providers?.daylight, baseUrl: s.gateway.baseUrl, api: s.gateway.api, apiKey: s.gateway.apiKey,
      models: selected.map((m,i) => m.retained ? s.retained.find(old=>old.id===m.id) : configurations[i]) };
    next.providers = { ...next.providers, daylight: provider };
    const speed = s.settings.tokenSpeed, overrides = speed?.providerOverrides;
    const settings = { ...s.settings, tokenSpeed: { ...speed, providerOverrides: {
      ...overrides, daylight: { ...overrides?.daylight, useProviderTokens: true },
    } } };
    let defaultChanged = false;
    if (input.defaultModel !== undefined) { settings.defaultProvider = 'daylight'; settings.defaultModel = input.defaultModel; defaultChanged = true; }
    else if (settings.defaultProvider === 'daylight' && !selected.some(m => m.id === settings.defaultModel)) {
      const renamed = selected.find(m=>matchesModel(m,settings.defaultModel));
      if(renamed) settings.defaultModel = renamed.id;
      else { delete settings.defaultProvider; delete settings.defaultModel; }
      defaultChanged = true;
    }
    const after = [hash(s.models.providers?.daylight) === hash(provider) ? s.files[0] : encode(next), hash(settings) === hash(s.settings) ? s.files[1] : encode(settings), streamingUsage];
    const state = s.files[2] === null ? 'new' : s.files[2] === streamingUsage ? 'connected' : 'update';
    const extension = { id: filenames[2], name: `Pi 实时速度扩展 · ${filenames[2]}${state === 'update' ? '（替换现有文件）' : ''}`, state };
    const settingsChanges = {};
    if (defaultChanged) Object.assign(settingsChanges, { defaultProvider: settings.defaultProvider || null, defaultModel: settings.defaultModel || null });
    if (overrides?.daylight?.useProviderTokens !== true) settingsChanges.tokenSpeed = { providerOverrides: { daylight: { useProviderTokens: true } } };
    return { after, modelOverrides, public: {
      version: s.public.version, api: s.public.api, ids: selected.map(m => m.id), defaultChanged,
      streamingUsage: { file: filenames[2], state, useProviderTokens: true },
      changes: [...selected.map(({ id, name, state }) => ({ id, name, state })), ...s.public.obsolete, extension],
      config: { providers: { daylight: { baseUrl: provider.baseUrl, api: provider.api, apiKey: '<本地代理 Key>', models: configurations } } },
      ...(Object.keys(settingsChanges).length ? { settings: settingsChanges } : {}),
    } };
  }
  async function restoreBackup(backup, latest) {
    const files = await currentFiles();
    if (!restorable(backup, latest, files)) fail('Pi 配置已被外部修改，不能覆盖恢复；备份已保留', 409);
    if (latest.phase === 'applied') await writeJson(latestFile, { ...latest, phase: 'pending' });
    for (let i = 0; i < backup.before.length; i++) if (files[i] !== backup.before[i]) await writeText(path.join(piDir, filenames[i]), backup.before[i]);
    await writeJson(latestFile, { ...latest, phase: 'restored' });
  }
  async function saveSync(next) { await writeJson(syncFile, next); sync = next; }
  async function remember(s, files, modelOverrides) {
    const next = { ...sync, modelOverrides, piDir, api: s.public.api, lastModelHash: hash(files[0]), lastExtensionHash: hash(files[2]), sources:[...new Set([...s.public.models.filter(m=>m.source!=='unknown').map(m=>m.source),...s.failedSources.map(s=>s.id)])],modelSources:s.modelSources,error:'',warning:s.public.catalogWarning };
    if (hash(next) !== hash(sync)) await saveSync({ ...next, lastSyncedAt: new Date().toISOString() });
  }
  async function applyInput(input, existing) {
      if (!object(input)) fail('Pi 配置操作需为对象');
      if (typeof input.requestId !== 'string' || !/^[\w-]{1,100}$/.test(input.requestId) || typeof input.expectedVersion !== 'string') fail('缺少合法的 requestId 或 expectedVersion');
      const fingerprint = hash(input), latest = await readJson(latestFile, null);
      if (latest?.requestId === input.requestId) {
        if (latest.fingerprint !== fingerprint) fail('requestId 已用于其他操作', 409);
        const backup = await readJson(path.join(folder, latest.id + '.json'), null), files = await currentFiles();
        if (latest.phase === 'applied' && backup && backup.afterHashes.every((expected, i) => hash(files[i]) === expected)) return { ok: true, replayed: true, backupPath: path.join(folder, latest.id + '.json') };
        fail('该操作已恢复或中断，请刷新后重试', 409);
      }
      const s = existing || await snapshot(input.api);
      if (input.expectedVersion !== s.public.version) fail('Pi 配置或代理模型已变化，请刷新后重试', 409);
      const plan = build(s, input), count = plan.public.ids.length;
      if (hash(plan.after) === hash(s.files)) {
        await remember(s, s.files, plan.modelOverrides);
        return { ok: true, count, unchanged: true, partial:!!s.failedSources.length,retained:s.retained.length,message:s.public.catalogWarning || '已是最新' };
      }
      const id = randomUUID(), backupPath = path.join(folder, id + '.json');
      const backup = { piDir, before: s.files, afterHashes: plan.after.map(hash), createdAt: new Date().toISOString() };
      const receipt = { id, requestId: input.requestId, fingerprint, phase: 'pending' };
      await writeJson(backupPath, backup); await writeJson(latestFile, receipt);
      try {
        if (hash(await currentFiles()) !== hash(s.files)) fail('Pi 配置已被外部修改，请刷新后重试', 409);
        for (let i = 0; i < filenames.length; i++) if (plan.after[i] !== s.files[i]) await writeText(path.join(piDir, filenames[i]), plan.after[i]);
        await writeJson(latestFile, { ...receipt, phase: 'applied' });
      } catch (error) {
        try { await restoreBackup(backup, receipt); } catch { fail('写入未完成，请恢复上次接入；原配置备份已保留', 409); }
        throw error;
      }
      await remember(s, plan.after, plan.modelOverrides);
      const removed = s.public.obsolete.length;
      let message = count ? `已同步 ${count} 个模型` : '已同步';
      if (removed > 0) message += `，移除 ${removed} 个旧模型`;
      if (s.public.catalogWarning) message += '。' + s.public.catalogWarning;
      return { ok: true, count, removed, retained:s.retained.length,partial:!!s.failedSources.length,backupPath, message };
  }
  const service = {
    start: async () => {
      sync = await readJson(syncFile, sync);
      if (!object(sync) || typeof sync.enabled !== 'boolean' || !piAPIs.includes(sync.api) || sync.piDir && sync.piDir !== piDir) fail('Pi 自动同步配置无效，原文件已保留');
      if (sync.modelSources!==undefined&&(!object(sync.modelSources)||Object.values(sync.modelSources).some(ids=>!Array.isArray(ids)||ids.some(id=>typeof id!=='string')))) fail('Pi 模型来源记录无效，原文件已保留');
      timer = setInterval(() => { void service.autoSync().catch(() => {}); }, syncIntervalMs); timer.unref();
      if (sync.enabled) void service.autoSync().catch(() => {});
    },
    close: async () => { closed = true; clearInterval(timer); await run(async () => {}); },
    configuration: input => run(async () => {
      if (!object(input)) fail('Pi 个性化配置需为对象');
      const s=await snapshot(input.api);
      if (input.expectedVersion!==s.public.version) fail('Pi 配置或模型目录已变化，请刷新后重试',409);
      const modelOverrides=keepInactiveOverrides(sync.modelOverrides,s.public.models,validateOverrides(input.modelOverrides,s.public.models));
      await saveSync({...sync,modelOverrides});
      return {ok:true,message:'已保存'};
    }),
    state: async (api, force) => (await snapshot(api, force)).public,
    prepare: input => run(async () => {
      if (!object(input)) fail('Pi 配置操作需为对象');
      return build(await snapshot(input.api), input).public;
    }),
    apply: input => run(() => applyInput(input)),
    automatic: input => run(async () => {
      if (!object(input) || typeof input.enabled !== 'boolean') fail('自动同步开关无效');
      if (input.enabled) {
        await applyInput(input);
        await saveSync({ ...sync, enabled: true });
      } else await saveSync({ ...sync, enabled: false, error: '' });
      return { ok: true, message: input.enabled ? '自动同步已开启' : '自动同步已关闭' };
    }),
    autoSync: async () => {
      if (closed || !sync.enabled) return { skipped: true };
      if (queuedSync) return queuedSync;
      queuedSync=run(async () => {
        queuedSync=undefined;
        if (closed || !sync.enabled) return { skipped: true };
        try {
          const s = await snapshot(sync.api);
          const extension = s.files[2];
          const changed = sync.lastExtensionHash ? hash(extension) !== sync.lastExtensionHash : extension !== null && extension !== streamingUsage;
          if (changed) fail('Pi 速度扩展与预期内容不同，自动同步暂停，请查看变更后手动同步确认', 409);
          if (!sync.lastModelHash || hash(s.files[0]) !== sync.lastModelHash) fail('Pi 模型配置已被外部修改，自动同步暂停；请手动同步确认', 409);
          return await applyInput({ api: sync.api, expectedVersion: s.public.version, requestId: randomUUID() }, s);
        } catch (error) {
          const message=operationError(error,'Pi 自动同步失败，请在 CLI 配置中核对文件后重试');
          if (sync.error !== message) await saveSync({ ...sync, error: message });
          return { ok: false, error: message };
        }
      });
      return queuedSync;
    },
    restore: () => run(async () => {
      const latest = await readJson(latestFile, null);
      if (!latest || latest.phase === 'restored') fail('没有可恢复的接入记录');
      const backup = await readJson(path.join(folder, latest.id + '.json'), null);
      if (!backup || backup.piDir !== piDir) fail('接入备份不可用，未修改 Pi 配置');
      await saveSync({ ...sync, enabled: false, error: '' });
      await restoreBackup(backup, latest);
      return { ok: true, message: '已恢复 Pi 配置' };
    }),
  };
  return service;
}
