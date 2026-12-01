import { readFile } from 'node:fs/promises';
import { InputError } from './registry.mjs';
import { previewWorkspaceFile } from './file-viewer.mjs';

const route = '/dsh-humanagent';
const assets = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'app.js': ['app.js', 'text/javascript; charset=utf-8'],
  'style.css': ['style.css', 'text/css; charset=utf-8'],
  'notice.css': ['notice.css', 'text/css; charset=utf-8'],
  'settings.css': ['settings.css', 'text/css; charset=utf-8'],
  'file-viewer.html': ['file-viewer.html', 'text/html; charset=utf-8'],
  'file-viewer.js': ['file-viewer.js', 'text/javascript; charset=utf-8'],
  'icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  'voice.js': ['voice.js', 'text/javascript; charset=utf-8'],
  'workbench-window.js': ['workbench-window.js', 'text/javascript; charset=utf-8'],
  'terminal.js': ['terminal.js', 'text/javascript; charset=utf-8'],
  'vendor/xterm.mjs': ['vendor/xterm.mjs', 'text/javascript; charset=utf-8'],
  'vendor/xterm.css': ['vendor/xterm.css', 'text/css; charset=utf-8'],
};

export function mountWorkbench(ctx, dependencies) {
  const { settings } = dependencies;
  const connection = ctx.connection;
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: route,
    handler: async (req, res) => {
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      try {
        const url = new URL(req.url, 'http://dsh.invalid');
        const relative = url.pathname.slice(route.length).replace(/^\//, '');
        const rejection = connection.requestRejection(req);
        if (rejection === 403) throw new InputError('访问来源未被 dsh 授权。', 403);

        if (req.method === 'GET' && url.pathname === route) {
          res.writeHead(308, { location: `${route}/${url.search}` });
          res.end();
          return;
        }

        if (req.method === 'GET' && relative === '' && (rejection || url.search)) {
          // The host's token exchange accepts '/'. Its relative redirect keeps the browser on this page.
          const indexRequest = { method: req.method, headers: req.headers, url: `/${url.search}` };
          if (!connection.authorizeIndex(indexRequest, res)) return;
        } else if (rejection) {
          throw new InputError('请从已登录的 dsh 打开人工任务页。', rejection);
        }

        if (req.method === 'GET' && Object.hasOwn(assets, relative)) {
          const [file, type] = assets[relative];
          const asset = new URL(`../web/${file}`, import.meta.url);
          const body = type.startsWith('text/html')
            ? (await readFile(asset, 'utf8')).replace('data-theme="light"', `data-theme="${settings.value.workbenchTheme}"`)
            : await readFile(asset);
          res.writeHead(200, { 'content-type': type });
          res.end(body);
          return;
        }

        await handleApi(ctx, req, res, relative, url.searchParams, dependencies);
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (error instanceof InputError) return json(res, error.status, { error: error.message });
        ctx.logger.error('人类代理插件无法处理请求。');
        json(res, 500, { error: '人类代理插件无法处理请求。' });
      }
    },
  }), 'humanagent: workbench route');
}

async function handleApi(ctx, req, res, path, query, { registry, settings, tasks, terminals, catalogChanged, restoreHistory }) {
  if (path === 'api/settings') {
    if (req.method === 'GET') return json(res, 200, settings.value);
    if (req.method === 'POST') {
      const value = await settings.update(await readJson(req));
      if (!value.terminal) await terminals.closeAll();
      return json(res, 200, value);
    }
  }

  if (path === 'api/tools/file' && req.method === 'POST') {
    if (!settings.value.fileViewer) throw new InputError('本地文件查看器已在插件设置中关闭。', 403);
    const { path: filePath, taskId } = await readJson(req) ?? {};
    const cwd = taskId === undefined ? undefined : await taskDirectory(ctx, tasks, taskId);
    const roots = ctx.workspaceRegistry.list().map(({ path }) => path);
    const file = await previewWorkspaceFile(filePath, { cwd, roots });
    if (!settings.value.fileViewer) throw new InputError('本地文件查看器已在插件设置中关闭。', 403);
    if (res.destroyed) return;
    res.writeHead(200, {
      'content-type': file.mediaType,
      'content-length': file.data.length,
      'x-file-name': encodeURIComponent(file.name),
      'x-file-size': String(file.size),
      'x-preview-truncated': String(Boolean(file.truncated)),
    });
    res.end(file.data);
    return;
  }

  if (path === 'api/tools/terminal' && req.method === 'POST') {
    requireTerminal(req, settings);
    const controller = responseAbort(res);
    const input = await readJson(req);
    const cwd = await taskDirectory(ctx, tasks, input?.taskId);
    if (!cwd) throw new InputError('会话的工作目录不可用。', 404);
    requireTerminal(req, settings);
    const opened = await terminals.open(cwd, input, controller.signal);
    if (res.destroyed) await terminals.close(opened.id);
    else json(res, 201, opened);
    return;
  }
  const terminal = /^api\/tools\/terminal\/([0-9a-f-]{36})$/.exec(path);
  if (terminal) {
    requireTerminal(req, settings);
    const [, id] = terminal;
    if (req.method === 'GET') return json(res, 200, await terminals.read(id, Number(query.get('offset')), responseAbort(res).signal));
    if (req.method === 'POST') {
      const body = await readJson(req);
      requireTerminal(req, settings);
      await terminals.update(id, body);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') {
      await terminals.close(id);
      return json(res, 200, { ok: true });
    }
  }

  if (path === 'api/agents') {
    if (req.method === 'GET') {
      return json(res, 200, { agents: registry.entriesForOperator() });
    }
    if (req.method === 'POST') {
      const { previousAlias, ...entry } = await readJson(req) ?? {};
      await registry.put(entry, previousAlias);
      catalogChanged();
      return json(res, 200, { ok: true });
    }
  }

  const agent = /^api\/agents\/([^/]+)$/.exec(path);
  if (agent && req.method === 'DELETE') {
    await registry.remove(decodeURIComponent(agent[1]));
    catalogChanged();
    return json(res, 200, { ok: true });
  }

  if (path === 'api/tasks' && req.method === 'GET') {
    await restoreHistory();
    const aliases = registry.entriesForOperator().filter(({ kind }) => kind === 'human').map(({ alias }) => alias);
    return json(res, 200, { tasks: tasks.summarize(), aliases, settings: settings.value });
  }
  if (path === 'api/tasks/pending' && req.method === 'GET') return json(res, 200, tasks.pending());
  if (path === 'api/conversations/archive' && req.method === 'POST') {
    const { ids, archived } = await readJson(req) ?? {};
    return json(res, 200, { changed: tasks.setArchived(ids, archived) });
  }
  const task = /^api\/tasks\/([0-9a-f-]+)(?:\/(reply|files\/(\d+)))?$/.exec(path);
  if (task) {
    const [, id, action, index] = task;
    if (!action && req.method === 'GET') return json(res, 200, tasks.detail(id));
    if (action === 'reply' && req.method === 'POST') {
      tasks.reply(id, (await readJson(req))?.reply);
      return json(res, 200, { ok: true });
    }
    if (index !== undefined && req.method === 'GET') {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const file = await tasks.file(id, Number(index), controller.signal);
      if (controller.signal.aborted) return;
      res.writeHead(200, { 'content-type': file.mediaType, 'content-length': file.data.length });
      res.end(file.data);
      return;
    }
  }
  throw new InputError('接口不存在。', 404);
}

async function taskDirectory(ctx, tasks, taskId) {
  if (typeof taskId !== 'string' || !/^[0-9a-f-]{1,64}$/.test(taskId)) throw new InputError('会话标识无效。');
  const id = tasks.conversationForTask(taskId);
  const header = ctx.sessions.get(id)?.header ?? (await ctx.sessionPersistence.stat(id))?.header;
  return header?.cwd;
}

function requireTerminal(req, settings) {
  if (req.headers['x-humanagent-terminal'] !== '1' ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
    throw new InputError('请在工作台中使用终端。', 403);
  }
  if (!settings.value.terminal) throw new InputError('终端已在插件设置中关闭。', 403);
}

function responseAbort(res) {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else res.once('close', () => controller.abort());
  return controller;
}

function json(res, status, value) {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  const limit = 512 * 1024;
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new InputError('请求需要使用 JSON。', 415);
  }
  if (Number(req.headers['content-length']) > limit) throw new InputError('请求超过大小上限。', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new InputError('请求超过大小上限。', 413);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError('无法解析 JSON 请求。');
  }
}
