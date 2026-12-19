import { commandEnvironment } from '../fixtures/extensions/commands.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createExtensionsService } from '../extensions/service.mjs';
import { metadata } from '../extensions/skill-files.mjs';
import { createCatalog } from '../extensions/catalog.mjs';
import { clientRegistry } from '../extensions/clients.mjs';

const content = (name = 'example', body = 'first') => '---\nname: ' + name + '\ndescription: |\n  中文用途\n  second line\nmetadata:\n  unknown: kept\n---\n' + body;
async function fixture(t, options = {}) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'daylight-extensions-')));
  const agentsRoot = path.join(temp, 'agents'), clientRoots = Object.fromEntries(['codex', 'qoder', 'pi'].map(id => [id, path.join(temp, id)]));
  if (options.selectClients !== false) { await fs.mkdir(path.join(agentsRoot, 'daylight'), { recursive: true }); await fs.writeFile(path.join(agentsRoot, 'daylight/clients.json'), JSON.stringify({ schemaVersion: 1, clients: [], selectedClients: ['codex', 'qoder', 'pi'] })); }
  const environment = await commandEnvironment(temp, ['codex', 'qodercli', 'pi', 'localcli']);
  const service = await createExtensionsService({ agentsRoot, clientRoots, home: temp, environment, cacheMs: 0, ...options });
  t.after(async () => { await service.close(); await fs.rm(temp, { recursive: true, force: true }); });
  const apply = async (action, requestId = randomUUID()) => { const plan = await service.prepare(action); return service.apply({ requestId, expectedVersion: plan.expectedVersion, planId: plan.planId, action: plan.normalizedAction }); };
  return { temp, agentsRoot, clientRoots, environment, service, apply };
}

test('listing missing canonical root and prepare are read only; standard YAML and unknown metadata survive edits', async t => {
  const f = await fixture(t, { selectClients: false }); assert.equal((await f.service.state()).skills.length, 0);
  await assert.rejects(fs.stat(f.agentsRoot), { code: 'ENOENT' });
  const action = { type: 'skill.create', directory: 'example', content: content() };
  await f.service.prepare(action); await assert.rejects(fs.stat(f.agentsRoot), { code: 'ENOENT' });
  const result = await f.apply(action); const state = await f.service.state(true), skill = state.skills[0];
  assert.equal(skill.description, '中文用途\nsecond line\n'); assert.equal(skill.dependencies, null); assert.equal(result.changedIds[0], skill.id);
  assert.equal((await f.service.detail(skill.id)).content, content());
  const staging = path.join(f.agentsRoot, 'skills/.daylight-example-staging'); await fs.mkdir(staging); await fs.writeFile(path.join(staging, 'SKILL.md'), content());
  assert.equal((await f.service.state(true)).skills.length, 1, 'interrupted staging is not an active source');
  await f.apply({ type: 'skill.update', id: skill.id, content: content('example', 'second') });
  assert.match((await f.service.detail(skill.id)).content, /unknown: kept/);
  await assert.rejects(fs.stat(f.clientRoots.codex), { code: 'ENOENT' }); await assert.rejects(fs.stat(f.clientRoots.pi), { code: 'ENOENT' });
  assert.throws(() => metadata('---\nname: broken\nname: duplicate\ndescription: test\n---\n'), /格式/);
});

test('all built-in clients manage individual links in their own directories; unowned links require explicit adoption', async t => {
  const f = await fixture(t); await f.apply({ type: 'skill.create', directory: 'example', content: content() });
  const skill = (await f.service.state(true)).skills[0];
  for (const [clientId, directory] of [['codex', 'skills'], ['pi', 'agent/skills']]) {
    const target = path.join(f.clientRoots[clientId], directory, 'example');
    const plan = await f.service.prepare({ type: 'binding.connect', id: skill.id, clientId });
    assert.equal(plan.files.find(file => file.path === target).linkTarget, path.join(f.agentsRoot, 'skills/example'));
    await assert.rejects(fs.stat(f.clientRoots[clientId]), { code: 'ENOENT' });
    await f.apply(plan.normalizedAction); assert.equal(await fs.realpath(target), path.join(f.agentsRoot, 'skills/example'));
    assert.equal((await f.service.state(true)).skills[0].bindings.find(binding => binding.clientId === clientId).state, 'managed');
    const disconnected = await f.apply({ type: 'binding.disconnect', id: skill.id, clientId });
    await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
    await f.apply({ type: 'operation.restore', operationId: disconnected.operationId }); assert.ok((await fs.lstat(target)).isSymbolicLink());
  }
  await fs.mkdir(path.join(f.clientRoots.qoder, 'skills'), { recursive: true });
  await fs.writeFile(path.join(f.clientRoots.qoder, 'skills', 'mine.txt'), 'preserve');
  const target = path.join(f.clientRoots.qoder, 'skills', 'example');
  await fs.symlink(path.join(f.agentsRoot, 'skills', 'example'), target);
  assert.equal((await f.service.state(true)).skills[0].bindings.find(b => b.clientId === 'qoder').state, 'existing');
  assert.ok((await f.service.prepare({ type: 'binding.disconnect', id: skill.id, clientId: 'qoder' })).conflicts.length);
  await f.apply({ type: 'binding.adopt', id: skill.id, clientId: 'qoder' });
  await f.apply({ type: 'binding.disconnect', id: skill.id, clientId: 'qoder' });
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  await f.apply({ type: 'binding.connect', id: skill.id, clientId: 'qoder' }); assert.equal(await fs.realpath(target), path.join(f.agentsRoot, 'skills', 'example'));
  await fs.unlink(target); await fs.symlink(path.relative(path.dirname(target), path.join(f.agentsRoot, 'skills', 'example')), target);
  assert.equal((await f.service.state(true)).skills[0].bindings.find(b => b.clientId === 'qoder').state, 'existing');
  assert.ok((await f.service.prepare({ type: 'binding.disconnect', id: skill.id, clientId: 'qoder' })).conflicts.length);
  await f.apply({ type: 'binding.adopt', id: skill.id, clientId: 'qoder' });
  await f.apply({ type: 'binding.disconnect', id: skill.id, clientId: 'qoder' }); await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(f.clientRoots.qoder, 'skills', 'mine.txt'), 'utf8'), 'preserve');
});

test('external symlinks and same-name entities are preserved; path traversal is refused', async t => {
  const f = await fixture(t); await f.apply({ type: 'skill.create', directory: 'example', content: content() });
  const skill = (await f.service.state(true)).skills[0];
  const outside = path.join(f.temp, 'private.txt'); await fs.writeFile(outside, 'private');
  await fs.symlink(outside, path.join(f.agentsRoot, 'skills', 'example', 'linked.txt'));
  await assert.rejects(f.service.prepare({ type: 'skill.update', id: skill.id, file: 'linked.txt', content: 'bad' }), /软链接/);
  await assert.rejects(f.service.prepare({ type: 'skill.update', id: skill.id, file: '../private.txt', content: 'bad' }), /路径/);
  const binary = path.join(f.agentsRoot, 'skills/example/asset.bin'), bytes = Buffer.from([255, 216, 0, 1]); await fs.writeFile(binary, bytes);
  await assert.rejects(f.service.detail(skill.id, 'asset.bin'), failure => failure.code === 'EXTENSIONS_FILE_BINARY'); assert.deepEqual(await fs.readFile(binary), bytes);
  await fs.mkdir(path.join(f.clientRoots.qoder, 'skills', 'example'), { recursive: true });
  await fs.writeFile(path.join(f.clientRoots.qoder, 'skills', 'example', 'mine.txt'), 'untouched');
  const plan = await f.service.prepare({ type: 'binding.connect', id: skill.id, clientId: 'qoder' }); assert.ok(plan.conflicts.length);
  await assert.rejects(f.service.apply({ requestId: 'conflict-test', expectedVersion: plan.expectedVersion, planId: plan.planId, action: plan.normalizedAction }), /存在其他内容/);
  assert.equal(await fs.readFile(path.join(f.clientRoots.qoder, 'skills', 'example', 'mine.txt'), 'utf8'), 'untouched'); assert.equal(await fs.readFile(outside, 'utf8'), 'private');
  await fs.symlink(f.temp, path.join(f.agentsRoot, 'skills', 'external'));
  const external = await f.service.state(true);
  assert.ok(external.diagnostics.some(d => d.code === 'EXTERNAL_SOURCE'));
  assert.equal(external.skills.some(skill => skill.relativePath === 'external'), false);
});

test('one real skill directory stays one source when shared and client links point at it', async t => {
  const f = await fixture(t);
  const outside = path.join(f.temp, 'vendor', 'ego-browser');
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'SKILL.md'), content('ego-browser', 'vendor'));
  const shared = path.join(f.agentsRoot, 'skills', 'ego-browser');
  await fs.mkdir(path.dirname(shared), { recursive: true });
  await fs.symlink(outside, shared);
  const links = {
    codex: path.join(f.clientRoots.codex, 'skills', 'ego-browser'),
    qoder: path.join(f.clientRoots.qoder, 'skills', 'ego-browser'),
    pi: path.join(f.clientRoots.pi, 'agent/skills', 'ego-browser'),
  };
  for (const [clientId, link] of Object.entries(links)) {
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(clientId === 'pi' ? path.relative(path.dirname(link), shared) : shared, link);
  }
  const state = await f.service.state(true);
  const found = state.skills.filter(skill => skill.relativePath === 'ego-browser');
  assert.equal(found.length, 1);
  const skill = found[0];
  assert.equal(skill.scope, 'shared');
  assert.equal(skill.sourcePath, shared);
  assert.equal(skill.realPath, await fs.realpath(outside));
  assert.equal(skill.readOnly, true);
  assert.equal(skill.valid, true);
  assert.deepEqual(skill.bindings.map(binding => [binding.clientId, binding.state]), [['codex', 'existing'], ['qoder', 'existing'], ['pi', 'existing']]);
  assert.equal(state.diagnostics.some(item => item.id === skill.id && item.code === 'BINDING_CONFLICT'), false);
  assert.equal((await f.service.detail(skill.id)).content, null);
  await assert.rejects(f.service.prepare({ type: 'skill.update', id: skill.id, content: content('ego-browser', 'nope') }), /软链接/);
  assert.equal(await fs.readFile(path.join(outside, 'SKILL.md'), 'utf8'), content('ego-browser', 'vendor'));
  const removal = { type: 'binding.disconnect', id: skill.id, clientId: 'codex', includeExisting: true };
  assert.equal((await f.service.prepare(removal)).conflicts.length, 0);
  await f.apply(removal);
  await assert.rejects(fs.lstat(links.codex), { code: 'ENOENT' });
  await f.apply({ type: 'binding.connect', id: skill.id, clientId: 'codex' });
  assert.equal(await fs.readlink(links.codex), shared);
  assert.equal(await fs.realpath(links.codex), await fs.realpath(outside));
  assert.equal((await f.service.state(true)).skills.find(item => item.id === skill.id).bindings.find(binding => binding.clientId === 'codex').state, 'managed');
  await fs.unlink(links.qoder);
  await fs.symlink(f.temp, links.qoder);
  assert.equal((await f.service.state(true)).skills.find(item => item.id === skill.id).bindings.find(binding => binding.clientId === 'qoder').state, 'conflict');
  const elsewhere = path.join(f.temp, 'vendor', 'shared-copy');
  await fs.mkdir(path.join(elsewhere, 'nested'), { recursive: true });
  await fs.writeFile(path.join(elsewhere, 'SKILL.md'), content('copied', 'same bytes'));
  await fs.mkdir(path.join(f.clientRoots.codex, 'skills'), { recursive: true });
  const codexOnly = path.join(f.clientRoots.codex, 'skills', 'copied');
  const qoderOnly = path.join(f.clientRoots.qoder, 'skills', 'copied');
  await fs.symlink(elsewhere, codexOnly);
  await fs.mkdir(path.dirname(qoderOnly), { recursive: true });
  await fs.symlink(elsewhere, qoderOnly);
  assert.equal((await f.service.state(true)).skills.some(item => item.relativePath === 'copied'), false);
});

test('Skill archive removes owned links, preserves unowned links and restores from the operation with drift checks', async t => {
  const f = await fixture(t); await f.apply({ type: 'skill.create', directory: 'example', content: content() }); const skill = (await f.service.state(true)).skills[0];
  await f.apply({ type: 'binding.connect', id: skill.id, clientId: 'qoder' });
  await fs.mkdir(path.join(f.clientRoots.codex, 'skills'), { recursive: true }); const legacy = path.join(f.clientRoots.codex, 'skills', 'example'); await fs.symlink(path.join(f.agentsRoot, 'skills', 'example'), legacy);
  const archived = await f.apply({ type: 'skill.archive', id: skill.id }); assert.equal((await f.service.state(true)).skills.filter(skill => skill.scope === 'shared').length, 0); assert.ok((await fs.lstat(legacy)).isSymbolicLink());
  await f.apply({ type: 'operation.restore', operationId: archived.operationId }); assert.equal((await f.service.state(true)).skills[0].id, skill.id); assert.ok((await fs.lstat(path.join(f.clientRoots.qoder, 'skills', 'example'))).isSymbolicLink());
  const edited = await f.apply({ type: 'skill.update', id: skill.id, content: content('example', 'changed') });
  await fs.writeFile(path.join(f.agentsRoot, 'skills', 'example', 'SKILL.md'), content('example', 'external edit'));
  const restore = await f.service.prepare({ type: 'operation.restore', operationId: edited.operationId }); assert.ok(restore.conflicts.length);
});

test('MCP credentials remain references; generation is confined to canonical root and cannot overwrite mixed global settings', async t => {
  const f = await fixture(t); const server = { id: 'local', name: '本地服务', transport: 'stdio', command: 'node', args: ['server.mjs'], envRefs: { API_TOKEN: 'API_TOKEN' } };
  await f.apply({ type: 'mcp.save', server });
  for (const clientId of ['codex', 'qoder']) { await fs.mkdir(f.clientRoots[clientId]); await fs.writeFile(path.join(f.clientRoots[clientId], clientId === 'codex' ? 'config.toml' : 'settings.json'), 'my-other-config'); }
  await f.apply({ type: 'mcp.generate', clientId: 'codex' });
  const generated = await f.service.detail('codex'); assert.match(generated.generated.content, /env_vars = \["API_TOKEN"\]/); assert.equal(generated.generated.current, true);
  await assert.rejects(f.service.prepare({ type: 'mcp.generate', clientId: 'qoder' }), /引用形式未验证/);
  await assert.rejects(f.service.prepare({ type: 'mcp.generate', clientId: 'pi' }), /MCP/);
  await assert.rejects(f.service.prepare({ type: 'mcp.save', server: { ...server, env: { TOKEN: 'plaintext' } } }), /字段无效/);
  await assert.rejects(f.service.prepare({ type: 'mcp.save', server: { ...server, id: 123 } }), failure => failure.status === 400);
  await assert.rejects(f.service.prepare({ type: 'mcp.save', server: { ...server, envRefs: { TOKEN: 'DAYLIGHT_AI_TOKEN' } } }), /内部凭据/);
  await assert.rejects(f.service.prepare({ type: 'mcp.save', server: { ...server, args: ['--token=secret'] } }), /凭据/);
  await assert.rejects(f.service.prepare({ type: 'mcp.save', server: { id: 'bad', name: 'bad', transport: 'http', url: 'https://example.test/mcp?token=secret' } }), /凭据/);
  assert.equal(await fs.readFile(path.join(f.clientRoots.codex, 'config.toml'), 'utf8'), 'my-other-config'); assert.equal(await fs.readFile(path.join(f.clientRoots.qoder, 'settings.json'), 'utf8'), 'my-other-config');
  const archived = await f.apply({ type: 'mcp.archive', id: 'local' }); assert.equal((await f.service.state(true)).servers.length, 0);
  await f.apply({ type: 'operation.restore', operationId: archived.operationId }); assert.equal((await f.service.state(true)).servers[0].id, 'local');
});

test('idempotent receipts survive service restart, changed action/preview/external file reject without overwrite', async t => {
  const f = await fixture(t), action = { type: 'skill.create', directory: 'example', content: content() }, plan = await f.service.prepare(action);
  const request = { requestId: 'repeat-request-id', expectedVersion: plan.expectedVersion, planId: plan.planId, action: plan.normalizedAction };
  const applied = await f.service.apply(request); assert.deepEqual(await f.service.apply(request), applied);
  assert.deepEqual(await f.service.apply({ action: { content: request.action.content, directory: request.action.directory, type: request.action.type }, planId: request.planId, expectedVersion: request.expectedVersion, requestId: request.requestId }), applied);
  const second = await createExtensionsService({ agentsRoot: f.agentsRoot, clientRoots: f.clientRoots, home: f.temp, environment: f.environment }); t.after(() => second.close()); assert.deepEqual(await second.apply(request), applied);
  await assert.rejects(second.apply({ ...request, action: { ...action, content: content('example', 'different') } }), /其他变更/);
  const skill = (await f.service.state(true)).skills[0], edit = await f.service.prepare({ type: 'skill.update', id: skill.id, content: content('example', 'proposal') });
  await fs.writeFile(path.join(f.agentsRoot, 'skills', 'example', 'SKILL.md'), content('example', 'external'));
  await assert.rejects(f.service.apply({ requestId: 'stale-preview', expectedVersion: edit.expectedVersion, planId: edit.planId, action: edit.normalizedAction }), /已变化/);
  assert.match(await fs.readFile(path.join(f.agentsRoot, 'skills', 'example', 'SKILL.md'), 'utf8'), /external$/);
});
test('a scan that overlaps a saved source cannot publish its obsolete snapshot after invalidation', async t => {
  const f = await fixture(t); await f.apply({ type: 'skill.create', directory: 'example', content: content() });
  let release, entered, delayed = true;
  const blocked = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
  const catalog = createCatalog({ root: f.agentsRoot, clients: [{ id: 'qoder', name: 'Qoder', skillMode: 'symlink', skillsRoot: path.join(f.clientRoots.qoder, 'skills'), detect: async () => {
    if (delayed) { delayed = false; entered(); await gate; } return { installed: false };
  } }], environment: { PATH: '' } });
  const ongoing = catalog.state(true); await blocked;
  await fs.writeFile(path.join(f.agentsRoot, 'skills/example/SKILL.md'), content('example', 'newly saved'));
  catalog.invalidate(); const afterWrite = catalog.state(true); release();
  const [first, second] = await Promise.all([ongoing, afterWrite]);
  assert.equal(first.version, second.version); assert.equal(first.skills[0].revision, (await f.service.state(true)).skills[0].revision);
});
test('MCP writes cannot exceed the readable master limit or overwrite a malformed master', async t => {
  const f = await fixture(t), master = path.join(f.agentsRoot, 'mcp/servers.json'); await fs.mkdir(path.dirname(master), { recursive: true });
  const server = id => ({ id, name: id, transport: 'http', url: 'http://127.0.0.1:1/mcp' });
  const original = JSON.stringify({ schemaVersion: 1, servers: Array.from({ length: 500 }, (_, index) => server('server-' + index)) }); await fs.writeFile(master, original);
  await assert.rejects(f.service.prepare({ type: 'mcp.save', server: server('one-more') }), /500/); assert.equal(await fs.readFile(master, 'utf8'), original);
  await fs.writeFile(master, 'invalid-but-preserved'); await assert.rejects(f.service.prepare({ type: 'mcp.save', server: server('one-more') }), /修复 MCP/);
  assert.equal(await fs.readFile(master, 'utf8'), 'invalid-but-preserved');
});
test('minimal desktop PATH still discovers an installed CLI without executing it', async t => {
  const f = await fixture(t), binary = path.join(f.temp, '.local/bin/qodercli'); await fs.mkdir(path.dirname(binary), { recursive: true });
  const marker = path.join(f.temp, 'must-not-run'); await fs.writeFile(binary, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
  const qoder = clientRegistry({ home: f.temp, clientRoots: f.clientRoots, environment: { PATH: '/usr/bin:/bin' } }).find(client => client.id === 'qoder');
  const detected = await qoder.detect(); assert.equal(detected.installed, true); assert.equal(detected.executable, binary); assert.equal(detected.runtimeVerified, false);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
});

test('Codex reports its primary directory separately from shared Skills and respects CODEX_HOME', async t => {
  const f = await fixture(t);
  const registry = options => clientRegistry({ home: f.temp, environment: { PATH: '', ...options.environment }, ...options }).find(client => client.id === 'codex');
  const standard = registry({}); assert.equal(standard.root, path.join(f.temp, '.codex')); assert.match(standard.note, /主目录 ~\/.codex/);
  const custom = registry({ environment: { CODEX_HOME: path.join(f.temp, 'custom-codex') } });
  assert.equal(custom.root, path.join(f.temp, 'custom-codex')); assert.equal(custom.skillsRoot, path.join(custom.root, 'skills'));
  assert.match(custom.note, /custom-codex/); assert.equal(custom.skillMode, 'symlink');
  assert.equal(registry({ environment: { CODEX_HOME: custom.root }, clientRoots: f.clientRoots }).root, f.clientRoots.codex);
  const state = await f.service.state(true), detail = await f.service.detail('codex');
  assert.equal(state.clients.find(client => client.id === 'codex').root, f.clientRoots.codex);
  assert.equal(detail.root, f.clientRoots.codex); assert.equal(state.root, f.agentsRoot);
  await assert.rejects(fs.stat(f.clientRoots.codex), { code: 'ENOENT' });
  const pi = options => clientRegistry({ home: f.temp, environment: { PATH: '', ...options?.environment }, ...options }).find(client => client.id === 'pi');
  assert.equal(pi().root, path.join(f.temp, '.pi')); assert.equal(pi().skillsRoot, path.join(f.temp, '.pi/agent/skills'));
  const override = path.join(f.temp, 'custom-pi-agent');
  assert.equal(pi({ environment: { PI_CODING_AGENT_DIR: override } }).skillsRoot, path.join(override, 'skills'));
});

test('CLI registration is read-only until applied, persists on restart and joins Skill bindings and MCP generation', async t => {
  const f = await fixture(t, { selectClients: false }), binary = path.join(f.temp, 'custom-command'), marker = path.join(f.temp, 'must-not-execute');
  await fs.writeFile(binary, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
  const client = { id: 'client_local', name: '本地 CLI', command: binary, root: path.join(f.temp, '.custom'), skillsDirectory: 'agent/skills', mcpFormat: 'toml' }, action = { type: 'client.save', client };
  const plan = await f.service.prepare(action); assert.equal(plan.conflicts.length, 0);
  await assert.rejects(fs.stat(f.agentsRoot), { code: 'ENOENT' }); await assert.rejects(fs.stat(client.root), { code: 'ENOENT' });
  const registered = await f.apply(action); assert.deepEqual(registered.changedIds, [client.id]);
  assert.equal((await fs.stat(path.join(f.agentsRoot, 'daylight/clients.json'))).mode & 0o777, 0o600);
  const second = await createExtensionsService({ agentsRoot: f.agentsRoot, clientRoots: f.clientRoots, home: f.temp, environment: f.environment }); t.after(() => second.close());
  const installed = (await second.state(true)).clients.find(item => item.id === client.id); assert.equal(installed.custom, true); assert.equal(installed.installed, true); assert.equal(installed.skillsRoot, path.join(client.root, client.skillsDirectory));
  assert.equal((await second.detail(client.id)).kind, 'client');
  await f.apply({ type: 'skill.create', directory: 'example', content: content() }); const skill = (await second.state(true)).skills[0];
  assert.equal(skill.bindings.find(binding => binding.clientId === client.id).state, 'not_connected');
  await f.apply({ type: 'binding.connect', id: skill.id, clientId: client.id }); const link = path.join(client.root, client.skillsDirectory, 'example');
  assert.equal(await fs.realpath(link), path.join(f.agentsRoot, 'skills/example'));
  await f.apply({ type: 'mcp.save', server: { id: 'local', name: 'local', transport: 'stdio', command: 'node', args: ['server.mjs'] } });
  await f.apply({ type: 'mcp.generate', clientId: client.id }); assert.match((await f.service.detail(client.id)).generated.content, /\[mcp_servers\.(?:"local"|local)\]/);
  await assert.rejects(fs.stat(path.join(client.root, 'config.toml')), { code: 'ENOENT' }); await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  await f.apply({ type: 'client.save', client: { ...client, name: '已改名' } }); assert.equal((await f.service.detail(client.id)).name, '已改名');
  assert.ok((await f.service.prepare({ type: 'client.save', client: { ...client, root: path.join(f.temp, '.other') } })).conflicts.length);
  assert.ok((await f.service.prepare({ type: 'client.remove', clientId: client.id })).conflicts.length);
  assert.ok((await f.service.prepare({ type: 'operation.restore', operationId: registered.operationId })).conflicts.length, 'restoring registration cannot orphan a later managed link');
  await f.apply({ type: 'binding.disconnect', id: skill.id, clientId: client.id });
  const removed = await f.apply({ type: 'client.remove', clientId: client.id }); assert.ok(!(await second.state(true)).clients.some(item => item.id === client.id));
  assert.equal(await fs.readFile(path.join(f.agentsRoot, 'skills/example/SKILL.md'), 'utf8'), content()); assert.ok((await fs.stat(binary)).isFile());
  await f.apply({ type: 'operation.restore', operationId: removed.operationId }); assert.equal((await f.service.detail(client.id)).name, '已改名');
});

test('CLI registration refuses duplicate destinations, master aliases, traversal and shell arguments without writes', async t => {
  const f = await fixture(t, { selectClients: false }), client = { id: 'client_local', name: '本地 CLI', command: 'localcli', root: path.join(f.temp, '.custom'), skillsDirectory: 'skills', mcpFormat: 'none' };
  for (const [changed, message] of [
    [{ name: 'codex' }, /重复/], [{ root: f.clientRoots.codex }, /重复/], [{ root: f.agentsRoot }, /主来源/],
    [{ skillsDirectory: '../skills' }, /相对目录/], [{ root: '/' }, /根目录/], [{ command: 'localcli --flag' }, /命令/], [{ id: 'codex' }, /ID/], [{ arbitrary: true }, /登记/], [{ mcpFormat: 'yaml' }, /格式/],
  ]) await assert.rejects(f.service.prepare({ type: 'client.save', client: { ...client, ...changed } }), message);
  await fs.mkdir(f.agentsRoot); const alias = path.join(f.temp, 'source-alias'); await fs.symlink(f.agentsRoot, alias);
  await assert.rejects(f.service.prepare({ type: 'client.save', client: { ...client, root: alias } }), /主来源/);
  await fs.mkdir(f.clientRoots.codex); const duplicate = path.join(f.temp, 'codex-alias'); await fs.symlink(f.clientRoots.codex, duplicate);
  await assert.rejects(f.service.prepare({ type: 'client.save', client: { ...client, root: duplicate } }), /重复/);
  await assert.rejects(f.service.prepare({ type: 'client.remove', clientId: 'codex' }), /内置/);
  await assert.rejects(fs.stat(path.join(f.agentsRoot, 'daylight')), { code: 'ENOENT' });
});

test('invalid CLI files are preserved and block registration/link writes while other sources remain manageable', async t => {
  const f = await fixture(t), file = path.join(f.agentsRoot, 'daylight/clients.json'); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'invalid-preserved');
  const state = await f.service.state(true); assert.equal(state.clientsValid, false); assert.ok(state.diagnostics.some(issue => issue.code === 'CLIENTS_FORMAT')); assert.deepEqual(state.clients, []);
  await assert.rejects(f.service.detail('codex'), { status: 404 });
  await f.apply({ type: 'skill.create', directory: 'example', content: content() }); const skill = (await f.service.state(true)).skills[0];
  await assert.rejects(f.service.prepare({ type: 'binding.connect', id: skill.id, clientId: 'codex' }), /登记配置/);
  await assert.rejects(f.service.prepare({ type: 'client.save', client: {} }), /修复 CLI/); assert.equal(await fs.readFile(file, 'utf8'), 'invalid-preserved');
  await assert.rejects(fs.stat(f.clientRoots.codex), { code: 'ENOENT' }); assert.equal((await f.service.detail(skill.id)).content, content());
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, clients: [], selectedClients: ['codex'] }));
  const recovered = await f.service.state(true);
  assert.equal(recovered.clientsValid, true);
  assert.deepEqual(recovered.clients.map(client => client.id), ['codex', 'qoder', 'pi']);
  assert.deepEqual(recovered.skills[0].bindings.map(binding => binding.clientId), ['codex']);
});

test('CLI unregister preserves existing unowned links and safely removes missing owned records', async t => {
  const f = await fixture(t), client = { id: 'client_local', name: '本地 CLI', command: 'localcli', root: path.join(f.temp, '.custom') };
  const registered = await f.apply({ type: 'client.save', client });
  await f.apply({ type: 'skill.create', directory: 'example', content: content() }); const skill = (await f.service.state(true)).skills[0], link = path.join(client.root, 'skills/example');
  await f.apply({ type: 'binding.connect', id: skill.id, clientId: client.id }); await fs.unlink(link);
  const removed = await f.apply({ type: 'client.remove', clientId: client.id }); assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.agentsRoot, 'daylight/bindings.json'), 'utf8')).bindings, []);
  await f.apply({ type: 'operation.restore', operationId: removed.operationId });
  await f.apply({ type: 'client.remove', clientId: client.id }); await f.apply({ type: 'client.save', client });
  await fs.symlink(path.join(f.agentsRoot, 'skills/example'), link);
  await f.apply({ type: 'client.remove', clientId: client.id }); assert.ok((await fs.lstat(link)).isSymbolicLink());
  assert.equal((await f.service.operation(registered.operationId)).status, 'applied');
});

test('reviewed removal of an existing correct link preserves the source and can restore the exact link', async t => {
  const f = await fixture(t); await f.apply({ type: 'skill.create', directory: 'example', content: content() });
  const skill = (await f.service.state(true)).skills[0], source = path.join(f.agentsRoot, 'skills/example'), link = path.join(f.clientRoots.qoder, 'skills/example');
  await fs.mkdir(path.dirname(link), { recursive: true });
  for (const target of [source, path.relative(path.dirname(link), source)]) {
    await fs.symlink(target, link);
    assert.ok((await f.service.prepare({ type: 'binding.disconnect', id: skill.id, clientId: 'qoder' })).conflicts.length);
    const action = { type: 'binding.disconnect', id: skill.id, clientId: 'qoder', includeExisting: true }, plan = await f.service.prepare(action);
    assert.equal(plan.conflicts.length, 0); assert.equal(await fs.readlink(link), target, 'preview does not remove the link');
    assert.match(plan.impact.join('\n'), /主 Skill 和其他软件保持原样/);
    const receipt = await f.apply(action); await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(source, 'SKILL.md'), 'utf8'), content());
    await f.apply({ type: 'operation.restore', operationId: receipt.operationId }); assert.equal(await fs.readlink(link), target);
    await fs.unlink(link);
  }
  await assert.rejects(f.service.prepare({ type: 'binding.disconnect', id: skill.id, clientId: 'qoder', includeExisting: 'true' }), /布尔值/);
});

test('explicit existing-link removal still blocks other targets, entities and externally changed owned links', async t => {
  const f = await fixture(t); await f.apply({ type: 'skill.create', directory: 'example', content: content() });
  const skill = (await f.service.state(true)).skills[0], source = path.join(f.agentsRoot, 'skills/example'), link = path.join(f.clientRoots.qoder, 'skills/example');
  const action = { type: 'binding.disconnect', id: skill.id, clientId: 'qoder', includeExisting: true };
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(f.temp, link); assert.ok((await f.service.prepare(action)).conflicts.length); assert.equal(await fs.readlink(link), f.temp); await fs.unlink(link);
  await fs.mkdir(link); assert.ok((await f.service.prepare(action)).conflicts.length); assert.ok((await fs.stat(link)).isDirectory()); await fs.rmdir(link);
  await f.apply({ type: 'binding.connect', id: skill.id, clientId: 'qoder' });
  await fs.unlink(link); const relative = path.relative(path.dirname(link), source); await fs.symlink(relative, link);
  assert.ok((await f.service.prepare(action)).conflicts.length, 'includeExisting cannot bypass a changed owned link');
  assert.equal(await fs.readlink(link), relative);
  await f.apply({ type: 'binding.adopt', id: skill.id, clientId: 'qoder' }); await f.apply(action); await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
});

test('only first-level Skills are discovered; internal modules and vendor Skills stay inside their parent', async t => {
  const f = await fixture(t), directory = path.join(f.agentsRoot, 'skills/development/modules/huichuan-code/vendor/ad-online-dev');
  await fs.mkdir(directory, { recursive: true }); await fs.writeFile(path.join(directory, 'SKILL.md'), content('ad-online-dev'));
  await fs.writeFile(path.join(f.agentsRoot, 'skills/development/SKILL.md'), content('development'));
  await fs.writeFile(path.join(f.agentsRoot, 'skills/SKILL.md'), content('not-a-child'));
  const state = await f.service.state(true); assert.equal(state.skills.length, 1); assert.equal(state.skills[0].name, 'development'); assert.equal(state.skills[0].relativePath, 'development');
  assert.equal(state.diagnostics.filter(issue => issue.code === 'SCAN_LIMIT').length, 0);
  await f.apply({ type: 'binding.connect', id: state.skills[0].id, clientId: 'codex' });
  assert.equal(await fs.realpath(path.join(f.clientRoots.codex, 'skills/development')), path.join(f.agentsRoot, 'skills/development'));
  await assert.rejects(fs.stat(path.join(f.clientRoots.codex, 'skills/ad-online-dev')), { code: 'ENOENT' });
});

test('deep internal directories and invalid nested metadata do not create independent Skills or scan warnings', async t => {
  const f = await fixture(t);
  for (const branch of ['a', 'b']) await fs.mkdir(path.join(f.agentsRoot, 'skills', branch, ...Array.from({ length: 33 }, (_, i) => 'd' + i)), { recursive: true });
  await fs.writeFile(path.join(f.agentsRoot, 'skills/a/d0/SKILL.md'), 'invalid nested metadata');
  const directory = path.join(f.agentsRoot, 'skills/z-valid'); await fs.mkdir(directory); await fs.writeFile(path.join(directory, 'SKILL.md'), content());
  const state = await f.service.state(true), issues = state.diagnostics.filter(issue => issue.code === 'SCAN_LIMIT');
  assert.equal(state.skills.length, 1); assert.equal(issues.length, 0); assert.equal(state.diagnostics.length, 0);
});

test('directory count remains bounded with one diagnostic for unscanned sources', async t => {
  const f = await fixture(t), base = path.join(f.agentsRoot, 'skills'); await fs.mkdir(base, { recursive: true });
  for (let i = 0; i < 5001; i++) await fs.mkdir(path.join(base, 'd' + String(i).padStart(4, '0')));
  const issues = (await f.service.state(true)).diagnostics.filter(issue => issue.code === 'SCAN_LIMIT');
  assert.equal(issues.length, 1); assert.equal(issues[0].reason, 'directories'); assert.equal(issues[0].limit, 5000); assert.ok(issues[0].path.startsWith('skills/'));
});
