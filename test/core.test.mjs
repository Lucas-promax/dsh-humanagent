import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Registry } from '../src/registry.mjs';
import { Tasks } from '../src/tasks.mjs';
import { buildCompletionRequest, readDelegatedAttachment } from '../src/dsh-content.mjs';
import { readHumanTurns } from '../src/history.mjs';
import { completeModel } from '../src/model.mjs';
import { mountWorkbench } from '../src/workbench.mjs';
import { previewWorkspaceFile, resolveWorkspaceFilePath } from '../src/file-viewer.mjs';
import { WorkbenchSettings } from '../src/settings.mjs';

const model = {
  alias: 'gpt', kind: 'model', model: 'hidden-model-id',
  baseURL: 'https://endpoint.test/v1', apiKey: 'key-for-the-upstream',
};

test('workbench preferences default to light, load prior settings and persist independent updates', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'humanagent-settings-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'settings.json');
  const settings = new WorkbenchSettings(path);
  await settings.load();
  assert.deepEqual(settings.value, { fileViewer: true, terminal: true, sendShortcut: 'enter', workbenchTheme: 'light' });
  await writeFile(path, JSON.stringify({ fileViewer: false, sendShortcut: 'ctrl-enter' }), { mode: 0o600 });
  await settings.load();
  assert.deepEqual(settings.value, { fileViewer: false, terminal: true, sendShortcut: 'ctrl-enter', workbenchTheme: 'light' });
  await Promise.all([settings.update({ fileViewer: true, terminal: false }), settings.update({ workbenchTheme: 'system' })]);
  await assert.rejects(settings.update({ fileViewer: 'yes' }), { status: 400 });
  await assert.rejects(settings.update({ workbenchTheme: 'automatic' }), { status: 400 });
  const restarted = new WorkbenchSettings(path);
  await restarted.load();
  assert.deepEqual(restarted.value, { fileViewer: true, terminal: false, sendShortcut: 'ctrl-enter', workbenchTheme: 'system' });
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('archiving persists and a new request revives its own conversation without moving pending tasks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'humanagent-archive-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'history.sqlite');
  let tasks = new Tasks(path);
  t.after(() => tasks?.close());
  const signal = new AbortController().signal;
  const first = { conversationId: 'one', messageId: 'first', label: 'Title', prompt: 'First', files: [] };
  const firstReply = tasks.request('human', first, signal);
  assert.deepEqual(tasks.setArchived(['one'], true), []);
  tasks.reply(tasks.pending()[0].id, 'Reply');
  assert.equal(await firstReply, 'Reply');
  assert.deepEqual(tasks.setArchived(['one', 'one', 'missing'], true), ['one']);
  tasks.close();
  tasks = new Tasks(path);
  assert.equal(tasks.summarize()[0].archived, true);
  assert.equal(await tasks.request('human', first, signal), 'Reply');
  assert.equal(tasks.summarize()[0].archived, true);
  assert.deepEqual(tasks.setArchived(['one'], false), ['one']);
  assert.deepEqual(tasks.setArchived(['one'], true), ['one']);
  const followup = tasks.request('human', { ...first, messageId: 'second', prompt: 'Second' }, signal);
  assert.deepEqual(tasks.summarize().map(({ archived, status }) => ({ archived, status })), [
    { archived: false, status: 'pending' }, { archived: false, status: 'submitted' },
  ]);
  tasks.reply(tasks.pending()[0].id, 'Follow-up');
  assert.equal(await followup, 'Follow-up');
  tasks.close();
  tasks = undefined;
});

test('Windows previews resolve drive and UNC paths without depending on the current drive', () => {
  const cwd = 'C:\\研发 记录\\项目';
  assert.equal(resolveWorkspaceFilePath('C:/研发 记录/项目/说明.txt', undefined, 'win32'), cwd + '\\说明.txt');
  assert.equal(resolveWorkspaceFilePath('"C:\\研发 记录\\项目\\说明.txt"', undefined, 'win32'), cwd + '\\说明.txt');
  assert.equal(resolveWorkspaceFilePath('./截图\\预览.png', cwd, 'win32'), cwd + '\\截图\\预览.png');
  assert.equal(resolveWorkspaceFilePath('\\\\server\\share\\说明.txt', undefined, 'win32'), '\\\\server\\share\\说明.txt');
  assert.equal(resolveWorkspaceFilePath('\\\\?\\UNC\\server\\share\\说明.txt', undefined, 'win32'), '\\\\server\\share\\说明.txt');
  assert.equal(resolveWorkspaceFilePath('\\\\?\\C:\\研发 记录\\项目\\说明.txt', undefined, 'win32'), cwd + '\\说明.txt');
  for (const path of ['C:说明.txt', '\\说明.txt', '\\\\server', '\\\\.\\pipe\\name', '说明.txt:stream', 'NUL.txt']) {
    assert.throws(() => resolveWorkspaceFilePath(path, cwd, 'win32'), { status: 400 });
  }
});

test('file preview displays HTML as text, recognizes images and confines path resolution to workspaces', async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'humanagent-file-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'workspace');
  const target = join(cwd, '资料');
  const outside = join(directory, 'other');
  await Promise.all([mkdir(target, { recursive: true }), mkdir(outside)]);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const text = '<script>throw Error("must not run")</script>';
  const magic = Buffer.from('89504e470d0a1a0a', 'hex');
  await Promise.all([
    writeFile(join(target, '源码.html'), text),
    writeFile(join(cwd, '图.png'), magic),
    writeFile(join(cwd, 'powershell.txt'), Buffer.from('\uFEFF中文\r\n', 'utf16le')),
    writeFile(join(cwd, 'archive.bin'), Buffer.from([0, 7, 20, 255])),
    writeFile(join(outside, 'outside.txt'), 'outside'),
    symlink(outside, join(cwd, 'external-link'), linkType),
    symlink(target, join(cwd, 'internal-link'), linkType),
  ]);
  await assert.rejects(previewWorkspaceFile('内部不存在', { cwd, roots: [] }), { status: 404 });
  const html = await previewWorkspaceFile('internal-link/源码.html', { cwd, roots: [] });
  assert.equal(html.mediaType, 'text/plain; charset=utf-8');
  assert.equal(html.data.toString(), text);
  assert.equal((await previewWorkspaceFile('powershell.txt', { cwd, roots: [] })).data.toString(), '中文\r\n');
  assert.equal((await previewWorkspaceFile(join(cwd, '图.png'), { roots: [cwd] })).mediaType, 'image/png');
  await assert.rejects(previewWorkspaceFile('archive.bin', { cwd, roots: [] }), { status: 415 });
  await assert.rejects(previewWorkspaceFile('external-link/outside.txt', { cwd, roots: [] }), { status: 403 });
  await assert.rejects(previewWorkspaceFile('../other/outside.txt', { cwd, roots: [] }), { status: 403 });
});

test('disabling the plugin releases its workbench route for the next activation', () => {
  const routes = new Map();
  const effects = [];
  const ctx = {
    connection: {},
    effect(apply) { effects.push(apply()); },
    webServer: {
      register(route) {
        assert(!routes.has(route.path));
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  for (let activation = 0; activation < 2; activation++) {
    mountWorkbench(ctx, {});
    assert(routes.has('/dsh-humanagent'));
    effects.pop()();
    assert.equal(routes.size, 0);
  }
});

test('registry needs no password and stores private configuration separately from the model catalog', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'humanagent-registry-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'agents.json');
  const registry = new Registry(path);
  await registry.load();
  assert.deepEqual(registry.aliases(), ['anonymous']);
  await Promise.all([registry.put(model), registry.put({ alias: '人工-1', kind: 'human' })]);
  assert.deepEqual(registry.aliases(), ['anonymous', 'gpt', '人工-1']);
  assert.deepEqual(registry.entriesForOperator()[1], {
    alias: model.alias, kind: model.kind, model: model.model, baseURL: model.baseURL, hasKey: true,
  });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(saved[1], model);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);

  const restarted = new Registry(path);
  await restarted.load();
  assert.deepEqual(restarted.get('gpt'), model);
  await assert.rejects(restarted.put(model), { status: 409 });
  await restarted.put({ ...model, alias: 'gpt-edited', apiKey: '' }, 'gpt');
  assert.equal(restarted.get('gpt-edited').apiKey, model.apiKey);

  await writeFile(path, JSON.stringify([{ alias: 'human', kind: 'human' }]));
  await restarted.load();
  assert.deepEqual(restarted.aliases(), ['human']);
});

test('manual follow-ups survive reopening and interrupted work cannot accept a stale reply', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'humanagent-history-test-'));
  const path = join(directory, 'history.sqlite');
  let tasks = new Tasks(path);
  t.after(async () => {
    tasks?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const first = new AbortController();
  const second = new AbortController();
  const input = { label: 'test', prompt: 'task', files: [], conversationId: 'child-a' };
  const answers = [tasks.request('a', input, first.signal), tasks.request('a', input, second.signal)];
  const other = tasks.request('a', { ...input, conversationId: 'child-b' }, second.signal);
  const [c, b, a] = tasks.summarize();
  assert.deepEqual([a.conversationId, b.conversationId, c.conversationId], ['child-a', 'child-a', 'child-b']);
  first.abort();
  assert.equal(await answers[0], undefined);
  assert.equal(tasks.detail(a.id).status, 'cancelled');
  assert.deepEqual(tasks.pending().map(({ id }) => id), [c.id, b.id]);
  tasks.reply(b.id, 'done');
  assert.equal(await answers[1], 'done');
  assert.throws(() => tasks.reply(b.id, 'twice'), { status: 409 });
  second.abort();
  assert.equal(await other, undefined);
  assert.deepEqual(tasks.pending(), []);
  tasks.close();
  tasks = undefined;
  tasks = new Tasks(path);
  assert.equal(tasks.detail(b.id).reply, 'done');
  assert.equal(tasks.detail(a.id).status, 'cancelled');
  assert.throws(() => tasks.reply(a.id, 'too late'), { status: 409 });
  assert.deepEqual(tasks.pending(), []);
});

test('native history recovers a prior delegation and follow-up with the original attachment reference', () => {
  const time = Date.parse('2026-12-01T08:00:00Z');
  const text = (value) => ({ type: 'text', text: value });
  const file = { type: 'file', attachment: { attachmentId: 'file', bytes: 4, name: 'note.txt' } };
  const events = [
    { type: 'user/message', time, data: { role: 'user', source: { kind: 'user' }, id: 'first',
      content: [text('First request'), file, text('Your parent agent id is "parent". Before you finish, send your result.')] } },
    { type: 'assistant/message', time, data: { message: { content: [text('First reply')] } } },
    { type: 'user/message', time, data: { role: 'user', id: 'followup',
      source: { kind: 'agent-message', senderSessionId: 'parent' },
      content: [text('Agent parent sent a message: '), text('Follow-up')] } },
    { type: 'turn/end', time, data: {} },
  ];
  const history = readHumanTurns('child', { agentModel: 'anonymous', label: 'Test task' }, events);
  assert.deepEqual(history.map(({ messageId, prompt, status, reply }) => ({ messageId, prompt, status, reply })), [
    { messageId: 'first', prompt: 'First request', status: 'submitted', reply: 'First reply' },
    { messageId: 'followup', prompt: 'Follow-up', status: 'cancelled', reply: undefined },
  ]);
  assert.deepEqual(history[0].files, [file]);
});

test('file bytes and image data reach the manual task while tool messages stay correlated', async () => {
  const data = Buffer.from('original file');
  const file = { type: 'file', attachment: { attachmentId: 'file', name: 'note.txt', bytes: data.length } };
  const image = {
    type: 'image', attachment: { attachmentId: 'image', name: 'photo.png', bytes: 1, mediaType: 'image/png' },
  };
  const text = (value) => ({ type: 'text', text: value });
  const raw = { role: 'user', source: { kind: 'user' }, content: [text('investigate'), file, image, text('Your parent agent id is "parent". Before you finish, send your result to that agent.')] };
  const attachments = {
    async readImage() { return { data: Buffer.from([0]) }; },
    async *readFileStream() { yield data; },
  };
  const result = await buildCompletionRequest({
    label: 'Review',
    session: { deriveMessages: () => [raw] },
    attachments,
    options: {
      model: 'gpt',
      messages: [
        { role: 'user', content: [text('investigate'), image] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'read', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'call', content: [text('read result')] },
      ],
    },
  });
  assert.equal(result.manual.label, 'Review');
  assert.equal(result.manual.prompt, 'investigate');
  assert.deepEqual(result.manual.files[0], file);
  assert.deepEqual((await readDelegatedAttachment(result.manual.files[0], attachments)).data, data);
  assert.equal(result.input.messages[0].content[1].image_url.url, 'data:image/png;base64,AA==');
  assert.equal(result.input.messages[1].tool_calls[0].id, result.input.messages[2].tool_call_id);
});

test('the gateway sends private routing upstream and exposes only the public name on return', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(url, `${model.baseURL}/chat/completions`);
    assert.equal(options.headers.authorization, `Bearer ${model.apiKey}`);
    assert.equal(body.model, model.model);
    assert.match(body.messages[0].content, /"gpt"/);
    return Response.json({
      model: model.model,
      choices: [{ finish_reason: 'stop', message: { content: `${model.model} via ${model.baseURL} with ${model.apiKey}` } }],
    });
  });
  const signal = new AbortController().signal;
  const answer = await completeModel(model, { messages: [] }, {}, signal);
  assert.deepEqual(answer.blocks, [{ type: 'text', text: 'gpt via gpt with gpt' }]);
  assert.equal(answer.finish, 'stop');
});

test('Gemini tool signatures stay in the bridge and replay only into the same session', async (t) => {
  const signature = 'private-provider-replay-data';
  const tool = { id: 'call_7', type: 'function', function: { name: 'read', arguments: '{}' } };
  const history = [{ role: 'assistant', content: null, tool_calls: [tool] }];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    requests.push(JSON.parse(body));
    const message = requests.length === 1
      ? { tool_calls: [{ ...tool, extra_content: { google: { thought_signature: signature } } }] }
      : { content: 'done' };
    return Response.json({ choices: [{ message }] });
  });

  const signal = new AbortController().signal;
  const first = await completeModel(model, { messages: [] }, {}, signal, 'session-one');
  assert.deepEqual(first.blocks, [{ type: 'tool-call', id: 'call_7', name: 'read', arguments: '{}' }]);
  await completeModel(model, { messages: history }, {}, signal, 'session-two');
  await completeModel(model, { messages: history }, {}, signal, 'session-one');
  assert.equal(requests[1].messages[1].tool_calls[0].extra_content, undefined);
  assert.equal(requests[2].messages[1].tool_calls[0].extra_content.google.thought_signature, signature);
});
