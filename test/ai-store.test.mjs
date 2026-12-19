import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, symlink, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { AIStore } from '../ai/store.mjs';

const settings = { backend: 'pi', pi: { model: 'local/alpha', effort: 'high' } };
const changed = { backend: 'pi', pi: { model: 'local/beta' } };
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'daylight-ai-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'ai');
  await mkdir(root);
  return { dir, root, file: path.join(root, 'settings.json') };
}

test('settings only load the settings file, preserving even damaged histories and outstanding receipts', async t => {
  const { dir, root, file } = await fixture(t);
  await mkdir(path.join(root, 'conversations'));
  const history = path.join(root, 'conversations/ab12.json'), receipts = path.join(root, 'management-receipts.json');
  await writeFile(history, '{damaged');
  await writeFile(receipts, '[{"status":"submitted"}]');
  const old = JSON.stringify({ ...settings, pi: { ...settings.pi, accessMode: 'full' } });
  await writeFile(file, old);
  const store = new AIStore(dir);
  assert.equal(store.settings.pi.accessMode, undefined);
  assert.equal(await readFile(file, 'utf8'), old);
  store.saveSettings(changed);
  assert.equal(new AIStore(dir).settings.pi.model, 'local/beta');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(root), ['conversations', 'management-receipts.json', 'settings.json']);
  assert.equal(await readFile(history, 'utf8'), '{damaged');
  assert.equal(await readFile(receipts, 'utf8'), '[{"status":"submitted"}]');
});

test('settings changed by another writer survive stale saves, including damaged data', async t => {
  const { dir, root, file } = await fixture(t);
  const first = new AIStore(dir), second = new AIStore(dir);
  first.saveSettings(settings);
  const previous = await readFile(file, 'utf8');
  assert.throws(() => second.saveSettings(changed), { status: 409, code: 'EAI_CONFLICT' });
  assert.equal(second.settings.pi.model, '');
  assert.equal(await readFile(file, 'utf8'), previous);
  second.loadSettings();
  second.saveSettings(changed);
  await writeFile(file, '{damaged');
  assert.throws(() => second.saveSettings(settings), { status: 409 });
  assert.throws(() => new AIStore(dir), { code: 'EAI_STORAGE' });
  assert.equal(await readFile(file, 'utf8'), '{damaged');
  assert.deepEqual(await readdir(root), ['settings.json']);
});

test('failed saves and links into a history directory never publish new settings or replace prior files', async t => {
  const { dir, root, file } = await fixture(t);
  const store = new AIStore(dir);
  const history = path.join(root, 'conversations');
  await mkdir(history);
  await writeFile(path.join(history, 'a1.json'), JSON.stringify(settings));
  await symlink(path.join(history, 'a1.json'), file);
  assert.throws(() => store.saveSettings(settings), { code: 'EAI_STORAGE' });
  assert.throws(() => new AIStore(dir), { code: 'EAI_STORAGE' });
  assert.equal(store.settings.pi.model, '');
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(settings));
  assert.deepEqual(await readdir(root), ['conversations', 'settings.json']);
});
