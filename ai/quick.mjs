import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { httpError } from './http.mjs';
import { piBackend, isPiModel } from '../core/ai-backends.js';
import { readableMessage } from '../proxy/shared/upstream-error.js';
import { validateImages } from './images.mjs';

export const quickInstructions = '这是一次临时单轮问答。直接回答当前问题，不要求用户继续回复；信息不足时说明假设。只提供答案，不调用工具、不读写文件、不执行命令。';

export function createQuickAnswers({ store, providers }) {
  const jobs = new Map(), tasks = new Set();
  function discard(id, job) {
    jobs.delete(id);
    job.text = ''; job.thinking = ''; job.error = '';
  }
  function cancel(id) {
    const job = jobs.get(id);
    if (!job) return;
    discard(id, job);
    job.controller.abort();
  }
  const reap = setInterval(() => {
    for (const [id, job] of jobs) if (Date.now() - job.seen > 30_000) cancel(id);
  }, 5000);
  reap.unref();
  function start(input) {
    if (input.backend !== undefined) throw httpError('快捷问答仅支持 Pi');
    if (input.model !== undefined && !isPiModel(input.model)) throw httpError('Pi 模型应使用 provider/model 格式');
    if (Object.keys(input).some(key => !['text', 'images', 'model'].includes(key))) throw httpError('临时问答只接受问题、图片和模型');
    const images = validateImages(input.images);
    if (typeof input.text !== 'string' || !input.text.trim() && !images.length || input.text.length > 30000) throw httpError('请输入 1–30000 字的问题，或粘贴图片');
    const text = input.text.trim() || '请描述并分析这些图片。';
    if (jobs.size) throw httpError('请先关闭当前临时问答', 409);
    const backend = store.settings.backend;
    if (backend !== piBackend.id || !providers.pi?.run) throw httpError('快捷问答仅支持 Pi');
    const config = structuredClone(store.settings.pi ?? {});
    if (input.model && input.model !== config.model) { config.model = input.model; delete config.effort; }
    if (!isPiModel(config?.model)) throw httpError('请先在设置中选择并保存 Pi 默认模型');
    const cwd = mkdtempSync(path.join(tmpdir(), 'daylight-quick-'));
    const id = randomUUID(), controller = new AbortController();
    const job = { controller, text: '', thinking: '', error: '', status: 'running', seen: Date.now() };
    jobs.set(id, job);
    job.done = (async () => {
      try {
        await providers.pi.run({
          config, cwd, text, images, signal: controller.signal,
          emit(event) {
            if (controller.signal.aborted) return;
            if (event.type === 'activity') job.activity = event.text;
            if (event.type === 'thinking' && typeof event.text === 'string') {
              if (!job.text) job.activity = '正在思考…';
              job.thinking += event.text.slice(0, 200_000 - job.thinking.length);
            }
            if (event.type === 'delta' && typeof event.text === 'string') {
              job.activity = '';
              job.text = (job.text + event.text).slice(0, 500000);
            }
          },
        });
      } catch (error) { if (!controller.signal.aborted) job.error = readableMessage(error?.message, 4096) || '临时问答失败，请检查 Pi 登录和模型设置后重试'; }
      finally {
        try { await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
        catch { job.error ||= '临时工作目录清理失败'; }
        job.status = job.error ? 'error' : 'done';
      }
    })();
    tasks.add(job.done); void job.done.finally(() => tasks.delete(job.done));
    return { id, backend, model: config.model };
  }
  function get(id) {
    const job = jobs.get(id);
    if (!job) throw httpError('临时问答已结束', 404);
    job.seen = Date.now();
    const result = { status: job.status, text: job.text, thinking: job.thinking, error: job.error };
    if (job.status === 'running' && job.activity) result.activity = job.activity;
    if (job.status !== 'running') discard(id, job);
    return result;
  }
  return { start, get, cancel, get activeRequests() { return tasks.size; }, async close() { clearInterval(reap); for (const id of jobs.keys()) cancel(id); await Promise.allSettled([...tasks]); } };
}
