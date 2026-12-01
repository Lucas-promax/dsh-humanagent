import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const defaultHuman = { alias: 'anonymous', kind: 'human' };

export class Registry {
  #agents = new Map([[defaultHuman.alias, defaultHuman]]);
  #writes = Promise.resolve();

  constructor(path) {
    this.path = path;
  }

  async load() {
    const agents = await readJSON(this.path);
    if (agents !== undefined) this.#agents = new Map(parseEntries(agents).map((agent) => [agent.alias, agent]));
  }

  #serialize(work) {
    const started = this.#writes.then(work);
    this.#writes = started.catch(() => {});
    return started;
  }

  aliases() {
    return [...this.#agents.keys()];
  }

  entriesForOperator() {
    return [...this.#agents.values()].map(({ apiKey, ...entry }) => ({ ...entry, hasKey: Boolean(apiKey) }));
  }

  get(alias) {
    const entry = this.#agents.get(alias);
    if (!entry) throw new InputError('该别名尚未注册。', 404);
    return entry;
  }

  put(input, previousAlias) {
    return this.#serialize(async () => {
      const previous = previousAlias === undefined ? undefined : this.get(previousAlias);
      const entry = parseAgent(input, previous);
      if (entry.alias !== previousAlias && this.#agents.has(entry.alias)) {
        throw new InputError('这个别名已经注册。', 409);
      }
      if (!previous && this.#agents.size >= 100) throw new InputError('最多可注册 100 个代理。');

      const next = new Map(this.#agents);
      if (previous && previousAlias !== entry.alias) next.delete(previousAlias);
      next.set(entry.alias, entry);
      await this.#save(next);
    });
  }

  remove(alias) {
    return this.#serialize(async () => {
      this.get(alias);
      const next = new Map(this.#agents);
      next.delete(alias);
      await this.#save(next);
    });
  }

  async #save(agents) {
    await writePrivateJSON(this.path, [...agents.values()]);
    this.#agents = agents;
  }
}

export async function writePrivateJSON(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readJSON(path) {
  try {
    const text = await readFile(path, 'utf8');
    try {
      return JSON.parse(text);
    } catch {
      throw new InputError('插件 JSON 格式无效。');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function parseEntries(value) {
  if (!Array.isArray(value) || value.length > 100) throw new InputError('代理配置须为最多 100 项的 JSON 数组。');
  const agents = value.map((entry) => parseAgent(entry));
  if (new Set(agents.map(({ alias }) => alias)).size !== agents.length) throw new InputError('配置中有重复的别名。');
  return agents;
}

function readText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseAgent(input, previous) {
  const alias = readText(input?.alias);
  if (typeof alias !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}._:/-]{0,79}$/u.test(alias)) {
    throw new InputError('别名需为 1 到 80 个字符，可使用文字、数字和 . _ : / -。');
  }
  if (input.kind === 'human') return { alias, kind: 'human' };
  if (input.kind !== 'model') throw new InputError('请选择代理类型。');

  const model = readText(input.model);
  if (!model || model.length > 240) throw new InputError('请输入真实模型 ID。');
  let baseURL;
  try {
    const url = new URL(input.baseURL);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error();
    baseURL = url.href.replace(/\/+$/, '');
  } catch {
    throw new InputError('请输入 HTTP 或 HTTPS API 基址，省略查询参数以及 /chat/completions。');
  }
  if (baseURL.endsWith('/chat/completions')) throw new InputError('Base URL 请省略末尾的 /chat/completions。');

  let apiKey = readText(input.apiKey);
  if (!apiKey && previous?.kind === 'model' && !input.clearKey) apiKey = previous.apiKey;
  if (apiKey && (apiKey.length > 2048 || !/^[\x21-\x7e]+$/.test(apiKey))) throw new InputError('API Key 格式无效。');
  return { alias, kind: 'model', model, baseURL, ...(apiKey ? { apiKey } : {}) };
}
