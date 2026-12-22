import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import {chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, promisify} from 'node:util';
import {
  credentialRoot, deleteCredential, ensureCredentialRoot, hasCleanupPending, isProductionDataDir,
  readCredential, readCredentialSnapshot, setCleanupPending, writeCredential,
} from '../proxy/shared/credential-files.js';
import {AccountStore as Qoder} from '../proxy/qoder/auth.js';
import {AccountStore as QwenWork} from '../proxy/qwenwork/auth.js';

const invalid = {code: 'CREDENTIAL_STORAGE_INVALID'};
const conflict = {code: 'CREDENTIAL_STORAGE_CONFLICT'};
const missing = file => assert.rejects(lstat(file), {code: 'ENOENT'});
const mode = async file => (await lstat(file)).mode & 0o7777;
const put = (file, value) => writeFile(file, JSON.stringify(value), {mode: 0o600});
const matches = (value, expected) => assert.ok(isDeepStrictEqual(value, expected));
const providers = {qoder: Qoder, qwenwork: QwenWork};
function account(owner, uid = 'sample') {
  const credential = {uid, access: 'fixture-access-' + uid, refresh: 'fixture-refresh', expires: 2000000000000};
  return owner === 'qoder'
    ? {id: 'acc_' + uid, serviceID: 'qoder', profile: 'qoder', credential: {...credential, type: 'oauth'}}
    : {id: 'acc_' + uid, environment: 'https://gateway.qwenwork.cn', credential: {...credential, target: 'c'}};
}

async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'daylight-credentials-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

async function intercept(name, replacement, operation) {
  const original = fs[name];
  fs[name] = (...args) => replacement(original, ...args);
  syncBuiltinESMExports();
  try { await operation(); }
  finally { fs[name] = original; syncBuiltinESMExports(); }
}

async function production(t, ...steps) {
  const home = await temporary(t);
  for (const step of steps) {
    await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--fixture', step], {
      env: {HOME: home, TMPDIR: home}, timeout: 15000,
    });
  }
}

async function productionStep(step) {
  const home = os.homedir();
  assert.equal(home, process.env.TMPDIR);
  assert.match(path.basename(home), /^daylight-credentials-\w+$/);
  const data = path.join(home, 'Library', 'Application Support', 'Daylight');
  const root = path.join(home, '.daylight', 'credentials');
  assert.equal(credentialRoot(data), root);
  assert.equal(isProductionDataDir(data + '/'), true);
  assert.equal(isProductionDataDir(data + ' Development'), false);
  assert.equal(credentialRoot(data + ' Development'), path.join(data + ' Development', 'proxy/local-credentials'));
  if (step === 'unsafe-root') {
    const outside = path.join(home, 'outside');
    await mkdir(outside);
    await symlink(outside, path.dirname(root));
    await assert.rejects(ensureCredentialRoot(data), invalid);
    await assert.rejects(readCredential(data, 'qoder.json'), invalid);
    assert.deepEqual(await readdir(outside), []);
    return;
  }
  for (const [owner, Store] of Object.entries(providers)) {
    const directory = path.join(data, owner);
    const legacy = path.join(directory, 'account.json');
    const settings = path.join(directory, 'settings.json');
    const filename = owner + '.json';
    const file = path.join(root, filename);
    const store = new Store(legacy);
    const first = account(owner), second = account(owner, 'next');
    const seed = async () => {
      await mkdir(directory, {recursive: true, mode: 0o700});
      await put(legacy, first);
      await put(settings, {kept: true});
    };
    const denyCleanup = operation => intercept('unlinkSync', (original, target) => {
      if (target === legacy) throw Object.assign(new Error('simulated denial'), {code: 'EACCES'});
      return original(target);
    }, operation);
    switch (step) {
      case 'import': {
        assert.equal(await store.load(), null);
        await missing(file);
        await seed();
        const values = await Promise.all([store.load(), store.require(), store.load()]);
        for (const value of values) matches(value, first);
        matches(await readCredential(data, filename), first);
        assert.equal(await mode(root), 0o700);
        assert.equal(await mode(path.dirname(root)), 0o700);
        assert.equal(await mode(file), 0o600);
        assert.equal(store.file, legacy);
        await missing(legacy);
        await store.run(() => store.save(second));
        matches(await store.load(), second);
        matches(await readCredential(data, filename), second);
        await missing(legacy);
        break;
      }
      case 'logout': {
        matches(await store.require(), second);
        await store.logout();
        assert.equal(store.current, null);
        await assert.rejects(store.require(), /请先登录/);
        assert.equal((await readFile(file, 'utf8')).includes('fixture-'), false);
        await put(legacy, first);
        break;
      }
      case 'restored':
        assert.equal(await store.load(), null);
        matches(JSON.parse(await readFile(legacy)), first);
        assert.equal(hasCleanupPending(data), true);
        break;
      case 'denied':
        await seed();
        await denyCleanup(async () => {
          matches(await store.load(), first);
          assert.equal(hasCleanupPending(data), true);
          await store.save(second);
          matches(await store.load(), second);
          await store.reset();
          assert.equal(await store.load(), null);
        });
        assert.equal(hasCleanupPending(data), true);
        assert.equal((await readFile(file, 'utf8')).includes('fixture-'), false);
        matches(JSON.parse(await readFile(legacy)), first);
        break;
      case 'retry':
        await denyCleanup(async () => {
          assert.equal(await store.load(), null);
          assert.equal(hasCleanupPending(data), true);
        });
        assert.equal(await store.load(), null);
        assert.equal(hasCleanupPending(data), false);
        await missing(legacy);
        await store.save(second);
        matches(await store.load(), second);
        break;
      case 'changed':
        await seed();
        await intercept('renameSync', (rename, from, to) => {
          rename(from, to);
          if (to === file) fs.writeFileSync(legacy, JSON.stringify(second));
        }, async () => matches(await store.load(), first));
        assert.equal(hasCleanupPending(data), true);
        matches(await new Store(legacy).require(), first);
        await store.logout();
        assert.equal(await new Store(legacy).load(), null);
        matches(JSON.parse(await readFile(legacy)), second);
        break;
      case 'stale': {
        await seed();
        const refreshing = await store.require();
        const replacement = new Store(legacy);
        await replacement.save(second);
        await assert.rejects(store.logout(), conflict);
        matches(await store.require(), second);
        refreshing.credential.access = 'fixture-rotated';
        await assert.rejects(store.save(refreshing), conflict);
        matches(await replacement.require(), second);
        await replacement.logout();
        await assert.rejects(store.save(second), conflict);
        assert.equal(await store.load(), null);
        break;
      }
      case 'relogin': {
        await seed();
        const damaged = '{"sensitive":broken}';
        await writeFile(legacy, damaged);
        await assert.rejects(store.load(), invalid);
        await missing(file);
        await store.save(second);
        matches(await new Store(legacy).require(), second);
        assert.equal(hasCleanupPending(data), true);
        await store.logout();
        assert.equal(await new Store(legacy).load(), null);
        assert.equal(await readFile(legacy, 'utf8'), damaged);
        break;
      }
      case 'damaged': {
        await seed();
        const other = account(owner === 'qoder' ? 'qwenwork' : 'qoder');
        for (const damaged of [null, false, {}, other, {...first, credential: {...first.credential, uid: []}}]) {
          await put(legacy, damaged);
          await assert.rejects(store.load(), invalid);
          matches(JSON.parse(await readFile(legacy)), damaged);
          await missing(file);
        }
        await put(legacy, first);
        await chmod(legacy, 0o644);
        await assert.rejects(store.load(), invalid);
        await missing(file);
        await unlink(legacy);
        await symlink(settings, legacy);
        await assert.rejects(store.load(), invalid);
        await missing(file);
        await unlink(legacy);
        await put(legacy, first);
        await writeCredential(data, filename, other);
        for (const attempt of [() => store.load(), () => store.save(second), () => store.logout()]) {
          await assert.rejects(attempt(), invalid);
          matches(await readCredential(data, filename), other);
          matches(JSON.parse(await readFile(legacy)), first);
        }
        break;
      }
      case 'readback':
        await seed();
        await intercept('renameSync', (rename, from, to) => {
          rename(from, to);
          if (to === file) fs.writeFileSync(to, JSON.stringify(second));
        }, async () => { await assert.rejects(store.load(), conflict); });
        matches(JSON.parse(await readFile(legacy)), first);
        matches(await readCredential(data, filename), second);
        matches(await store.load(), second);
        assert.equal(hasCleanupPending(data), true);
        break;
      default: assert.fail('Unknown fixture');
    }
    assert.deepEqual(JSON.parse(await readFile(settings)), {kept: true});
  }
}

if (process.argv[2] === '--fixture') {
  await productionStep(process.argv[3]);
} else {
  test('private credentials use a single basename, do not provision on reads and preserve adjacent files', async t => {
    const data = await temporary(t);
    const root = credentialRoot(data);
    assert.equal(root, path.join(data, 'proxy/local-credentials'));
    assert.equal(await readCredential(data, 'missing.json'), undefined);
    await deleteCredential(data, 'missing.json');
    for (const bad of ['', null, 1, '../test.json', '/test.json', 'a/b.json', 'c\\t.json', 'x.json\0', 'a b.json', '.json', 'a.json.tmp']) {
      await assert.rejects(readCredential(data, bad), invalid);
      await assert.rejects(writeCredential(data, bad, {}), invalid);
      await assert.rejects(deleteCredential(data, bad), invalid);
    }
    await missing(path.join(data, 'proxy'));
    assert.equal(await ensureCredentialRoot(data), root);
    const name = 'a-B_1.test.json';
    await writeCredential(data, 'keep.json', null);
    await writeCredential(data, name, {value: '中文'});
    assert.equal(await mode(root), 0o700);
    assert.equal(await mode(path.join(root, name)), 0o600);
    assert.deepEqual(await readCredential(data, name), {value: '中文'});
    await writeCredential(data, name, [1, true]);
    assert.deepEqual(await readCredential(data, name), [1, true]);
    await deleteCredential(data, name);
    await deleteCredential(data, name);
    assert.deepEqual(await readdir(root), ['keep.json']);
    assert.equal(await readCredential(data, 'keep.json'), null);
  });

  test('a symlink at any managed depth cannot redirect creation or access', async t => {
    const tmp = await temporary(t);
    const outside = path.join(tmp, 'outside');
    await mkdir(outside);
    for (const [i, suffix] of ['', 'proxy', 'proxy/local-credentials'].entries()) {
      const data = path.join(tmp, 'data' + i);
      const redirect = path.join(data, suffix);
      await mkdir(path.dirname(redirect), {recursive: true});
      await symlink(outside, redirect);
      await assert.rejects(ensureCredentialRoot(data), invalid);
      await assert.rejects(writeCredential(data, 'a.json', {}), invalid);
      await assert.rejects(readCredential(data, 'a.json'), invalid);
      await assert.rejects(deleteCredential(data, 'a.json'), invalid);
    }
    assert.deepEqual(await readdir(outside), []);
  });

  test('unsafe permissions, links, invalid UTF-8 and damaged JSON block reads, replacement and deletion', async t => {
    const data = await temporary(t);
    const root = await ensureCredentialRoot(data);
    const name = 'a.json', file = path.join(root, name);
    const other = path.join(data, 'outside.json');
    await put(other, {untouched: true});
    const blocked = async () => {
      const before = await readFile(file);
      for (const attempt of [() => readCredential(data, name), () => writeCredential(data, name, {}), () => deleteCredential(data, name)]) {
        await assert.rejects(attempt(), error => error.code === invalid.code && !error.message.includes('sensitive') && !error.message.includes(data));
      }
      assert.ok(before.equals(await readFile(file)));
    };
    await symlink(other, file);
    await blocked();
    await unlink(file);
    await link(other, file);
    await blocked();
    await unlink(file);
    await put(file, {});
    for (const target of [root, file]) {
      await intercept('lstatSync', (stat, current, options) => {
        const info = stat(current, options);
        if (current === target) info.uid += 1n;
        return info;
      }, blocked);
    }
    await chmod(root, 0o755);
    await blocked();
    await chmod(root, 0o700);
    await chmod(file, 0o644);
    await blocked();
    await chmod(file, 0o600);
    await writeFile(file, '{"sensitive":broken}');
    await blocked();
    await writeFile(file, Buffer.from([34, 255, 34]));
    await blocked();
    assert.deepEqual(JSON.parse(await readFile(other)), {untouched: true});
  });

  test('a failed commit leaves the previous file intact and external edits win', async t => {
    const data = await temporary(t);
    const name = 'a.json', root = await ensureCredentialRoot(data);
    const file = path.join(root, name);
    await writeCredential(data, name, 1);
    await assert.rejects(writeCredential(data, name, {expires: NaN}), invalid);
    await intercept('renameSync', (rename, from, to) => {
      if (to === file) throw Object.assign(new Error('simulated disk full'), {code: 'ENOSPC'});
      return rename(from, to);
    }, async () => { await assert.rejects(writeCredential(data, name, 2), {code: 'ENOSPC'}); });
    assert.equal(await readCredential(data, name), 1);
    await assert.rejects(writeCredential(data, name, {toJSON() {
      fs.writeFileSync(file, '300');
      return 2;
    }}), conflict);
    assert.equal(await readCredential(data, name), 300);
    assert.deepEqual(await readdir(root), [name]);
  });

  test('versioned credential writes reject stale content, disappearance and unexpected creation', async t => {
    const data = await temporary(t), name = 'custom-proxy.json';
    const empty = await readCredentialSnapshot(data, name);
    assert.equal(empty.value, undefined);
    await writeCredential(data, name, {revision: 1}, {expected: empty.info});
    const prior = await readCredentialSnapshot(data, name);
    assert.deepEqual(prior.value, {revision: 1});
    await writeCredential(data, name, {revision: 2}, {expected: prior.info});
    for (const expected of [empty.info, prior.info]) {
      await assert.rejects(writeCredential(data, name, prior.value, {expected}), conflict);
    }
    const latest = await readCredentialSnapshot(data, name);
    assert.deepEqual(latest.value, {revision: 2});
    await deleteCredential(data, name);
    await assert.rejects(writeCredential(data, name, latest.value, {expected: latest.info}), conflict);
    await missing(path.join(credentialRoot(data), name));
  });

  test('pending flags are independent per owner and data directory', async t => {
    const data = await temporary(t);
    setCleanupPending(data, 'qoder', true);
    setCleanupPending(data, 'qwenwork', true);
    assert.equal(hasCleanupPending(data + '/'), true);
    assert.equal(hasCleanupPending(data + '-other'), false);
    setCleanupPending(data, 'qoder', false);
    assert.equal(hasCleanupPending(data), true);
    setCleanupPending(data, 'qwenwork', false);
    assert.equal(hasCleanupPending(data), false);
  });

  test('isolated account stores keep account.json and never accept unrelated file paths', async t => {
    const data = await temporary(t);
    for (const [owner, Store] of Object.entries(providers)) {
      const file = path.join(data, owner, 'account.json');
      assert.throws(() => new Store(path.join(data, owner, 'settings.json')), invalid);
      const store = new Store(file);
      await store.save(account(owner));
      assert.equal(await mode(file), 0o600);
      matches(JSON.parse(await readFile(file)), account(owner));
      await store.logout();
      await missing(file);
      assert.equal(await store.load(), null);
    }
    await missing(credentialRoot(data));
  });

  test('production refuses a redirected .daylight parent', t => production(t, 'unsafe-root'));
  test('production imports both accounts, keeps settings and never restores a logged-out account', t => production(t, 'import', 'logout', 'restored'));
  test('cleanup failure survives login rotation and reset, then retries after restart', t => production(t, 'denied', 'retry'));
  test('a changed legacy file is never removed on migration, restart or logout', t => production(t, 'changed'));
  test('stale refreshes and logouts cannot overwrite a different instance', t => production(t, 'stale'));
  test('an explicit new login keeps a damaged legacy file intact across logout', t => production(t, 'relogin'));
  test('invalid or foreign accounts are never imported, overwritten or removed', t => production(t, 'damaged'));
  test('readback mismatch preserves the original and the concurrent replacement', t => production(t, 'readback'));
}
