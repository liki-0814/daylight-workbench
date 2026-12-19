import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { piBackend, isPiModel, piEfforts } from '../core/ai-backends.js';
import { httpError } from './http.mjs';

export function cliPath(value = '') {
  if (typeof value !== 'string' || value.length > 4096 || value && (!path.isAbsolute(value) || /[\0\r\n]/.test(value))) {
    throw httpError('CLI 路径必须为绝对路径');
  }
  return value;
}

export function validateSettings(input) {
  if (input?.backend !== piBackend.id || Object.keys(input).some(key => !['backend', 'pi'].includes(key))) {
    throw httpError('快捷问答仅支持 Pi');
  }
  const pi = input.pi;
  if (!pi || typeof pi !== 'object' || Array.isArray(pi) || Object.keys(pi).some(key => !['path', 'model', 'effort', 'contextWindow'].includes(key))) {
    throw httpError('Pi 设置无效');
  }
  if (pi.model !== '' && !isPiModel(pi.model)) throw httpError('请使用 Pi 的 provider/model 格式选择模型');
  const effort = pi.effort ?? '';
  if (effort !== '' && !piEfforts.includes(effort)) throw httpError('思考强度无效');
  if (pi.contextWindow != null) throw httpError('Pi 使用模型原生上下文窗口');
  return { backend: piBackend.id, pi: { path: cliPath(pi.path), model: pi.model, effort, contextWindow: null } };
}

function savedSettings(source) {
  const saved = source === undefined ? { backend: piBackend.id } : JSON.parse(source);
  if (!['codex', 'qoder', piBackend.id].includes(saved?.backend)) throw new Error('Invalid backend');
  const pi = saved.pi ?? {};
  if (typeof pi !== 'object' || Array.isArray(pi)) throw new Error('Invalid Pi settings');
  const model = isPiModel(pi.model) ? pi.model : '';
  return validateSettings({ backend: piBackend.id, pi: {
    path: pi.path, model, effort: model && piEfforts.includes(pi.effort) ? pi.effort : '',
  } });
}

export class AIStore {
  #root;
  #settingsSource;
  constructor(dataDir) {
    this.#root = path.join(dataDir, 'ai');
    this.loadSettings();
  }

  loadSettings() {
    const source = this.#read('settings.json');
    try {
      this.settings = savedSettings(source);
      this.#settingsSource = source;
    } catch (cause) {
      throw httpError('AI 设置无效，原文件已保留，请检查后重试', 503, { code: 'EAI_STORAGE', cause });
    }
  }

  #read(name) {
    try {
      if (!fs.lstatSync(this.#root).isDirectory()) throw new Error('Invalid AI directory');
      const file = path.join(this.#root, name), info = fs.lstatSync(file);
      if (!info.isFile() || info.size > 16_000_000) throw new Error('Invalid AI file');
      return fs.readFileSync(file, 'utf8');
    } catch (cause) {
      if (cause.code === 'ENOENT') return undefined;
      throw httpError('无法读取 AI 配置，请检查目录和文件权限', 503, { code: 'EAI_STORAGE', cause });
    }
  }

  #write(name, value, previous) {
    const target = path.join(this.#root, name), tmp = target + '.' + randomUUID() + '.tmp';
    let staged = false;
    try {
      const contents = JSON.stringify(value);
      if (Buffer.byteLength(contents) > 16_000_000) throw new Error('AI file too large');
      fs.mkdirSync(this.#root, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(this.#root).isDirectory()) throw new Error('Invalid AI directory');
      const fd = fs.openSync(tmp, 'wx', 0o600);
      staged = true;
      try { fs.writeFileSync(fd, contents); }
      finally { fs.closeSync(fd); }
      if (this.#read(name) !== previous) throw httpError('配置已变化，请刷新后重试', 409, { code: 'EAI_CONFLICT' });
      fs.renameSync(tmp, target);
      staged = false;
      return contents;
    } catch (cause) {
      if (cause.status) throw cause;
      throw httpError('配置保存失败，原文件已保留，请检查磁盘空间和目录权限', 503, { code: 'EAI_STORAGE', cause });
    } finally { if (staged) fs.rmSync(tmp, { force: true }); }
  }

  saveSettings(input) {
    const next = validateSettings(input);
    this.#settingsSource = this.#write('settings.json', next, this.#settingsSource);
    this.settings = next;
  }

  #catalogs(source) {
    if (source === undefined) return {};
    try {
      const value = JSON.parse(source);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {   }
    throw httpError('模型目录文件无效，原文件已保留', 503, { code: 'EAI_STORAGE' });
  }

  catalog(backend, cli) {
    return this.#catalogs(this.#read('catalogs.json'))[JSON.stringify([backend, cli, 'models'])];
  }

  saveCatalog(backend, requestedPath, catalog) {
    const previous = this.#read('catalogs.json');
    const entries = new Map(Object.entries(this.#catalogs(previous)));
    const keys = new Set([requestedPath, catalog.path]);
    const automatic = JSON.stringify([backend, '', 'models']);
    if (entries.get(automatic)?.path === catalog.path) keys.add('');
    for (const cli of keys) {
      const key = JSON.stringify([backend, cli, 'models']);
      entries.delete(key);
      entries.set(key, catalog);
    }
    this.#write('catalogs.json', Object.fromEntries([...entries].slice(-16)), previous);
  }
}
