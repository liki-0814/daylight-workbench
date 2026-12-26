import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { executableCandidates } from '../../core/local-executables.mjs';
import { readableMessage } from '../../proxy/shared/upstream-error.js';
import { piBackend } from '../../core/ai-backends.js';

export function executable(custom = '') {
  for (const file of executableCandidates(piBackend.command, { custom })) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {   }
  }
  throw new Error('未找到 Pi，请在设置中指定本机 Pi 的绝对路径。');
}

function childEnv() {
  const env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '') };
  for (const k of ['NODE_OPTIONS', 'NODE_PATH', 'DAYLIGHT_QODER_TOKEN', 'DAYLIGHT_AI_TOKEN']) delete env[k];
  return env;
}

export class PiRPC {
  constructor(bin, args, cwd) {
    this.requests = new Map();
    this.nextId = 0;
    this.child = spawn(bin, args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = Buffer.alloc(0);
    this.child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, chunk.subarray(-4096)]).subarray(-4096); });
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 8_000_000) return void this.close();
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let record;
        try { record = JSON.parse(line); }
        catch { continue; }
        if (record?.type === 'response') {
          const pending = this.requests.get(record.id);
          if (!pending) continue;
          this.requests.delete(record.id);
          clearTimeout(pending.timer);
          if (record.success) pending.resolve(record.data);
          else pending.reject(new Error(record.error || 'Pi 命令失败'));
        } else if (record?.type) this.onMessage?.(record);
      }
    });
    this.child.on('error', error => this.fail(error));
    this.child.on('close', code => this.fail(new Error(code && readableMessage(stderr.toString(), 4096) || 'CLI 进程已退出')));
    this.child.stdin.on('error', () => {});
  }

  fail(error) {
    for (const pending of this.requests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.requests.clear();
    this.onExit?.(error);
  }

  send(value) {
    if (!this.child.stdin.destroyed) this.child.stdin.write(JSON.stringify(value) + '\n');
  }

  call(type, params = {}) {
    const id = String(++this.nextId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(type + ' 超时'));
      }, 30000);
      this.requests.set(id, { resolve, reject, timer });
      this.send({ ...params, id, type });
    });
  }

  close() {
    if (this.closed) return this.closed;
    this.closed = new Promise(resolve => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return resolve();
      this.child.once('close', () => { clearTimeout(timer); resolve(); });
      const timer = setTimeout(() => { this.child.kill('SIGKILL'); }, 2000);
      timer.unref();
      this.child.stdin.end();
      this.child.kill('SIGTERM');
    });
    return this.closed;
  }
}
