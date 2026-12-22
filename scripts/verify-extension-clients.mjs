import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { commandEnvironment } from '../fixtures/extensions/commands.mjs';
import { createExtensionsService } from '../extensions/service.mjs';

async function commandPath(home, fixture) {
  if (fixture) return (await commandEnvironment(home)).PATH;
  const bin = path.join(home, 'bin');
  await fs.mkdir(bin);
  for (const [id, command] of Object.entries({ codex: 'codex', pi: 'pi', qoder: 'qodercli' })) {
    const configured = process.env['DAYLIGHT_' + id.toUpperCase() + '_EXECUTABLE'];
    if (configured) await fs.symlink(path.resolve(configured), path.join(bin, command));
  }
  return [bin, process.env.PATH, path.join(os.homedir(), '.npm-global/bin'), path.join(os.homedir(), '.local/bin')].filter(Boolean).join(path.delimiter);
}

const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'daylight-extension-clients-')));
const home = path.join(temporary, 'home'), cwd = path.join(temporary, 'project');
await fs.mkdir(home); await fs.mkdir(cwd);
const fixture = process.argv.slice(2).includes('--fixture');
const agentsRoot = path.join(home, '.agents');
const clientRoots = { codex: path.join(home, '.codex'), qoder: path.join(home, '.qoder'), pi: path.join(home, '.pi') };
const environment = {
  HOME: home, CODEX_HOME: clientRoots.codex, PI_CODING_AGENT_DIR: path.join(clientRoots.pi, 'agent'),
  QODER_CONFIG_DIR: clientRoots.qoder, QODER_CLI_HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  PATH: await commandPath(home, fixture),
};
const targets = {
  codex: path.join(clientRoots.codex, 'skills'),
  pi: path.join(environment.PI_CODING_AGENT_DIR, 'skills'),
  qoder: path.join(clientRoots.qoder, 'skills'),
};
const name = 'daylight-discovery-fixture', results = [];
const version = async binary => (await promisify(execFile)(binary, ['--version'], { env: environment, cwd, timeout: 10000 })).stdout.trim().split('\n')[0];
function rpc(binary, args) {
  const child = spawn(binary, args, { env: environment, cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise(resolve => child.once('close', resolve));
  let id = 0, buffer = ''; const requests = new Map();
  child.stdout.setEncoding('utf8');
  child.stdin.on('error', () => {});
  const rejectAll = failure => { for (const request of requests.values()) { clearTimeout(request.timer); request.reject(failure); } requests.clear(); };
  child.on('error', rejectAll); child.on('exit', () => rejectAll(new Error('CLI exited before discovery completed')));
  child.stdout.on('data', chunk => {
    buffer += chunk;
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n'), line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let result; try { result = JSON.parse(line); } catch { continue; }
      const request = requests.get(result.id); if (!request) continue;
      requests.delete(result.id); clearTimeout(request.timer);
      result.error || result.success === false ? request.reject(new Error('CLI rejected the discovery request')) : request.resolve(result.result || result.data);
    }
  });
  return {
    send: value => child.stdin.write(JSON.stringify(value) + '\n'),
    call(value) { const key = String(++id); return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { requests.delete(key); reject(new Error('Discovery timed out')); }, 20000);
      requests.set(key, { resolve, reject, timer }); child.stdin.write(JSON.stringify({ id: key, ...value }) + '\n');
    }); },
    async close() {
      if (child.exitCode !== null || child.signalCode) return;
      child.stdin.end(); child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000); await exited; clearTimeout(timer);
    },
  };
}
const service = await createExtensionsService({ home, agentsRoot, clientRoots, environment });
async function apply(action) {
  const plan = await service.prepare(action);
  return service.apply({ requestId: crypto.randomUUID(), expectedVersion: plan.expectedVersion, planId: plan.planId, action: plan.normalizedAction });
}
async function reportsFixture(items, source) {
  for (const item of items) {
    if (item.name !== name || !path.isAbsolute(item.path || '')) continue;
    if (await fs.realpath(item.path).catch(() => null) === source) return true;
  }
  return false;
}
try {
  await apply({ type: 'skill.create', directory: name, content: `---\nname: ${name}\ndescription: Isolated client discovery verification\n---\nPublic fixture\n` });
  const initial = await service.state(true);
  const skill = initial.skills.find(item => item.name === name);
  assert.equal(skill.sourcePath, path.join(agentsRoot, 'skills', name));
  const source = path.join(skill.sourcePath, 'SKILL.md');
  for (const [client, directory] of Object.entries(targets)) {
    let connection, installedVersion, phase = 'binding', authenticationRequired = false;
    try {
      const detected = initial.clients.find(item => item.id === client);
      assert.ok(detected, 'executable missing');
      assert.equal(detected.selected, false);
      const action = { type: 'binding.connect', id: skill.id, clientId: client };
      await assert.rejects(service.prepare(action), { code: 'EXTENSIONS_CLIENT_NOT_SELECTED' });
      await apply({ type: 'client.select', clientId: client, selected: true });
      await apply(action);
      const link = path.join(directory, name);
      assert.ok((await fs.lstat(link)).isSymbolicLink());
      assert.equal(await fs.realpath(link), skill.sourcePath);
      const state = await service.state(true);
      const binding = state.skills.find(item => item.id === skill.id).bindings.find(item => item.clientId === client);
      assert.equal(binding.state, 'managed');
      assert.equal(binding.runtimeVerified, false);
      if (fixture) {
        assert.equal(detected.executable, path.join(environment.PATH, detected.command));
        results.push({ client, status: 'binding_verified', runtimeVerified: false });
        continue;
      }
      phase = 'version';
      const configured = process.env['DAYLIGHT_' + client.toUpperCase() + '_EXECUTABLE'];
      const binary = configured ? path.resolve(configured) : detected.executable;
      if (configured) assert.equal(await fs.realpath(binary), await fs.realpath(detected.executable));
      installedVersion = await version(binary);
      phase = 'startup';
      let discovered;
      if (client === 'codex') {
        connection = rpc(binary, ['app-server']);
        await connection.call({ method: 'initialize', params: { clientInfo: { name: 'daylight-extension-verification', version: '1' }, capabilities: { experimentalApi: true } } }); connection.send({ method: 'initialized' });
        const result = await connection.call({ method: 'skills/list', params: { cwds: [cwd], forceReload: true } });
        discovered = await reportsFixture((result.data || []).flatMap(item => item.skills || []), source);
      } else if (client === 'pi') {
        connection = rpc(binary, ['--mode', 'rpc', '--no-session', '--no-extensions']);
        const result = await connection.call({ type: 'get_commands' });
        discovered = await reportsFixture(result.commands.filter(item => item.source === 'skill' && item.name === 'skill:' + name)
          .map(item => ({ name, path: item.sourceInfo?.path })), source);
      } else {
        const { query, qodercliAuth } = await import('@qoder-ai/qoder-agent-sdk');
        let release; const gate = new Promise(resolve => release = resolve);
        async function* empty() { await gate; }
        const q = query({ prompt: empty(), options: { pathToQoderCLIExecutable: binary, auth: qodercliAuth(), cwd, env: environment, settingSources: ['user'], persistSession: false, stderr: data => { if (/login|auth|credential|access.token/i.test(data)) authenticationRequired = true; } } });
        connection = { async close() { release(); q.close(); } };
        let timer;
        try {
          const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Discovery timed out')), 20000); });
          const init = await Promise.race([q.initializationResult(), deadline]);
          discovered = (init.skills || []).some(item => item.name === name);
        } finally { clearTimeout(timer); }
      }
      phase = 'discovery';
      assert.equal(discovered, true, 'The isolated source was not discovered');
      results.push({ client, version: installedVersion, status: 'passed', mechanism: 'individual Skill symlink', runtimeVerified: true });
    } catch (failure) {
      const location = failure.stack?.match(/verify-extension-clients\.mjs:\d+:\d+/)?.[0];
      const known = ['executable missing', 'Discovery timed out', 'CLI rejected the discovery request', 'CLI exited before discovery completed', 'The isolated source was not discovered'];
      const reason = authenticationRequired || /login|auth|credential|access.token/i.test(failure.message) ? 'isolated client requires authentication'
        : known.includes(failure.message) ? failure.message : 'isolated client verification failed';
      results.push({ client, version: installedVersion, status: 'not_verified', phase, errorType: failure.name, location, reason });
    }
    finally { await connection?.close(); }
  }
  const output = path.resolve(process.argv.slice(2).find(arg => arg !== '--fixture') || (fixture ? '.local/verification/extensions/bindings.json' : '.local/verification/extensions/clients.json'));
  const scope = fixture ? 'Synthetic commands. Checked selection and per-client Skill links only. No CLI execution.' : 'Installed CLI discovery with isolated HOME, config and project. No inference or MCP discovery.';
  const report = { results, testedAt: new Date().toISOString(), scope };
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (results.some(result => result.status !== (fixture ? 'binding_verified' : 'passed'))) process.exitCode = 1;
} finally { await service.close(); await fs.rm(temporary, { recursive: true, force: true }); }
