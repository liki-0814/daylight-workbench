import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';
import { commandEnvironment } from '../fixtures/extensions/commands.mjs';
import { fixtureState } from '../test/fixtures.mjs';

const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'daylight-extension-benchmark-'))), agentsRoot = path.join(temporary, 'agents');
let server;
try {
  for (let offset = 0; offset < 1000; offset += 40) await Promise.all(Array.from({ length: 40 }, async (_, index) => {
    const name = 'skill-' + (offset + index), directory = path.join(agentsRoot, 'skills', name);
    await fs.mkdir(directory, { recursive: true }); await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: ' + name + '\ndescription: 合成规模验收\n---\nPublic fixture');
  }));
  await fs.mkdir(path.join(agentsRoot, 'mcp'), { recursive: true });
  await fs.writeFile(path.join(agentsRoot, 'mcp', 'servers.json'), JSON.stringify({ schemaVersion: 1, servers: Array.from({ length: 100 }, (_, index) => ({ id: 'server-' + index, name: 'Server ' + index, transport: 'http', url: 'http://127.0.0.1:1/mcp', headerRefs: {} })) }));
  const dataDir = path.join(temporary, 'data'); await fs.mkdir(dataDir); await fs.writeFile(path.join(dataDir, 'state.json'), JSON.stringify({ version: 0, state: fixtureState() }));
  server = await createTaskWorkbench(dataDir, { extensionsOptions: { home: temporary, agentsRoot, clientRoots: Object.fromEntries(['codex', 'qoder', 'pi'].map(id => [id, path.join(temporary, id)])), environment: await commandEnvironment(temporary), cacheMs: 60000 } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port, token = (await (await fetch(base + '/api/state')).json()).token;
  const read = async (route, body) => { const response = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { 'X-Workbench-Token': token, Origin: base }, ...(body ? { body: JSON.stringify(body) } : {}) }); const result = await response.json(); if (!response.ok) throw new Error(JSON.stringify(result)); return result; };
  const p95 = values => [...values].sort((a, b) => a - b)[Math.floor(values.length * .95)];
  const sample = async (route, count = 100) => { const times = []; for (let index = 0; index < count; index++) { const start = performance.now(); await read(route); times.push(performance.now() - start); } return times; };
  await sample('/api/state', 20); const baseline = await sample('/api/state', 200);
  const started = performance.now(); const state = await read('/api/extensions/state'); const coldMs = performance.now() - started;
  const cached = await sample('/api/extensions/state', 60);
  const [refreshed, loaded] = await Promise.all([read('/api/extensions/refresh', {}), sample('/api/state', 300)]);
  for (const snapshot of [state, refreshed]) {
    assert.equal(snapshot.skills.length, 1000);
    assert.equal(snapshot.servers.length, 100);
  }
  const baselineMs = p95(baseline), scanningMs = p95(loaded);
  const report = {
    skills: state.skills.length, mcp: state.servers.length, coldMs, cachedP95Ms: p95(cached),
    taskBaselineP95Ms: baselineMs, taskScanningP95Ms: scanningMs, taskP95ChangePercent: (scanningMs / baselineMs - 1) * 100,
    measuredAt: new Date().toISOString(), scope: 'Node loopback HTTP with synthetic sources. No MCP execution, native startup or browser timing.',
  };
  const output = path.resolve(process.argv[2] || '.local/verification/extensions/performance.json'); await fs.mkdir(path.dirname(output), { recursive: true }); await fs.writeFile(output, JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
} finally { await closeWorkbench(server); await fs.rm(temporary, { recursive: true, force: true }); }
