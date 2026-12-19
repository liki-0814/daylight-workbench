import {randomUUID} from 'node:crypto';
import {constants, lstatSync, mkdirSync, readlinkSync, renameSync, unlinkSync} from 'node:fs';
import {open} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {serial} from './store.js';

const invalid = () => Object.assign(new Error('凭据文件或目录异常，请检查文件、所有者和权限'), {code: 'CREDENTIAL_STORAGE_INVALID', status: 500});
const conflict = () => Object.assign(new Error('凭据文件已变更，请刷新后重试'), {code: 'CREDENTIAL_STORAGE_CONFLICT', status: 409});

async function protectedIO(operation) {
  try { return await operation(); }
  catch (error) {
    if (error?.code === 'CREDENTIAL_STORAGE_CONFLICT') throw conflict();
    throw invalid();
  }
}

function absolute(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir || dataDir.includes('\0')) throw invalid();
  return path.resolve(dataDir);
}

export function isProductionDataDir(dataDir) {
  return typeof dataDir === 'string' && !!dataDir &&
    path.resolve(dataDir) === path.resolve(os.homedir(), 'Library', 'Application Support', 'Daylight');
}

export function credentialRoot(dataDir) {
  return isProductionDataDir(dataDir)
    ? path.resolve(os.homedir(), '.daylight', 'credentials')
    : path.join(absolute(dataDir), 'proxy', 'local-credentials');
}

const pendingOwners = new Map();
export function setCleanupPending(dataDir, owner, pending) {
  const key = absolute(dataDir);
  if (typeof owner !== 'string' || !owner || typeof pending !== 'boolean') throw invalid();
  const owners = pendingOwners.get(key) || new Set();
  if (pending) owners.add(owner);
  else owners.delete(owner);
  if (owners.size) pendingOwners.set(key, owners);
  else pendingOwners.delete(key);
}

export function hasCleanupPending(dataDir) {
  return pendingOwners.has(absolute(dataDir));
}

function privateRoot(dataDir) {
  return {
    base: isProductionDataDir(dataDir) ? path.resolve(os.homedir()) : absolute(dataDir),
    directory: credentialRoot(dataDir), privateDirectory: true,
  };
}

function location(dataDir, filename) {
  if (typeof filename !== 'string' || !/^[a-zA-Z0-9_.-]+\.json$/.test(filename)) throw invalid();
  const root = privateRoot(dataDir);
  return {...root, file: path.join(root.directory, filename)};
}

const stat = file => lstatSync(file, {bigint: true, throwIfNoEntry: false});
const sameFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;
export const sameCredentialVersion = (a, b) => sameFile(a, b) && a?.ctimeNs === b?.ctimeNs && a?.size === b?.size;

function checkDirectory({base, directory, privateDirectory}, create = false) {
  let current = path.parse(directory).root;
  let info;
  for (const part of directory.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    info = stat(current);
    if (!info && create) {
      try { mkdirSync(current, {mode: 0o700}); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      info = stat(current);
    }
    if (!info) return undefined;
    if (process.platform === 'darwin' && (current === '/var' || current === '/tmp') &&
        info.isSymbolicLink() && readlinkSync(current) === 'private' + current) continue;
    if (!info.isDirectory()) throw invalid();
    if ((current === base || current.startsWith(base + path.sep)) &&
        (Number(info.uid) !== process.getuid() || (Number(info.mode) & 0o022))) throw invalid();
    if (privateDirectory && current === directory && (Number(info.mode) & 0o7777) !== 0o700) throw invalid();
  }
  return info;
}

export async function ensureCredentialRoot(dataDir) {
  return protectedIO(() => {
    const target = privateRoot(dataDir);
    if (!checkDirectory(target, true)) throw invalid();
    return target.directory;
  });
}

function checkFile(info, isolated) {
  const mask = isolated ? 0o7733 : 0o7777;
  if (!info?.isFile() || Number(info.uid) !== process.getuid() || info.nlink !== 1n ||
      (Number(info.mode) & mask) !== 0o600) throw invalid();
}

function recheck({target, directory, info}) {
  const parent = checkDirectory(target);
  if ((directory && !sameFile(directory, parent)) || !sameCredentialVersion(info, parent && stat(target.file))) throw conflict();
}

async function snapshot(target, create = false) {
  const directory = checkDirectory(target, create);
  const info = directory && stat(target.file);
  const result = {target, directory, info};
  if (!info) return result;
  checkFile(info, target.isolated);
  const handle = await open(target.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({bigint: true});
    checkFile(opened, target.isolated);
    if (!sameCredentialVersion(info, opened)) throw conflict();
    const bytes = await handle.readFile();
    if (!sameCredentialVersion(info, await handle.stat({bigint: true}))) throw conflict();
    result.text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    result.value = JSON.parse(result.text);
  } finally { await handle.close(); }
  recheck(result);
  return result;
}

async function replace(before, value, dependency, guard) {
  const {target, directory} = before;
  const text = JSON.stringify(value, (_, item) => {
    if (typeof item === 'number' && !Number.isFinite(item)) throw invalid();
    return item;
  });
  if (text === undefined || !directory) throw invalid();
  const temporary = {...target, isolated: false, file: path.join(target.directory, '.' + randomUUID() + '.tmp')};
  recheck(before);
  const handle = await open(temporary.file, 'wx', 0o600);
  let written, published = false;
  try {
    try {
      const created = await handle.stat({bigint: true});
      checkFile(created);
      recheck({target: temporary, directory, info: created});
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      try { written = await handle.stat({bigint: true}); }
      finally { await handle.close(); }
    }
    const staged = await snapshot(temporary);
    if (!sameCredentialVersion(written, staged.info) || staged.text !== text) throw conflict();
    if (guard?.() === false) throw conflict();
    if (dependency) recheck(dependency);
    recheck(staged);
    recheck(before);
    renameSync(temporary.file, target.file);
    published = true;
    const saved = await snapshot(target);
    if (!sameFile(written, saved.info) || saved.text !== text) throw conflict();
    return saved;
  } finally {
    if (!published && written && sameFile(directory, checkDirectory(target)) &&
        sameCredentialVersion(written, stat(temporary.file))) unlinkSync(temporary.file);
  }
}

function remove(before) {
  if (!before.info) return;
  recheck(before);
  unlinkSync(before.target.file);
}

export async function readCredentialSnapshot(dataDir, filename) {
  return protectedIO(async () => {
    const {value, info} = await snapshot(location(dataDir, filename));
    return {value, info};
  });
}

export async function readCredential(dataDir, filename) {
  return (await readCredentialSnapshot(dataDir, filename)).value;
}

export async function writeCredential(dataDir, filename, jsonValue, options = {}) {
  return protectedIO(async () => {
    const before = await snapshot(location(dataDir, filename), true);
    if (Object.hasOwn(options, 'expected') && !sameCredentialVersion(options.expected, before.info)) throw conflict();
    await replace(before, jsonValue, undefined, options.guard);
  });
}

export async function deleteCredential(dataDir, filename) {
  return protectedIO(async () => remove(await snapshot(location(dataDir, filename))));
}

function revision({info}) {
  return [info.dev, info.ino, info.ctimeNs, info.size].join('-');
}

export class FileAccountStore {
  #io = serial();
  #owner;
  #legacy;
  #observed;
  #versions = new WeakMap();

  constructor(file, owner) {
    if (!['qoder', 'qwenwork'].includes(owner)) throw invalid();
    const resolved = absolute(file);
    const dataDir = path.dirname(path.dirname(resolved));
    if (resolved !== path.join(dataDir, owner, 'account.json')) throw invalid();
    this.file = file;
    this.run = serial();
    this.#owner = owner;
    this.#legacy = {base: dataDir, directory: path.dirname(resolved), file: resolved, isolated: !isProductionDataDir(dataDir)};
  }

  load() { return this.#access('load'); }
  async save(account) { await this.#access('save', account); }
  logout() { return this.run(async () => { await this.#access('logout'); }); }
  reset() { return this.logout(); }

  #access(operation, account) {
    return this.#io(() => protectedIO(async () => {
      if (operation === 'save') this.#validate(account);
      const result = this.#legacy.isolated
        ? await this.#isolated(operation, account)
        : await this.#production(operation, account);
      const {value, info} = result;
      this.#observed = info ?? null;
      if (value) this.#versions.set(value, info);
      if (operation === 'save') this.#versions.set(account, info);
      this.current = structuredClone(value);
      return value;
    }));
  }

  #validate(account) {
    if (!account || typeof account !== 'object' || Array.isArray(account) ||
        'loggedOut' in account || 'legacyVersion' in account || !this.validAccount(account, !this.#legacy.isolated)) throw invalid();
  }

  #checkVersion(operation, account, info) {
    if (operation === 'load') return;
    const expected = this.#versions.get(account) ?? this.#observed;
    if (expected !== undefined && !sameCredentialVersion(expected, info)) throw conflict();
  }

  async #isolated(operation, account) {
    const before = await snapshot(this.#legacy, operation === 'save');
    this.#checkVersion(operation, account, before.info);
    if (before.info) this.#validate(before.value);
    if (operation === 'load') return {value: before.value ?? null, info: before.info};
    if (operation === 'save') return replace(before, account);
    remove(before);
    return {value: null};
  }

  #decode(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const {legacyVersion, ...account} = value;
    if (legacyVersion !== undefined && (typeof legacyVersion !== 'string' || !/^\d+-\d+-\d+-\d+$/.test(legacyVersion))) throw invalid();
    if (account.loggedOut === true && Object.keys(account).length === 1) return null;
    this.#validate(account);
    return account;
  }

  async #production(operation, account) {
    const target = location(this.#legacy.base, this.#owner + '.json');
    let current = await snapshot(target);
    this.#checkVersion(operation, account, current.info);
    let value = current.info ? this.#decode(current.value) : null;
    let old, pending = false;
    try {
      old = await snapshot(this.#legacy);
      if (old.info) this.#validate(old.value);
    } catch (error) {
      if (!current.info && operation === 'load') throw error;
      old = undefined;
      pending = true;
    }

    const importing = !current.info && !!old?.info;
    const version = current.value?.legacyVersion;
    const owned = old?.info && (importing || (version ? revision(old) === version : isDeepStrictEqual(value, old.value)));
    if (operation !== 'load' || importing) {
      const next = operation === 'logout' ? {loggedOut: true} : operation === 'save' ? {...account} : old.value;
      if (owned && operation !== 'load') next.legacyVersion = revision(old);
      if (!current.directory) current.directory = checkDirectory(target, true);
      current = await replace(current, next, owned ? old : undefined);
      value = this.#decode(current.value);
    }

    recheck(current);
    if (owned) {
      try { remove(old); }
      catch { pending = true; }
    } else if (old?.info) pending = true;
    setCleanupPending(this.#legacy.base, this.#owner, pending);
    return {value, info: current.info};
  }
}
