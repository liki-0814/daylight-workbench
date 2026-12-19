import { AIStore } from './store.mjs';
import { body, send, httpError } from './http.mjs';
import { createModelDiscovery } from './models.mjs';
import { createQuickAnswers } from './quick.mjs';
import { piBackend } from '../core/ai-backends.js';
import { executable } from './adapters/process.mjs';
export { validateSettings } from './store.mjs';

export async function createAIService({ dataDir, adapters } = {}) {
  const store = new AIStore(dataDir);
  const providers = adapters ?? { pi: await import('./adapters/pi.mjs') };
  const quick = createQuickAnswers({ store, providers });
  const models = createModelDiscovery({ store, providers });
  let closed = false;

  async function handle(req, res) {
    try {
      if (closed) throw httpError('AI 服务已停止', 503);
      const route = new URL(req.url, 'http://localhost').pathname;
      const job = route.match(/^\/api\/ai\/quick\/([a-f0-9-]+)(\/cancel)?$/);
      if (req.method === 'GET') {
        if (route === '/api/ai/backends') {
          const pi = { ...piBackend, configured: !!store.settings.pi.model };
          try {
            pi.path = executable(store.settings.pi.path);
            pi.available = !!providers.pi;
          } catch (error) {
            pi.available = false;
            pi.error = error.message;
          }
          return send(res, 200, { backends: [pi] });
        }
        if (route === '/api/ai/settings') {
          store.loadSettings();
          return send(res, 200, { settings: store.settings });
        }
        if (job && !job[2]) return send(res, 200, quick.get(job[1]));
      }
      if (req.method !== 'POST') throw httpError('接口不存在', 404);
      const input = await body(req, route === '/api/ai/quick' ? 4_000_000 : undefined);
      if (closed) throw httpError('AI 服务已停止', 503);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpError('请求内容必须为对象');
      if (job?.[2]) {
        quick.cancel(job[1]);
        return send(res, 200, { ok: true });
      }
      if (route === '/api/ai/quick') return send(res, 200, quick.start(input));
      if (route === '/api/ai/discover') return send(res, 200, await models.discover(input));
      if (route === '/api/ai/settings') {
        store.saveSettings(input);
        return send(res, 200, { settings: store.settings });
      }
      throw httpError('接口不存在', 404);
    } catch (error) {
      if (!error.status) return send(res, 503, { code: 'EAI_UNAVAILABLE', error: '临时问答暂不可用，请稍后重试' });
      send(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  }

  return { handle, get activeRequests() { return quick.activeRequests; }, async close() {
    closed = true;
    await Promise.all([quick.close(), models.close()]);
  } };
}
