import { InputError, readJSON, writePrivateJSON } from './registry.mjs';

const defaults = Object.freeze({ fileViewer: true, terminal: true, sendShortcut: 'enter', workbenchTheme: 'light' });

export class WorkbenchSettings {
  #value = defaults;
  #writes = Promise.resolve();

  constructor(path) {
    this.path = path;
  }

  get value() {
    return this.#value;
  }

  async load() {
    const saved = await readJSON(this.path);
    if (saved !== undefined) this.#value = validatedUpdate(defaults, saved);
  }

  update(changes) {
    const write = this.#writes.then(async () => {
      const next = validatedUpdate(this.#value, changes);
      await writePrivateJSON(this.path, next);
      this.#value = next;
      return next;
    });
    this.#writes = write.catch(() => {});
    return write;
  }
}

function validatedUpdate(previous, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new InputError('工作台设置格式无效。');
  }
  const {
    fileViewer = previous.fileViewer,
    terminal = previous.terminal,
    sendShortcut = previous.sendShortcut,
    workbenchTheme = previous.workbenchTheme,
  } = changes;
  if (typeof fileViewer !== 'boolean' || typeof terminal !== 'boolean' || !['enter', 'ctrl-enter'].includes(sendShortcut) ||
      !['light', 'dark', 'system'].includes(workbenchTheme)) {
    throw new InputError('工作台设置值无效。');
  }
  return Object.freeze({ fileViewer, terminal, sendShortcut, workbenchTheme });
}
