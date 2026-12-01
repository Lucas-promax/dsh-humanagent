import { randomUUID } from 'node:crypto';
import { InputError } from './registry.mjs';

const idleMs = 120_000;
const outputLimit = 128 * 1024;

function dimensions({ cols, rows }) {
  if (!Number.isInteger(cols) || cols < 2 || cols > 240 || !Number.isInteger(rows) || rows < 1 || rows > 120) {
    throw new InputError('终端尺寸无效。');
  }
  return { cols, rows };
}

export class WorkbenchTerminals {
  #records = new Map();
  #opening = new Set();
  #allocation = new AbortController();

  constructor(subprocess, logger) {
    this.subprocess = subprocess;
    this.logger = logger;
  }

  async open(cwd, size, signal) {
    const bounds = dimensions(size);
    if (this.#records.size + this.#opening.size >= 8) throw new InputError('工作台终端已达上限，请先关闭一个。', 409);
    const opening = this.#spawn(cwd, bounds, AbortSignal.any([signal, this.#allocation.signal]));
    this.#opening.add(opening);
    try {
      return await opening;
    } finally {
      this.#opening.delete(opening);
    }
  }

  async #spawn(cwd, bounds, signal) {
    try {
      const environment = await this.subprocess.terminalEnvironment(signal);
      const shell = environment.defaultShell ?? (environment.platform === 'windows' ? 'cmd.exe' : '/bin/sh');
      const executable = await this.subprocess.resolveExecutable(shell, undefined, signal);
      const name = shell.split(/[/\\]/u).at(-1);
      const dialect = name.toLowerCase().replace(/\.exe$/u, '');
      const args = dialect === 'cmd' ? [] : ['pwsh', 'powershell'].includes(dialect) ? ['-NoLogo'] : ['-i'];
      const handle = await this.subprocess.spawnTerminal({
        argv: [executable, ...args], cwd, ...bounds, terminalType: 'xterm-256color', graceMs: 1500, signal,
      });
      if (signal.aborted) {
        await handle.terminate();
        signal.throwIfAborted();
      }
      const id = randomUUID();
      const record = { handle, output: '', start: 0, exited: false, readers: new Set() };
      this.#records.set(id, record);
      this.#touch(id, record);
      void this.#collect(record);
      return { id, cwd, shell: name };
    } catch (error) {
      if (!signal.aborted) this.logger.warn('工作台无法启动终端。', error);
      throw new InputError('无法启动终端。请确认会话的工作目录仍然存在，并且 dsh 可以启动交互式 Shell。', 503);
    }
  }

  async #collect(record) {
    const outcome = record.handle.done.catch(() => ({ failed: true }));
    try {
      record.handle.output.setEncoding('utf8');
      for await (const chunk of record.handle.output) {
        record.output += chunk;
        let excess = record.output.length - outputLimit;
        if (excess > 0) {
          if (/^[\uDC00-\uDFFF]/u.test(record.output.slice(excess, excess + 1))) excess++;
          record.start += excess;
          record.output = record.output.slice(excess);
        }
        for (const wake of record.readers) wake();
      }
      record.outcome = await outcome;
    } catch {
      record.outcome = { failed: true };
    } finally {
      record.exited = true;
      for (const wake of record.readers) wake();
    }
  }

  async read(id, offset, signal) {
    const record = this.#lookup(id);
    const end = () => record.start + record.output.length;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > end()) throw new InputError('终端输出位置无效。');
    if (offset === end() && !record.exited && !signal.aborted) {
      if (record.readers.size >= 4) throw new InputError('同时读取终端的连接过多。', 409);
      const { promise, resolve } = Promise.withResolvers();
      record.readers.add(resolve);
      signal.addEventListener('abort', resolve, { once: true });
      const timer = setTimeout(resolve, 5_000);
      try {
        await promise;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', resolve);
        record.readers.delete(resolve);
      }
    }
    return {
      output: record.output.slice(Math.max(0, offset - record.start)), offset: end(),
      skipped: offset < record.start, exited: record.exited, failed: record.outcome?.failed === true,
    };
  }

  async update(id, body) {
    const record = this.#lookup(id);
    if (record.exited) throw new InputError('终端已退出，请重新打开。', 409);
    if (typeof body?.input === 'string') {
      if (body.input.length > 32_768) throw new InputError('单次终端输入过长。', 413);
      if (body.input) await record.handle.write(body.input);
    } else if (body && typeof body === 'object') {
      const { cols, rows } = dimensions(body);
      await record.handle.resize(cols, rows);
    } else {
      throw new InputError('终端请求无效。');
    }
  }

  async close(id) {
    const record = this.#records.get(id);
    if (!record) return;
    clearTimeout(record.timer);
    this.#records.delete(id);
    record.exited = true;
    for (const wake of record.readers) wake();
    try {
      await record.handle.terminate();
    } catch (error) {
      this.logger.warn('工作台无法清理终端进程。', error);
    }
  }

  async closeAll() {
    this.#allocation.abort();
    this.#allocation = new AbortController();
    await Promise.allSettled([...this.#opening, ...[...this.#records.keys()].map((id) => this.close(id))]);
  }

  #lookup(id) {
    const record = this.#records.get(id);
    if (!record) throw new InputError('终端已关闭，请重新打开。', 404);
    this.#touch(id, record);
    return record;
  }

  #touch(id, record) {
    clearTimeout(record.timer);
    record.timer = setTimeout(() => { void this.close(id); }, idleMs);
    record.timer.unref();
  }
}
