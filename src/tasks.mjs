import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { attachmentLimit, readDelegatedAttachment } from './dsh-content.mjs';
import { InputError } from './registry.mjs';

const columns = 'id, conversationId, alias, label, prompt, createdAt, status, files, reply';
const imageFilename = /\.(?:png|jpe?g|webp|gif)$/i;
const filename = ({ attachment }) => String(attachment.name || '未命名附件').replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200);

function taskId(conversationId, messageId) {
  if (!messageId) return randomUUID();
  return createHash('sha256').update(JSON.stringify([conversationId, messageId])).digest('hex');
}

export class Tasks {
  #db;
  #waiting = new Map();

  constructor(path = ':memory:', attachments) {
    this.attachments = attachments;
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, conversationId TEXT NOT NULL, alias TEXT NOT NULL,
        label TEXT NOT NULL, prompt TEXT NOT NULL, createdAt TEXT NOT NULL,
        status TEXT NOT NULL, files TEXT NOT NULL, reply TEXT
      );
      CREATE TABLE IF NOT EXISTS historyState (key TEXT PRIMARY KEY);
    `);
  }

  close() {
    this.#db.close();
  }

  get historyRestored() {
    return Boolean(this.#db.prepare("SELECT 1 FROM historyState WHERE key = 'native-history'").get());
  }

  finishRestore() {
    this.#db.exec("INSERT OR IGNORE INTO historyState VALUES ('native-history')");
  }

  restore(tasks) {
    const insert = this.#db.prepare(`INSERT OR IGNORE INTO tasks (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.#db.exec('BEGIN');
    try {
      for (const { conversationId, messageId, alias, label, prompt, createdAt, status, files, reply } of tasks) {
        insert.run(taskId(conversationId, messageId), conversationId, alias, label, prompt, createdAt, status, JSON.stringify(files), reply ?? null);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  async request(alias, input, signal) {
    signal.throwIfAborted();
    const conversationId = input.conversationId ?? randomUUID();
    const id = taskId(conversationId, input.messageId);
    const existing = this.#db.prepare('SELECT status, reply FROM tasks WHERE id = ?').get(id);
    if (existing?.status === 'submitted') return existing.reply;
    const ongoing = this.#waiting.get(id);
    if (ongoing) return ongoing.promise;

    const files = input.files;
    if (files.length > 40 || files.reduce((total, { attachment }) => total + attachment.bytes, 0) > attachmentLimit) {
      throw new InputError('每个任务最多转交 40 个附件，合计不超过 24 MiB。');
    }
    if (this.#waiting.size >= 32) throw new InputError('子代理任务队列已满。', 503);

    const label = String(input.label || '子代理任务').slice(0, 160);
    const prompt = String(input.prompt || '').slice(0, 100_000);
    const createdAt = new Date().toISOString();
    const opened = this.#db.prepare(`
      INSERT INTO tasks (${columns}) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
      ON CONFLICT(id) DO UPDATE SET status = 'pending' WHERE tasks.status <> 'submitted'
    `).run(id, conversationId, alias, label, prompt, createdAt, JSON.stringify(files));
    if (!opened.changes) return this.#lookup(id).reply;

    const { promise, resolve } = Promise.withResolvers();
    this.#waiting.set(id, { promise, resolve });
    const cancel = () => {
      this.#waiting.delete(id);
      resolve();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await promise;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  summarize() {
    return this.#db.prepare(`
      SELECT id, conversationId, alias, label, createdAt, status FROM tasks ORDER BY createdAt DESC, rowid DESC
    `).all().map(({ id, conversationId, alias, label, createdAt, status }) => ({
      id, conversationId, alias, label, createdAt, status: this.#status(id, status),
    }));
  }

  pending() {
    const read = this.#db.prepare('SELECT id, alias, label, files FROM tasks WHERE id = ?');
    return [...this.#waiting.keys()].reverse().map((id) => {
      const { alias, label, files } = read.get(id);
      return { id, alias, label, attachments: JSON.parse(files).length };
    });
  }

  detail(id) {
    const { alias, label, prompt, createdAt, status, files, reply } = this.#lookup(id);
    return {
      id, alias, label, prompt, createdAt, status: this.#status(id, status), reply: reply ?? undefined,
      files: JSON.parse(files).map((file) => ({
        name: filename(file), bytes: file.attachment.bytes,
        preview: file.type === 'image' || imageFilename.test(file.attachment.name ?? ''),
      })),
    };
  }

  conversationForTask(id) {
    return this.#lookup(id).conversationId;
  }

  async file(id, index, signal) {
    const file = JSON.parse(this.#lookup(id).files)[index];
    if (!file || file.attachment.bytes > attachmentLimit) throw new InputError('附件已失效。', 404);
    return readDelegatedAttachment(file, this.attachments, signal);
  }

  reply(id, value) {
    const task = this.#lookup(id);
    const waiting = this.#waiting.get(id);
    if (task.status !== 'pending' || !waiting) throw new InputError('此任务已经结束。', 409);
    if (typeof value !== 'string' || !value.trim() || value.length > 100_000) {
      throw new InputError('请填写回复，最多 100,000 个字符。');
    }
    this.#db.prepare("UPDATE tasks SET status = 'submitted', reply = ? WHERE id = ?").run(value, id);
    this.#waiting.delete(id);
    waiting.resolve(value);
  }

  #status(id, status) {
    if (status === 'pending' && !this.#waiting.has(id)) return 'cancelled';
    return status;
  }

  #lookup(id) {
    const task = this.#db.prepare(`SELECT ${columns} FROM tasks WHERE id = ?`).get(id);
    if (!task) throw new InputError('任务不存在。', 404);
    return task;
  }
}
