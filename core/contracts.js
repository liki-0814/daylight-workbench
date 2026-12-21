import assets from './web-assets.json' with { type: 'json' };
import { operations } from '../agent-api.mjs';
import { taskQueryCapability } from '../public/task-view.js';
import { extensionMethod, extensionsCapability } from './extensions-contracts.js';

export const webAssets = assets;
const proxyPrefixes = ['/api/cli/', '/api/proxy/', '/api/qoder/', '/api/agy/', '/api/grok/', '/api/kimi-proxy/', '/api/codex-proxy/', '/api/custom-proxy/', '/api/proxy-tools/'];
const agentRoutes = {
  '/api/v1/state': ['GET', 'state'],
  '/api/v1/tasks': ['GET', 'tasks'],
  '/api/v1/capabilities': ['GET', 'capabilities'],
  '/api/v1/actions': ['POST', 'actions'],
};

export function resolveRoute(path, method) {
  if (path.startsWith('/api/extensions/') || path.startsWith('/api/v1/extensions/')) {
    const agent = path.startsWith('/api/v1/'), target = path.replace('/api/v1/extensions/', '/api/extensions/');
    return { auth: agent ? 'agent' : method === 'GET' ? 'web' : 'webOrigin', handler: extensionMethod(target.slice('/api/extensions'.length), method) ? 'ai' : 'missing', service: 'extensions', target };
  }
  if (path.startsWith('/api/ai/')) {
    const allowed = method === 'GET'
      ? /^\/api\/ai\/(?:settings|backends|quick\/[a-f0-9-]+)$/.test(path)
      : method === 'POST' && /^\/api\/ai\/(?:settings|discover|quick(?:\/[a-f0-9-]+\/cancel)?)$/.test(path);
    return { auth: 'web', handler: allowed ? 'ai' : 'missing', target: path };
  }
  if (path === '/api/proxy/custom/sources/migrate-key') return { auth: 'webOrigin', handler: method === 'POST' ? 'proxy' : 'missing', target: path };
  if (proxyPrefixes.some(prefix => path.startsWith(prefix)) || path.startsWith('/api/v1/proxy/')) {
    const agent = path.startsWith('/api/v1/'), auth = agent ? 'agent' : 'web';
    if (method === 'POST' && path.endsWith('/migrate-key')) return { auth, handler: 'missing' };
    if (/[#\\]|\/(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) return { auth, handler: 'missing' };
    return { auth, handler: 'proxy', target: agent ? path.replace('/api/v1/proxy/', '/api/proxy-tools/') : path };
  }
  if (path.startsWith('/api/v1/')) {
    const entry = agentRoutes[path];
    return { auth: 'agent', handler: entry?.[0] === method ? entry[1] : 'missing' };
  }
  if (path === '/api/app/update') return { auth: 'web', handler: method === 'GET' ? 'appUpdate' : 'missing' };
  if (path === '/api/app/updater') return { auth: method === 'POST' ? 'webOrigin' : 'web', handler: method === 'GET' || method === 'POST' ? 'appUpdater' : 'missing' };
  if (path === '/api/task-actions') return { auth: 'webOrigin', handler: method === 'POST' ? 'actions' : 'missing' };
  if (path === '/api/state' && method === 'GET') return { auth: 'public', handler: 'webState' };
  if (path === '/api/state' && method === 'PUT') return { auth: 'webOrigin', handler: 'webWrite' };
  return { auth: 'public', handler: 'asset', file: method === 'GET' && Object.hasOwn(assets, path) ? assets[path] : null };
}

export function capabilities() {
  return { apiVersion: 1, operations, taskQuery: taskQueryCapability,
    extensions: extensionsCapability,
    proxy: {state:'GET /api/v1/proxy/state',discover:'POST /api/v1/proxy/discover',prepare:'POST /api/v1/proxy/prepare',apply:'POST /api/v1/proxy/apply',loginState:'POST /api/v1/proxy/loginState',read:'POST /api/v1/proxy/read',
      test:'POST /api/v1/proxy/test',requests:'POST /api/v1/proxy/requests',sources:'dynamic'},
    retention: 'last 100 successful request IDs', writes: 'POST /api/v1/actions {requestId, expectedVersion, day?, action}', reads: 'GET /api/v1/state' };
}
