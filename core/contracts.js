import assets from './web-assets.json' with { type: 'json' };
import { operations } from '../agent-api.mjs';
import { taskQueryCapability } from '../public/task-view.js';
import { focusCapability, calendarCapability, taskPlanningCapability } from './focus-contracts.js';
import { extensionMethod, extensionsCapability } from './extensions-contracts.js';

export const webAssets = assets;
const proxyPrefixes = ['/api/cli/', '/api/proxy/', '/api/qoder/', '/api/agy/', '/api/grok/', '/api/kimi-proxy/', '/api/codex-proxy/', '/api/custom-proxy/', '/api/proxy-tools/'];
const agentRoutes = {
  '/api/v1/state': ['GET', 'state'],
  '/api/v1/tasks': ['GET', 'tasks'],
  '/api/v1/capabilities': ['GET', 'capabilities'],
  '/api/v1/actions': ['POST', 'actions'],
  '/api/v1/calendar': ['GET', 'calendar'],
};
const focusMethods = { state: 'GET', prepare: 'POST', actions: 'POST', statistics: 'GET', sessions: 'GET', 'task-summary': 'GET', export: 'GET' };

// The transports enforce auth before dispatch, including unknown Agent routes.
export function resolveRoute(path, method) {
  if (path.startsWith('/api/extensions/') || path.startsWith('/api/v1/extensions/')) {
    const agent = path.startsWith('/api/v1/'), target = path.replace('/api/v1/extensions/', '/api/extensions/');
    return { auth: agent ? 'agent' : method === 'GET' ? 'web' : 'webOrigin', handler: extensionMethod(target.slice('/api/extensions'.length), method) ? 'ai' : 'missing', service: 'extensions', target };
  }
  if (/^\/api\/ai\/conversations\/[a-f0-9-]+\/extension-submission$/.test(path)) return { auth: 'webOrigin', handler: method === 'POST' ? 'ai' : 'missing', target: path };
  if (/^\/api\/ai\/conversations\/[a-f0-9-]+\/focus-submission$/.test(path)) return { auth: 'webOrigin', handler: method === 'POST' ? 'ai' : 'missing', target: path };
  if (path.startsWith('/api/ai/')) return { auth: 'web', handler: 'ai', target: path };
  if (proxyPrefixes.some(prefix => path.startsWith(prefix))) return { auth: 'web', handler: 'proxy', target: path };
  if (path.startsWith('/api/v1/')) {
    if (path.startsWith('/api/v1/focus/')) return { auth: 'agent', handler: focusMethods[path.slice('/api/v1/focus/'.length)] === method ? 'focus' : 'missing' };
    if (['/api/v1/ai/state', '/api/v1/ai/actions'].includes(path)) return { auth: 'agent', handler: 'ai', target: path.replace('/api/v1/ai/', '/api/ai/') };
    if (path.startsWith('/api/v1/proxy/')) return { auth: 'agent', handler: 'proxy', target: path.replace('/api/v1/proxy/', '/api/proxy-tools/') };
    const entry = agentRoutes[path];
    return { auth: 'agent', handler: entry?.[0] === method ? entry[1] : 'missing' };
  }
  if (path.startsWith('/api/focus/')) return { auth: method === 'POST' ? 'webOrigin' : 'web', handler: focusMethods[path.slice('/api/focus/'.length)] === method ? 'focus' : 'missing' };
  if (path === '/api/calendar') return { auth: 'web', handler: method === 'GET' ? 'calendar' : 'missing' };
  if (path === '/api/app/update') return { auth: 'web', handler: method === 'GET' ? 'appUpdate' : 'missing' };
  if (path === '/api/app/updater') return { auth: method === 'POST' ? 'webOrigin' : 'web', handler: method === 'GET' || method === 'POST' ? 'appUpdater' : 'missing' };
  if (path === '/api/task-actions') return { auth: 'webOrigin', handler: method === 'POST' ? 'actions' : 'missing' };
  if (path === '/api/state' && method === 'GET') return { auth: 'public', handler: 'webState' };
  if (path === '/api/state' && method === 'PUT') return { auth: 'webOrigin', handler: 'webWrite' };
  return { auth: 'public', handler: 'asset', file: method === 'GET' && Object.hasOwn(assets, path) ? assets[path] : null };
}

export function capabilities() {
  return { apiVersion: 1, operations, taskQuery: taskQueryCapability,
    calendarQuery: calendarCapability, taskPlanning: taskPlanningCapability, focus: focusCapability, extensions: extensionsCapability,
    aiConversations: { reads: 'GET /api/v1/ai/state', writes: 'POST /api/v1/ai/actions', operations: ['ai.conversation.delete'] },
    proxy: {state:'GET /api/v1/proxy/state',discover:'POST /api/v1/proxy/discover',prepare:'POST /api/v1/proxy/prepare',apply:'POST /api/v1/proxy/apply',loginState:'POST /api/v1/proxy/loginState',read:'POST /api/v1/proxy/read',sources:'dynamic'},
    retention: 'last 100 successful request IDs', writes: 'POST /api/v1/actions {requestId, expectedVersion, day?, action}', reads: 'GET /api/v1/state' };
}
