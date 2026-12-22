import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { buildNativeCore } from '../scripts/build-native-core.mjs';
import { capabilities, resolveRoute, webAssets } from '../core/contracts.js';

test('the generated native entry loads without Node or source-text rewriting', async () => {
  const context = vm.createContext({ randomUUID, structuredClone, console });
  vm.runInContext(await buildNativeCore(), context);
  const core = context.Daylight;
  const state = core.initialState();
  const next = core.applyAction(state, { type: 'task.create', title: 'native UUID' });
  assert.match(next.tasks[0].id, /^[a-f0-9-]{36}$/);
  assert.equal(core.taskQuery(next, 1, {status:'open'}).tasks.length, 1);
  for (const route of [resolveRoute, core.resolveRoute]) {
    for (const [endpoint, method] of [['calendar', 'GET'], ['focus/state', 'GET'], ['focus/actions', 'POST'], ['ai/state', 'GET'], ['ai/actions', 'POST']]) {
      const result = route('/api/v1/' + endpoint, method);
      assert.equal(result.auth, 'agent');
      assert.equal(result.handler, 'missing');
    }
    assert.equal(route('/api/ai/quick', 'POST').handler, 'ai');
    assert.equal(route('/api/v1/actions', 'POST').handler, 'actions');
  }
  const caps = JSON.parse(JSON.stringify(core.capabilities()));
  assert.deepEqual(caps, capabilities());
  assert.deepEqual(caps.taskQuery.scope, ['all']);
  assert.deepEqual(caps.taskQuery.parameters, ['projectId','unassigned','query']);
  assert.doesNotMatch(caps.writes, /day/);
  assert.ok(!('plans' in state));
  for (const key of ['focus', 'calendarQuery', 'taskPlanning', 'aiConversations']) assert.ok(!Object.hasOwn(caps, key));
  assert.ok(caps.proxy && caps.extensions);
  assert.ok(!Object.keys(caps.operations).some(key => key.startsWith('plan.')));
  assert.doesNotMatch(caps.operations['task.create'], /today|planDay/);
  assert.throws(() => core.taskQuery(next, 1, {scope:'today'}), error => error.status === 400);
  assert.throws(() => core.applyAction(next, {type:'task.create', title:'旧请求', today:true}));
  const migrate = '/api/proxy/custom/sources/migrate-key';
  for (const route of [resolveRoute, core.resolveRoute]) {
    assert.deepEqual({ ...route(migrate, 'POST') }, { auth: 'webOrigin', handler: 'proxy', target: migrate });
    for (const method of ['GET', 'PUT', 'DELETE']) assert.equal(route(migrate, method).handler, 'missing');
    for (const path of ['/api/v1/proxy/custom/sources/migrate-key', '/api/proxy-tools/migrate-key',
      '/api/proxy/./custom/sources/migrate-key', '/api/v1/proxy/../proxy/custom/sources/migrate-key',
      '/api/v1/proxy/%2e%2e/proxy/custom/sources/migrate-key', migrate + '#fragment']) {
      assert.equal(route(path, 'POST').handler, 'missing');
    }
  }
  assert.equal(core.capabilities().taskQuery.path, '/api/v1/tasks');
  assert.equal(core.latestReleaseURL(), 'https://api.github.com/repos/liki-0814/daylight-workbench/releases/latest');
  assert.equal(core.interpretRelease('0.5.1', 404, null).status, 'none');
  assert.equal(context.URL, undefined);
  const linked = core.interpretRelease('0.5.0', 200, {
    tag_name: 'v0.5.1', name: 'Daylight 0.5.1', draft: false, prerelease: false,
    html_url: 'https://github.com/liki-0814/daylight-workbench/releases/tag/v0.5.1',
    published_at: '2026-10-18T18:12:50Z', body: '说明',
    assets: [{ name: 'Daylight-0.5.1-arm64.dmg', browser_download_url: 'https://github.com/liki-0814/daylight-workbench/releases/download/v0.5.1/Daylight-0.5.1-arm64.dmg', size: 8 }],
  });
  assert.equal(linked.status, 'available');
  assert.equal(linked.latest.htmlUrl, 'https://github.com/liki-0814/daylight-workbench/releases/tag/v0.5.1');
  assert.equal(linked.latest.asset.name, 'Daylight-0.5.1-arm64.dmg');
});

test('the shared asset allowlist points to real resources and rejects prototype/traversal paths', async () => {
  for (const [url, file] of Object.entries(webAssets)) {
    await access(new URL('../public/' + file, import.meta.url));
    assert.equal(resolveRoute(url, 'GET').file, file);
    assert.equal(resolveRoute(url, 'POST').file, null);
  }
  for (const path of ['/constructor','/__proto__','/../state.json','/.local/agent-token']) assert.equal(resolveRoute(path,'GET').file,null);
  assert.equal(resolveRoute('/api/v1/ai/conversations','GET').handler,'missing');
  assert.equal(resolveRoute('/api/v1/unknown','GET').auth,'agent');
});
