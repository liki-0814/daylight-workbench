import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile as execute } from 'node:child_process';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';
import { fixtureState } from './fixtures.mjs';

const execFile = promisify(execute);

test('Skill rejects retired commands before transport and rejects legacy action files without writing', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'daylight-skill-retirement-'));
  let server;
  t.after(async () => {
    await closeWorkbench(server);
    await rm(dataDir, { recursive: true, force: true });
  });
  const state = fixtureState();
  state.plans['2026-10-06'] = ['task-1'];
  const seed = JSON.stringify({ version: 0, state });
  const file = path.join(dataDir, 'state.json');
  await writeFile(file, seed);
  server = await createTaskWorkbench(dataDir);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const token = (await readFile(path.join(dataDir, 'agent-token'), 'utf8')).trim();
  let requests = 0;
  server.on('request', () => requests++);
  const cli = (...args) => execFile('python3', ['skills/daylight-workbench/scripts/workbench.py', '--url', url, '--data-dir', dataDir, ...args]);
  for (const args of [
    ['calendar'], ['focus-state'], ['focus-stats'], ['focus-sessions'], ['task-focus'],
    ['focus-export'], ['focus-prepare'], ['focus-apply'], ['conversations'], ['delete-conversation'],
    ['tasks', '--scope', 'today'], ['state', '--view', 'today'],
  ]) {
    await assert.rejects(cli(...args), error => {
      assert.equal(error.code, 2, args.join(' '));
      assert.match(error.stderr, /invalid choice/);
      assert.equal(error.stdout, '');
      assert.ok(!error.stderr.includes(token));
      return true;
    });
  }
  assert.equal(requests, 0);
  const actionFile = path.join(dataDir, 'action.json');
  for (const action of [
    { type: 'plan.add', id: 'task-2' }, { type: 'task.create', title: '不得创建', today: true },
    { type: 'task.create', title: '不得创建', planDay: '2026-10-06' },
  ]) {
    await writeFile(actionFile, JSON.stringify(action));
    await assert.rejects(cli('apply', '--file', actionFile, '--expected-version', '0', '--request-id', 'legacy-skill-request'), error => {
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(error.stderr).httpStatus, 400);
      assert.ok(!error.stderr.includes(token));
      return true;
    });
  }
  assert.equal(await readFile(file, 'utf8'), seed);
  const { stdout, stderr } = await cli('tasks', '--scope', 'all', '--status', 'open');
  assert.ok(!stdout.includes(token) && !stderr.includes(token));
  assert.deepEqual(JSON.parse(stdout).tasks, state.tasks);
});
