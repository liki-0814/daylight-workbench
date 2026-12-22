import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { commandEnvironment } from '../fixtures/extensions/commands.mjs';
import { closeWorkbench, createTaskWorkbench } from '../fixtures/workbench.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../skills/daylight-workbench/scripts/workbench.py', import.meta.url));
const mcp = fileURLToPath(new URL('../fixtures/extensions/mcp-server.mjs', import.meta.url));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'daylight-skill-')));
  const dataDir = path.join(home, 'data'), piDir = path.join(home, 'pi', 'agent');
  const clientRoots = Object.fromEntries(['codex', 'qoder', 'pi'].map(id => [id, path.join(home, id)]));
  const provider = {
    listModels: async () => [{ id: 'fixture', enabled: true, provider: 'qoder', displayName: 'Fixture' }],
    execute: t.mock.fn(() => assert.fail('unexpected inference')),
  };
  const server = await createTaskWorkbench(dataDir, {
    proxyOptions: { provider, piOptions: { piDir, getInfo: async () => ({ installed: true, version: 'test' }) } },
    extensionsOptions: { agentsRoot: path.join(home, 'agents'), clientRoots, home, environment: await commandEnvironment(home) },
  });
  t.after(async () => {
    await closeWorkbench(server);
    await rm(home, { recursive: true, force: true });
    assert.equal(provider.execute.mock.callCount(), 0);
  });
  const url = 'http://127.0.0.1:' + await listen(server);
  const token = (await readFile(path.join(dataDir, 'agent-token'), 'utf8')).trim();
  async function cli(args, input) {
    const request = run('python3', [script, '--url', url, '--data-dir', dataDir, ...args], { timeout: 15000 });
    request.child.stdin.end(JSON.stringify(input));
    const { stdout, stderr, code } = await request.catch(error => {
      if (error.code !== 1) throw error;
      return error;
    });
    assert.ok(!stdout.includes(token) && !stderr.includes(token), 'agent credential leaked');
    if (code) {
      const detail = JSON.parse(stderr);
      throw Object.assign(new Error(detail.error), detail);
    }
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  }
  return { home, piDir, cli };
}

describe('isolated Skill CLI sessions', { concurrency: 4 }, () => {
  test('Skill capabilities, reviewed extension edits, probe cancellation and stdio tools/list', async t => {
    const { cli, home } = await fixture(t);
    const { extensions, proxy } = await cli(['capabilities']);
    assert.equal(extensions.refresh, 'POST /api/v1/extensions/refresh');
    assert.equal(extensions.diagnostics, 'GET /api/v1/extensions/diagnostics');
    assert.equal(extensions.probes, 'POST /api/v1/extensions/probes | GET/DELETE /api/v1/extensions/probes/:id');
    assert.equal(proxy.test, 'POST /api/v1/proxy/test');
    assert.equal(proxy.requests, 'POST /api/v1/proxy/requests');
    async function apply(action) {
      const plan = await cli(['extensions-prepare', '--file', '-'], action);
      assert.deepEqual(plan.conflicts, []);
      const result = await cli(['extensions-apply', '--file', '-', '--expected-version', plan.expectedVersion,
        '--plan-id', plan.planId, '--request-id', randomUUID()], plan.normalizedAction);
      assert.equal(result.status, 'applied');
      return result;
    }
    assert.deepEqual((await cli(['extensions-state'])).skills, []);
    const content = '---\nname: sample\ndescription: Isolated fixture\n---\n';
    const created = await apply({ type: 'skill.create', directory: 'sample', content });
    assert.equal((await cli(['extension-operation', '--id', created.operationId])).status, 'applied');
    const [skill] = (await cli(['extensions-refresh'])).skills;
    await apply({ type: 'skill.update', id: skill.id, content: content + 'Updated\n' });
    assert.equal((await cli(['extension-detail', '--id', skill.id])).content, content + 'Updated\n');
    assert.ok(Array.isArray((await cli(['extensions-diagnostics'])).diagnostics));

    const log = path.join(home, 'calls');
    const server = { id: 'shared', name: 'Fixture', transport: 'stdio', command: process.execPath, args: [mcp, log] };
    await apply({ type: 'mcp.save', server: { ...server, args: [mcp, log, 'slow'] } });
    const { version } = await cli(['extensions-refresh']);
    const start = ['extension-probe-start', '--id', server.id, '--expected-version'];
    await assert.rejects(cli([...start, created.version]), { httpStatus: 409 });
    const probe = await cli([...start, version]);
    assert.equal((await cli(['extension-probe-get', '--id', probe.id])).status, 'running');
    assert.equal((await cli(['extension-probe-cancel', '--id', probe.id])).status, 'cancelled');
    await apply({ type: 'mcp.save', server });
    const { probeId, operationId } = await apply({ type: 'mcp.probe', id: server.id });
    assert.equal(probeId, operationId);
    let report;
    const deadline = Date.now() + 10000;
    do {
      report = await cli(['extension-probe-get', '--id', probeId]);
    } while (!report.finishedAt && Date.now() < deadline);
    assert.equal(report.status, 'succeeded', report.message);
    assert.deepEqual(report.tools.map(tool => tool.name), ['first', 'second']);
    assert.doesNotMatch(await readFile(log, 'utf8'), /tools\/call/);
  });

  test('Skill checks both source and local proxy catalogs without inference', async t => {
    const { cli } = await fixture(t);
    assert.ok((await cli(['proxy-state'])).sources.some(s => s.id === 'qoder'));
    assert.equal((await cli(['proxy-discover', '--source', 'qoder'])).models[0].id, 'fixture');
    assert.equal((await cli(['proxy-test', '--source', 'qoder'])).ok, true);
    await assert.rejects(cli(['proxy-test']), /请先开启代理/);
    const reserve = http.createServer(), port = await listen(reserve);
    await new Promise(resolve => reserve.close(resolve));
    for (const action of [{ type: 'service.settings', port, autoStart: false }, { type: 'service.enabled', enabled: true }]) {
      const { version } = await cli(['proxy-state']);
      const draft = await cli(['proxy-prepare', '--file', '-'], action);
      const result = await cli(['proxy-apply', '--file', '-', '--expected-version', version, '--request-id', randomUUID()], draft.action);
      assert.equal(result.ok, true);
    }
    assert.equal((await cli(['proxy-test'])).ok, true);
    assert.deepEqual((await cli(['proxy-requests', '--limit', '5'])).records, []);
    assert.equal((await cli(['proxy-read', '--resource', 'qoder.login'])).port, port);
  });

  test('Pi uses its own version for preview, sync, replay, automatic mode and restore', async t => {
    const { cli, piDir, home } = await fixture(t);
    const api = 'openai-responses';
    const apply = (action, version, id = randomUUID()) =>
      cli(['proxy-apply', '--file', '-', '--expected-version', version, '--request-id', id], action);
    const initial = await cli(['pi-state', '--api', api, '--refresh']);
    assert.equal(initial.pi.directory, piDir);
    const read = await cli(['proxy-read', '--resource', 'pi.state', '--options-file', '-'], { api });
    assert.equal(read.version, initial.version);
    const modelsPath = path.join(piDir, 'models.json');
    const modelOverrides = { fixture: { input: ['text', 'image'] } };
    const config = await cli(['proxy-prepare', '--file', '-'], { type: 'pi.configuration', options: { api, modelOverrides } });
    assert.equal((await apply(config.action, initial.version)).ok, true);
    await assert.rejects(readFile(modelsPath), { code: 'ENOENT' });
    const state = await cli(['pi-state', '--api', api]);
    assert.deepEqual(state.models[0].overrides, modelOverrides.fixture);
    const options = { api, defaultModel: 'fixture' };
    const optionsFile = path.join(home, 'options.json');
    await writeFile(optionsFile, JSON.stringify({ api: 'overridden', defaultModel: 'fixture' }));
    const plan = await cli(['pi-prepare', '--api', api, '--file', optionsFile]);
    assert.equal(plan.version, state.version);
    assert.equal(plan.settings.defaultModel, 'fixture');
    const draft = await cli(['proxy-prepare', '--file', '-'], { type: 'pi.apply', options });
    assert.equal(draft.version, state.version);
    await assert.rejects(apply(draft.action, (await cli(['proxy-state'])).version), { httpStatus: 409 });
    const id = randomUUID();
    assert.equal((await apply(draft.action, state.version, id)).ok, true);
    assert.equal((await apply(draft.action, state.version, id)).replayed, true);
    await assert.rejects(apply(draft.action, state.version), { httpStatus: 409 });
    const [model] = JSON.parse(await readFile(modelsPath, 'utf8')).providers.daylight.models;
    assert.equal(model.id, 'fixture');
    assert.deepEqual(model.input, modelOverrides.fixture.input);
    let current = await cli(['pi-state']);
    assert.equal(current.pi.defaultModel, 'fixture');
    for (const action of [{ type: 'pi.automatic', options: { enabled: true } }, { type: 'pi.restore', options: {} }]) {
      assert.equal(current.pi.canRestore, true);
      const next = await cli(['proxy-prepare', '--file', '-'], action);
      assert.equal(next.version, current.version);
      assert.equal((await apply(next.action, current.version)).ok, true);
      current = await cli(['pi-state']);
      assert.equal(current.automatic.enabled, action.type === 'pi.automatic');
    }
    await assert.rejects(readFile(modelsPath), { code: 'ENOENT' });
  });

  test('Skill rejects unsafe inputs, invalid credentials and missing capabilities before dispatch', async t => {
    const { cli, home } = await fixture(t);
    await writeFile(path.join(home, 'agent-token'), '0'.repeat(64), { mode: 0o600 });
    await assert.rejects(cli(['--data-dir', home, 'pi-state']), { httpStatus: 401 });
    await assert.rejects(cli(['--url', 'http://example.invalid:1234', 'proxy-state']), /127\.0\.0\.1/);
    for (const limit of ['0', '1001']) await assert.rejects(cli(['proxy-requests', '--limit', limit]), /1–1000/);
    await assert.rejects(cli(['extension-probe-get', '--id', '../state']), /ID 无效/);
    await assert.rejects(cli(['proxy-test', '--source', 'bad/id']), /ID 无效/);
    await assert.rejects(cli(['proxy-read', '--resource', 'pi.state', '--options-file', '-'], []), /JSON 对象/);
    await assert.rejects(cli(['pi-prepare', '--file', '-'], null), /JSON 对象/);
    const paths = [];
    const old = http.createServer((req, res) => {
      paths.push(req.url);
      res.end(JSON.stringify({ proxy: { state: 'GET /api/v1/proxy/state' } }));
    });
    const url = 'http://127.0.0.1:' + await listen(old);
    t.after(() => new Promise(resolve => old.close(resolve)));
    const commands = ['proxy-test', 'proxy-requests', 'pi-state', 'pi-prepare', 'extensions-refresh'];
    for (const command of commands) await assert.rejects(cli(['--url', url, command]), /升级/);
    assert.deepEqual(paths, commands.map(() => '/api/v1/capabilities'));
  });
});
