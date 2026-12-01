import { mountFileViewer } from './file-viewer.js';

const byId = (id) => document.getElementById(id);
const drafts = new Map();
const entries = new Map();
const expandedAliases = new Map();
let requestedTask = location.hash.slice(1);

let conversationTab;
let conversations = new Map();
let aliases = [];
let composerTask;
let queueSignature;
let queueRequest = 0;
let toastTimer;
let settings = { fileViewer: false, sendShortcut: 'enter' };

const sidebar = byId('session-sidebar');
const sidebarToggle = byId('sidebar-toggle');
const compact = matchMedia('(max-width: 700px)');
const toolbox = byId('toolbox');
const fileDialog = byId('file-dialog');
const fileViewer = mountFileViewer(byId('file-viewer'), {
  taskId: () => conversations.get(conversationTab)?.[0]?.id,
});

byId('open-file-viewer').addEventListener('click', () => {
  toolbox.open = false;
  fileDialog.showModal();
  fileViewer.focus();
});
fileDialog.addEventListener('close', () => {
  fileViewer.clear();
  if (!toolbox.hidden) toolbox.querySelector('summary').focus();
});
document.addEventListener('click', (event) => {
  if (toolbox.open && !toolbox.contains(event.target)) toolbox.open = false;
});
toolbox.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  toolbox.open = false;
  toolbox.querySelector('summary').focus();
});

function setSidebar(open) {
  sidebar.hidden = !open;
  sidebarToggle.setAttribute('aria-expanded', String(open));
  const label = open ? '收起会话列表' : '展开会话列表';
  sidebarToggle.setAttribute('aria-label', label);
  sidebarToggle.title = label;
}

setSidebar(!compact.matches);
sidebarToggle.addEventListener('click', () => setSidebar(sidebar.hidden));

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function request(path, { method = 'GET', body, blob = false } = {}) {
  const response = await fetch(`./api/${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const message = (await response.json().catch(() => ({}))).error;
    throw new Error(message || '控制台暂时无法处理请求。');
  }
  return blob ? response.blob() : response.json();
}

function connection(state, message) {
  const node = byId('connection');
  node.dataset.state = state;
  node.textContent = message;
}

function notice(message) {
  const node = byId('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 4200);
}

function showError(node, message) {
  node.hidden = !message;
  node.textContent = message;
}

function scheduleRefresh() {
  setTimeout(async () => {
    try {
      await refreshQueue();
      connection('online', '已连接 dsh');
    } catch {
      connection('offline', '连接中断');
    }
    scheduleRefresh();
  }, 1200);
}

function empty(title, text) {
  const box = element('div', 'empty');
  box.append(element('h3', '', title), element('p', '', text));
  return box;
}

async function refreshQueue() {
  const revision = ++queueRequest;
  const data = await request('tasks');
  const next = data.tasks;
  if (revision !== queueRequest) return;
  const signature = JSON.stringify(data);
  if (signature === queueSignature) return;
  queueSignature = signature;
  settings = data.settings;
  document.documentElement.dataset.theme = settings.workbenchTheme;
  toolbox.hidden = !settings.fileViewer;
  if (!settings.fileViewer) {
    toolbox.open = false;
    if (fileDialog.open) fileDialog.close();
  }
  aliases = data.aliases;
  conversations = new Map();
  for (const task of next) {
    if (!conversations.has(task.conversationId)) conversations.set(task.conversationId, []);
    conversations.get(task.conversationId).push(task);
  }
  const requested = next.find(({ id }) => id === requestedTask);
  const preferred = next.find(({ status }) => status === 'pending') ?? next[0];
  const selected = requested?.conversationId ?? (conversations.has(conversationTab) ? conversationTab : preferred?.conversationId);
  showConversation(selected, requested?.id);
  if (requested) requestedTask = '';

  const available = new Set(next.map(({ id }) => id));
  for (const id of drafts.keys()) if (!available.has(id)) drafts.delete(id);
}

function renderTabs(revealAlias) {
  const tabs = byId('task-tabs');
  for (const group of tabs.querySelectorAll('details')) expandedAliases.set(group.dataset.alias, group.open);
  if (revealAlias) expandedAliases.set(revealAlias, true);
  tabs.replaceChildren();
  const groups = new Map(aliases.map((alias) => [alias, []]));
  for (const [id, tasks] of conversations) {
    const alias = tasks.at(-1).alias;
    if (!groups.has(alias)) groups.set(alias, []);
    groups.get(alias).push([id, tasks]);
  }
  let totalPending = 0;
  if (!groups.size) tabs.append(element('p', 'sidebar-empty', '暂无人类代理'));
  for (const [alias, threads] of groups) {
    const group = element('details', 'agent-group');
    group.dataset.alias = alias;
    group.open = expandedAliases.get(alias) ?? (groups.size === 1);
    const heading = element('summary', 'agent-heading');
    heading.append(element('span', 'agent-name', alias));
    const links = element('div', 'thread-list');
    let groupPending = 0;
    for (const [id, tasks] of threads) {
      const pending = tasks.filter(({ status }) => status === 'pending').length;
      groupPending += pending;
      const button = element('button', 'thread');
      const label = tasks.at(-1).label;
      button.type = 'button';
      button.setAttribute('aria-current', String(id === conversationTab));
      button.append(element('span', 'thread-label', label));
      if (pending) button.append(element('span', 'badge amber', `${pending} 待办`));
      button.addEventListener('click', () => {
        showConversation(id);
        if (compact.matches) {
          setSidebar(false);
          sidebarToggle.focus();
        } else {
          tabs.querySelector('[aria-current="true"]')?.focus({ preventScroll: true });
        }
      });
      links.append(button);
    }
    if (!threads.length) links.append(element('p', 'sidebar-empty', '暂无会话'));
    totalPending += groupPending;
    heading.append(element('span', groupPending ? 'badge amber' : 'group-count',
      groupPending ? `${groupPending} 待办` : String(threads.length)));
    group.append(heading, links);
    tabs.append(group);
  }
  const pending = byId('pending');
  pending.hidden = !totalPending;
  pending.textContent = `${totalPending} 待处理`;
}

function disposeEntry(id) {
  const entry = entries.get(id);
  for (const url of entry.imageURLs) URL.revokeObjectURL(url);
  entry.node.remove();
  entries.delete(id);
}

function showConversation(id, focusTask) {
  const changed = id !== conversationTab;
  conversationTab = id;
  const tasks = conversations.get(id);
  const first = tasks?.at(-1);
  renderTabs(changed || focusTask ? first?.alias : undefined);
  byId('conversation-title').textContent = first?.label ?? '会话';
  const identity = byId('conversation-alias');
  identity.textContent = first?.alias ?? '';
  identity.hidden = !first;
  const area = byId('task');
  const visible = new Map(tasks?.map((task) => [task.id, task]));
  // Leave the other requests' editors and attachments in place while one task updates.
  for (const [taskId, entry] of entries) {
    if (visible.get(taskId)?.status !== entry.status) disposeEntry(taskId);
  }
  if (!tasks) {
    area.replaceChildren(empty('暂无人工任务', 'DeepSeek 发来的委派会显示在这里。'));
    setComposer();
    return;
  }
  if (!entries.size) area.replaceChildren();
  let previous = null;
  for (const task of tasks.toReversed()) {
    let entry = entries.get(task.id);
    if (!entry) {
      entry = { node: element('section', 'task-entry'), status: task.status, imageURLs: new Set() };
      entries.set(task.id, entry);
      area.insertBefore(entry.node, previous ? previous.nextSibling : area.firstChild);
      entry.loaded = loadTask(task.id, entry);
    }
    previous = entry.node;
  }
  if (changed) area.scrollTop = 0;
  setComposer(tasks.findLast(({ status }) => status === 'pending'));
  if (focusTask) {
    const focused = entries.get(focusTask);
    Promise.all([...entries.values()].map(({ loaded }) => loaded)).then(() => {
      if (entries.get(focusTask) === focused) focused.node.scrollIntoView({ block: 'start' });
    });
  }
}

function setComposer(task) {
  const composer = byId('composer');
  if (composerTask !== task?.id) {
    composerTask = task?.id;
    composer.hidden = !task;
    composer.replaceChildren(...(task ? [replyForm(task)] : []));
  }
  if (task) {
    const enterSends = settings.sendShortcut === 'enter';
    const hint = (key, action) => {
      const group = element('span', 'shortcut-action');
      group.append(element('kbd', '', key), ` ${action}`);
      return group;
    };
    composer.querySelector('.shortcut').replaceChildren(
      hint(enterSends ? 'Enter' : 'Ctrl + Enter', '发送'),
      hint(enterSends ? 'Ctrl + Enter' : 'Enter', '换行'),
    );
  }
}

async function loadTask(id, entry) {
  entry.node.replaceChildren(element('p', 'metadata', '正在加载任务…'));
  try {
    const task = await request(`tasks/${id}`);
    if (entries.get(id) === entry) renderTask(entry.node, task, entry);
  } catch (error) {
    if (entries.get(id) === entry) {
      const again = element('button', 'small', '重试');
      again.addEventListener('click', () => { entry.loaded = loadTask(id, entry); });
      entry.node.replaceChildren(element('p', 'form-error', error.message), again);
    }
  }
}

function renderTask(area, task, entry) {
  const time = element('time', 'message-time', new Date(task.createdAt).toLocaleString('zh-CN', { hourCycle: 'h23' }));
  time.dateTime = task.createdAt;
  const incoming = element('div', 'message incoming');
  const incomingMeta = element('div', 'message-meta');
  incomingMeta.append(element('strong', '', 'DeepSeek'), time);
  const prompt = element('div', 'bubble');
  if (task.prompt) prompt.append(element('p', 'payload', task.prompt));
  if (task.files.length) {
    const files = element('div', 'attachments');
    task.files.forEach((file, index) => files.append(attachment(task.id, file, index, entry)));
    prompt.append(files);
  }
  incoming.append(incomingMeta, prompt);

  if (task.reply !== undefined) {
    const outgoing = element('div', 'message outgoing');
    outgoing.append(element('strong', 'message-meta', `你 · ${task.alias}`),
      element('p', 'bubble payload', task.reply));
    area.replaceChildren(incoming, outgoing);
  } else {
    const status = task.status === 'pending' ? '等待回复' : '请求已中断';
    area.replaceChildren(incoming, element('p', 'message-status', status));
  }
}

function attachment(id, file, index, entry) {
  const figure = element('figure', 'attachment');
  const line = element('figcaption', 'attachment-line');
  const download = element('button', 'small', '下载');
  download.type = 'button';
  download.setAttribute('aria-label', `下载 ${file.name}`);
  line.append(element('span', '', file.name), download);
  const path = `tasks/${id}/files/${index}`;

  if (file.preview) {
    const img = element('img');
    img.alt = file.name;
    img.hidden = true;
    figure.append(img);
    request(path, { blob: true }).then((data) => {
      if (entries.get(id) !== entry || !data.type.startsWith('image/')) return;
      const url = URL.createObjectURL(data);
      entry.imageURLs.add(url);
      img.src = url;
      img.hidden = false;
    }).catch(() => {});
  }
  figure.append(line);

  download.addEventListener('click', async () => {
    download.disabled = true;
    try {
      const data = await request(path, { blob: true });
      const url = URL.createObjectURL(data);
      const link = element('a');
      link.href = url;
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (error) {
      notice(error.message);
    } finally {
      download.disabled = false;
    }
  });
  return figure;
}

function replyForm(task) {
  const form = element('form');
  const editor = element('textarea', 'reply');
  editor.setAttribute('aria-label', '任务回复');
  editor.placeholder = '写下要返回给主模型的答案…';
  editor.value = drafts.get(task.id) ?? '';
  editor.required = true;
  editor.maxLength = 100_000;
  const actions = element('div', 'reply-actions');
  const errorNode = element('span', 'form-error');
  errorNode.setAttribute('role', 'alert');
  const shortcut = element('span', 'shortcut');
  const submit = element('button', 'primary', '提交回复');
  submit.type = 'submit';
  actions.append(errorNode, shortcut, submit);
  form.append(editor, actions);

  editor.addEventListener('input', () => drafts.set(task.id, editor.value));
  editor.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return;
    const modified = event.ctrlKey || event.metaKey;
    if (settings.sendShortcut === 'enter' && modified) {
      event.preventDefault();
      if (editor.value.length - (editor.selectionEnd - editor.selectionStart) < editor.maxLength) {
        editor.setRangeText('\n', editor.selectionStart, editor.selectionEnd, 'end');
        drafts.set(task.id, editor.value);
      }
    } else if (settings.sendShortcut === 'enter' || modified) {
      event.preventDefault();
      if (!event.repeat && !submit.disabled) form.requestSubmit();
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    showError(errorNode, '');
    try {
      await request(`tasks/${task.id}/reply`, { method: 'POST', body: { reply: editor.value } });
    } catch (error) {
      showError(errorNode, error.message);
      submit.disabled = false;
      return;
    }
    drafts.delete(task.id);
    notice('回复已提交');
    try {
      await refreshQueue();
    } catch {
      connection('offline', '连接中断');
    }
  });
  return form;
}

try {
  await refreshQueue();
  connection('online', '已连接 dsh');
} catch (error) {
  connection('offline', '连接中断');
  byId('task').replaceChildren(empty('无法读取人工任务', error.message));
}
scheduleRefresh();
