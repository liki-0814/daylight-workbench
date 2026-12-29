import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PiRPC } from '../ai/adapters/process.mjs';
import { run as runPi } from '../ai/adapters/pi.mjs';
import { AIStore } from '../ai/store.mjs';
import { createAIService } from '../ai/service.mjs';
import { createQuickAnswers } from '../ai/quick.mjs';
const delay = ms => new Promise(r => setTimeout(r, ms));
const settings = { backend: 'pi', pi: { path: '', model: 'local/quick-model', effort: 'high', contextWindow: null } };
async function fixture(t, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'daylight-quick-test-'));
  const store = new AIStore(dir); store.saveSettings(settings);
  const original = await readFile(path.join(dir, 'ai/settings.json'), 'utf8');
  const ai = await createAIService({ dataDir: dir, adapters: { pi: { run } } });
  const server = http.createServer(ai.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const api = async (route, data) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/ai/quick${route}`, { method: data ? 'POST' : 'GET', ...(data ? { body: JSON.stringify(data) } : {}) });
    return { code: r.status, ...await r.json() };
  };
  t.after(async () => { await ai.close(); await new Promise(r => { server.close(r); server.closeAllConnections(); }); await rm(dir, { recursive: true, force: true }); });
  return { api, ai, dir, original };
}
async function finished(api, id) {
  for (let i = 0; i < 100; i++) { const r = await api('/' + id); if (r.status !== 'running') return r; await delay(5); }
  assert.fail('quick answer did not finish');
}
test('quick answer snapshots current model settings, never persists history, and is removed after delivery', async t => {
  let received, workspace;
  const f = await fixture(t, async args => { received = args; workspace = args.cwd; args.emit({ type: 'delta', text: '临时答案' }); });
  const start = await f.api('', { text: '一个问题' });
  assert.equal(start.backend, 'pi'); assert.equal(start.model, 'local/quick-model');
  assert.deepEqual((await finished(f.api, start.id)).text, '临时答案');
  assert.equal((await f.api('/' + start.id)).code, 404);
  assert.equal(received.conversation, undefined); assert.equal(received.setSession, undefined);
  assert.deepEqual(received.config, settings.pi);
  assert.equal(received.text, '一个问题'); assert.equal(received.mcp, undefined);
  assert.equal(existsSync(workspace), false);
  assert.equal(f.ai.activeRequests, 0);
  assert.deepEqual(await readdir(path.join(f.dir, 'ai')), ['settings.json']);
  assert.equal(await readFile(path.join(f.dir, 'ai/settings.json'), 'utf8'), f.original);
  assert.equal((await f.api('/' + start.id + '/message', { text: '追问' })).code, 404);
});
test('Pi RPC forwards thinking activity and deltas separately from the delivered answer', async t => {
  const events = [];
  const f = await fixture(t, args => runPi({
    ...args, config: { ...args.config, path: bin },
    emit(event) { events.push(event); args.emit(event); },
  }));
  const bin = path.join(f.dir, 'pi');
  await writeFile(bin, `#!${process.execPath}
const send = event => console.log(JSON.stringify(event));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, type} = JSON.parse(line);
  send({type:'response',id,success:true,data:{levels:['high']}});
  if (type !== 'prompt') return;
  for (const [type, delta] of [['thinking_start'], ['thinking_delta','片段一'], ['thinking_delta','片段二'], ['text_delta','答案']]) {
    send({type:'message_update',assistantMessageEvent:{type,delta}});
  }
  send({type:'agent_settled'});
});`, { mode: 0o700 });
  const { id } = await f.api('', { text: '问题' });
  const result = await finished(f.api, id);
  assert.deepEqual(events, [
    { type:'activity', text:'正在思考…' },
    { type:'thinking', text:'片段一' }, { type:'thinking', text:'片段二' },
    { type:'delta', text:'答案' },
  ]);
  assert.deepEqual(result, { code:200, status:'done', thinking:'片段一片段二', text:'答案', error:'' });
  assert.equal((await f.api('/' + id)).code, 404);
  assert.deepEqual(await readdir(path.join(f.dir, 'ai')), ['settings.json']);
});
test('polling shows thinking without a start event, caps it independently and clears activity on text', async t => {
  let send;
  const f = await fixture(t, ({emit, signal}) => {
    send = emit;
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once:true }));
  });
  const { id } = await f.api('', { text:'问题' });
  send({ type:'thinking', text:'第一段' });
  assert.deepEqual(await f.api('/' + id), { code:200, status:'running', thinking:'第一段', text:'', activity:'正在思考…', error:'' });
  send({ type:'thinking', text:'x'.repeat(200_000) });
  send({ type:'delta', text:'正文' });
  const result = await f.api('/' + id);
  assert.equal(result.thinking, '第一段' + 'x'.repeat(199_997));
  assert.equal(result.text, '正文'); assert.equal(result.activity, undefined);
  await f.api('/' + id + '/cancel', {});
  send({ type:'thinking', text:'迟到的片段' });
  assert.equal((await f.api('/' + id)).code, 404);
  const next = await f.api('', { text:'新问题' });
  assert.equal((await f.api('/' + next.id)).thinking, '');
});
test('closing cancels the process, discards late output, cleans temporary workspace, and never resumes', async t => {
  const calls = [], cancelled = Promise.withResolvers();
  const f = await fixture(t, async args => { calls.push(args); await new Promise(r => args.signal.addEventListener('abort', r, { once: true })); args.emit({ type: 'delta', text: 'late' }); cancelled.resolve(); });
  const first = await f.api('', { text: 'cancel this' });
  assert.equal(f.ai.activeRequests, 1);
  assert.equal((await f.api('', { text: 'parallel' })).code, 409);
  await f.api('/' + first.id + '/cancel', {}); await cancelled.promise;
  assert.equal((await f.api('/' + first.id)).code, 404);
  const second = await f.api('', { text: 'new independent question' });
  assert.notEqual(first.id, second.id); assert.equal(calls[1].conversation, undefined);
  assert.notEqual(calls[0].cwd, calls[1].cwd);
  await f.ai.close();
  assert.equal(existsSync(calls[1].cwd), false);
  assert.deepEqual(await readdir(path.join(f.dir, 'ai')), ['settings.json']);
});
test('invalid prompts do not start a query; failures are delivered once without persistent conversation', async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; throw new Error('provider unavailable'); });
  for (const text of ['', ' ', null, 'x'.repeat(30001)]) assert.equal((await f.api('', { text })).code, 400);
  assert.equal(calls, 0);
  const start = await f.api('', { text: 'question' });
  const result = await finished(f.api, start.id);
  assert.equal(result.status, 'error'); assert.equal(result.error, 'provider unavailable');
  assert.equal((await f.api('/' + start.id)).code, 404);
  assert.deepEqual(await readdir(path.join(f.dir, 'ai')), ['settings.json']);
});
test('a temporary Pi model applies to one request and leaves saved settings unchanged', async t => {
  const calls = [];
  const f = await fixture(t, async ({config}) => { calls.push(config); });
  for (const model of ['invalid', null, 123]) assert.equal((await f.api('', { text: 'q', model })).code, 400);
  for (const input of [{model: 'test/temporary'}, {}]) {
    const start = await f.api('', { text:'q', ...input });
    assert.equal(start.model, input.model || settings.pi.model);
    await finished(f.api, start.id);
  }
  assert.equal(calls[0].model, 'test/temporary'); assert.equal(calls[0].effort, undefined);
  assert.deepEqual(calls[1], settings.pi);
  assert.equal(await readFile(path.join(f.dir, 'ai/settings.json'), 'utf8'), f.original);
});
test('Pi nonzero exit reports only the last 4 KiB of stderr', async () => {
  const rpc = new PiRPC(process.execPath, ['-e', "process.stderr.write('old'+'x '.repeat(3000)+'failed');process.exitCode=1"], tmpdir());
  const error = await new Promise(resolve => { rpc.onExit = resolve; });
  assert.match(error.message, /failed$/); assert.doesNotMatch(error.message, /old/);
  assert.ok(Buffer.byteLength(error.message) <= 4096);
});
test('polling beyond five minutes keeps the answer alive until the palette is abandoned', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const workspaces = [];
  const quick = createQuickAnswers({ store: { settings }, providers: { pi: { run: async ({ cwd, signal }) => {
    workspaces.push(cwd); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } } } });
  const abandoned = quick.start({ text: 'lost palette' });
  t.mock.timers.tick(35000); assert.throws(() => quick.get(abandoned.id), error => error.status === 404);
  const long = quick.start({ text: 'deadline' });
  for (let i = 0; i < 30; i++) { quick.get(long.id); t.mock.timers.tick(10000); }
  quick.get(long.id); t.mock.timers.tick(5000); assert.equal(quick.get(long.id).status, 'running');
  t.mock.timers.tick(35000); assert.throws(() => quick.get(long.id), error => error.status === 404);
  await quick.close(); assert(workspaces.every(cwd => !existsSync(cwd)));
});
