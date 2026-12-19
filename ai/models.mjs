import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { piBackend, isPiModel, piEfforts } from '../core/ai-backends.js';
import { cliPath } from './store.mjs';
import { httpError } from './http.mjs';

function modelCatalog(result) {
  if (!result || !Array.isArray(result.models) || !result.path) throw httpError('模型目录无效，请重新检测', 502);
  const models = result.models.map(model => {
    if (!isPiModel(model?.id)) throw httpError('模型标识无效，请重新检测', 502);
    const item = { id: model.id, name: typeof model.name === 'string' ? model.name : model.id };
    item.efforts = Array.isArray(model.efforts) ? model.efforts.filter(value => piEfforts.includes(value)) : [];
    for (const key of ['maxInputTokens', 'maxOutputTokens']) if (Number.isSafeInteger(model[key])) item[key] = model[key];
    return item;
  });
  const catalog = { path: cliPath(result.path), models };
  for (const key of ['defaultModel', 'version', 'discoveredAt']) if (typeof result[key] === 'string') catalog[key] = result[key];
  return catalog;
}

export function createModelDiscovery({ store, providers }) {
  const pending = new Map(), shutdown = new AbortController();

  async function refresh(backend, cli) {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(60_000)]);
    const cwd = await mkdtemp(path.join(tmpdir(), 'daylight-models-'));
    let result;
    try {
      signal.throwIfAborted();
      result = await providers.pi.discover({ path: cli }, cwd, signal);
    } catch {
      if (signal.aborted) throw httpError('模型检测已取消或超时，请重试', 503);
      throw httpError('模型检测失败，请检查 CLI 路径和登录状态后重试', 502);
    } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5 }); }
    if (signal.aborted) throw httpError('模型检测已取消或超时，请重试', 503);
    const catalog = { ...modelCatalog(result), discoveredAt: new Date().toISOString() };
    store.saveCatalog(backend, cli, catalog);
    return catalog;
  }

  function discover({ backend, path: requestedPath, force = false }) {
    if (backend !== piBackend.id || !providers.pi?.discover) throw httpError('快捷问答仅支持 Pi');
    if (typeof force !== 'boolean') throw httpError('刷新参数无效');
    const cli = cliPath(requestedPath), key = JSON.stringify([backend, cli]);
    if (pending.has(key)) return pending.get(key);
    if (!force) {
      const cached = store.catalog(backend, cli);
      if (cached) return modelCatalog(cached);
    }
    if (pending.size >= 6) throw httpError('检测请求过多，请稍后重试', 429);
    const task = refresh(backend, cli).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  return { discover, async close() { shutdown.abort(); await Promise.allSettled(pending.values()); } };
}
