import { mountFileViewer } from './file-viewer.js';
import { icon } from './icons.js';
import { mountVoice } from './voice.js';
import { mountTerminal } from './terminal.js';

const byId = (id) => document.getElementById(id);
const drafts = new Map();
const entries = new Map();
const expandedAliases = new Map();
let requestedTask = location.hash.slice(1);

let conversationTab;
let archiveView = false;
let activeTab;
let archivedTab;
let conversations = new Map();
let aliases = [];
let composerTask;
let composerVoice;
let queueSignature;
let queueRequest = 0;
let toastTimer;
let settings = { fileViewer: false, terminal: false, sendShortcut: 'enter' };

const sidebar = byId('session-sidebar');
const sidebarToggle = byId('sidebar-toggle');
const compact = matchMedia('(max-width: 700px)');
const toolbox = byId('toolbox');
const fileDialog = byId('file-dialog');
const terminalButton = byId('open-terminal');
const archiveSearch = byId('archive-search');
const terminal = mountTerminal({
  panel: byId('terminal-panel'), notice,
  onInsert(text) {
    const editor = byId('composer').querySelector('textarea');
    if (editor) insertReply(editor, text, '\n');
  },
  onClose() {
    terminalButton.setAttribute('aria-expanded', 'false');
    toolbox.querySelector('summary').focus();
  },
});
byId('archive-icon').append(icon('archive'));
byId('terminal-icon').append(icon('terminal'));
const fileViewer = mountFileViewer(byId('file-viewer'), {
  taskId: () => conversations.get(conversationTab)?.[0]?.id,
});

byId('open-file-viewer').addEventListener('click', () => {
  toolbox.open = false;
  fileDialog.showModal();
  fileViewer.focus();
});
terminalButton.addEventListener('click', () => {
  toolbox.open = false;
  if (terminal.visible) {
    closeTerminal();
    toolbox.querySelector('summary').focus();
    return;
  }
  const task = conversations.get(conversationTab)?.[0];
  if (!task || task.archived) return;
  terminalButton.setAttribute('aria-expanded', 'true');
  void terminal.open(task.id);
});

function closeTerminal() {
  terminal.close();
  terminalButton.setAttribute('aria-expanded', 'false');
}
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
byId('archive-open').addEventListener('click', () => {
  switchSidebarView(true);
  archiveSearch.focus();
});
byId('archive-back').addEventListener('click', () => {
  switchSidebarView(false);
  byId('archive-open').focus();
});
archiveSearch.addEventListener('input', () => renderTabs());
byId('restore-current').addEventListener('click', () => void changeArchive([conversationTab], false));

document.addEventListener('keydown', (event) => {
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing && !event.repeat &&
      event.code === 'KeyV' && composerVoice && !byId('terminal-panel').contains(event.target) && !fileDialog.open) {
    event.preventDefault();
    composerVoice.toggle();
  }
});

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

function notice(message, undo) {
  const node = byId('toast');
  const action = byId('toast-undo');
  byId('toast-message').textContent = message;
  action.hidden = !undo;
  action.onclick = undo ? () => { action.hidden = true; void undo(); } : null;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; action.onclick = null; }, undo ? 7500 : 4200);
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
  const requested = next.find(({ id }) => id === requestedTask);
  const signature = JSON.stringify(data);
  if (signature === queueSignature && !requested) return;
  queueSignature = signature;
  settings = data.settings;
  document.documentElement.dataset.theme = settings.workbenchTheme;
  toolbox.hidden = !settings.fileViewer && !settings.terminal;
  byId('open-file-viewer').hidden = !settings.fileViewer;
  terminalButton.hidden = !settings.terminal;
  if (toolbox.hidden) toolbox.open = false;
  if (!settings.fileViewer && fileDialog.open) fileDialog.close();
  if (!settings.terminal && terminal.visible) closeTerminal();
  aliases = data.aliases;
  const previous = conversations.get(conversationTab)?.[0];
  conversations = new Map();
  for (const task of next) {
    if (!conversations.has(task.conversationId)) conversations.set(task.conversationId, []);
    conversations.get(task.conversationId).push(task);
  }
  if (requested) {
    switchSidebarView(requested.archived, requested.conversationId, requested.id);
    requestedTask = '';
  } else if (previous?.archived && conversations.get(conversationTab)?.[0]?.archived === false) {
    switchSidebarView(false, conversationTab);
  } else {
    showConversation(chooseConversation(conversationTab));
  }

  const available = new Set(next.map(({ id }) => id));
  for (const id of drafts.keys()) if (!available.has(id)) drafts.delete(id);
}

function chooseConversation(preferred) {
  const inView = (tasks) => tasks?.[0]?.archived === archiveView;
  if (inView(conversations.get(preferred))) return preferred;
  if (!archiveView) {
    for (const [id, tasks] of conversations) if (tasks.some(({ status }) => status === 'pending')) return id;
  }
  return [...conversations].find(([, tasks]) => inView(tasks))?.[0];
}

function switchSidebarView(archived, preferred, focusTask) {
  if (archiveView) archivedTab = conversationTab;
  else activeTab = conversationTab;
  if (archiveView !== archived || focusTask) archiveSearch.value = '';
  archiveView = archived;
  showConversation(chooseConversation(preferred ?? (archived ? archivedTab : activeTab)), focusTask);
}

async function changeArchive(ids, archived) {
  try {
    const { changed } = await request('conversations/archive', { method: 'POST', body: { ids, archived } });
    if (!changed.length) {
      if (archived) notice('会话正在等待回复，暂时无法归档。');
    } else if (archived) {
      notice(changed.length === 1 ? '会话已归档' : `已归档 ${changed.length} 个会话`, () => changeArchive(changed, false));
    } else {
      notice(changed.length === 1 ? '已还原至活跃会话' : `已还原 ${changed.length} 个会话`);
    }
    await refreshQueue();
  } catch (error) {
    notice(error.message);
  }
}

function renderTabs(revealAlias) {
  const tabs = byId('task-tabs');
  for (const group of tabs.querySelectorAll('details')) expandedAliases.set(group.dataset.group, group.open);
  const groupKey = (alias) => `${archiveView}:${alias}`;
  if (revealAlias) expandedAliases.set(groupKey(revealAlias), true);
  tabs.replaceChildren();
  const archivedCount = [...conversations.values()].filter((tasks) => tasks[0].archived).length;
  byId('archive-count').textContent = String(archivedCount);
  byId('queue-heading').textContent = archiveView ? `已归档会话 (${archivedCount})` : '代理会话';
  byId('archive-subbar').hidden = !archiveView;
  byId('archive-footer').hidden = archiveView;
  tabs.setAttribute('aria-label', archiveView ? '已归档会话' : '子代理会话');
  const filter = archiveSearch.value.trim().toLowerCase();
  const groups = new Map(archiveView ? [] : aliases.map((alias) => [alias, []]));
  for (const [id, tasks] of conversations) {
    const { alias, archived, label } = tasks[0];
    if (archived !== archiveView || (archiveView && filter && !`${alias} ${label}`.toLowerCase().includes(filter))) continue;
    if (!groups.has(alias)) groups.set(alias, []);
    groups.get(alias).push([id, tasks]);
  }
  let totalPending = 0;
  if (!groups.size) tabs.append(element('p', 'sidebar-empty', archiveView ? '没有匹配的归档会话' : '暂无人类代理'));
  for (const [alias, threads] of groups) {
    const group = element('details', 'agent-group');
    group.dataset.group = groupKey(alias);
    group.open = (archiveView && Boolean(filter)) || (expandedAliases.get(group.dataset.group) ?? (groups.size === 1));
    const heading = element('summary', 'agent-heading');
    heading.append(element('span', 'agent-name', alias));
    const links = element('div', 'thread-list');
    let groupPending = 0;
    const archivable = [];
    for (const [id, tasks] of threads) {
      const pending = tasks.filter(({ status }) => status === 'pending').length;
      groupPending += pending;
      if (!pending) archivable.push(id);
      const row = element('div', 'thread-row');
      const button = element('button', 'thread');
      const label = tasks[0].label;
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
      row.append(button);
      if (!pending) {
        row.append(archiveAction(archiveView ? `还原会话「${label}」` : `归档会话「${label}」`, [id], !archiveView));
      }
      links.append(row);
    }
    if (!threads.length) links.append(element('p', 'sidebar-empty', '暂无会话'));
    totalPending += groupPending;
    heading.append(element('span', groupPending ? 'badge amber' : 'group-count',
      groupPending ? `${groupPending} 待办` : String(threads.length)));
    if (!archiveView && archivable.length > 1) {
      heading.append(archiveAction(`归档 ${alias} 下 ${archivable.length} 个已完成会话`, archivable, true));
    }
    group.append(heading, links);
    tabs.append(group);
  }
  const pending = byId('pending');
  pending.hidden = !totalPending;
  pending.textContent = `${totalPending} 待处理`;
}

function archiveAction(label, ids, archived) {
  const button = element('button', 'archive-action');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(archived ? 'archive' : 'restore'));
  button.addEventListener('click', (event) => {
    event.preventDefault();
    void changeArchive(ids, archived);
  });
  return button;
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
  const first = tasks?.[0];
  const archived = first?.archived === true;
  terminalButton.disabled = !first || archived;
  if ((changed || archived) && terminal.visible) closeTerminal();
  renderTabs(changed || focusTask ? first?.alias : undefined);
  byId('conversation-title').textContent = first?.label ?? '会话';
  const identity = byId('conversation-alias');
  identity.textContent = first?.alias ?? '';
  identity.hidden = !first;
  byId('archived-tag').hidden = !archived;
  byId('archive-banner').hidden = !archived;
  const area = byId('task');
  const visible = new Map(tasks?.map((task) => [task.id, task]));
  // Leave the other requests' editors and attachments in place while one task updates.
  for (const [taskId, entry] of entries) {
    if (visible.get(taskId)?.status !== entry.status) disposeEntry(taskId);
  }
  if (!tasks) {
    area.replaceChildren(archiveView ? empty('暂无归档会话', '已归档的会话可以在这里查看。')
      : empty('暂无人工任务', 'DeepSeek 发来的委派会显示在这里。'));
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
  setComposer(archived ? undefined : tasks.findLast(({ status }) => status === 'pending'));
  if (focusTask) {
    const focused = entries.get(focusTask);
    Promise.all([...entries.values()].map(({ loaded }) => loaded)).then(() => {
      if (focused && entries.get(focusTask) === focused) focused.node.scrollIntoView({ block: 'start' });
    });
  }
}

function setComposer(task) {
  const composer = byId('composer');
  if (composerTask !== task?.id) {
    composerVoice?.stop();
    composerVoice = undefined;
    composerTask = task?.id;
    composer.hidden = !task;
    composer.replaceChildren(...(task ? [replyForm(task)] : []));
  }
  terminal.setInsertable(Boolean(task));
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
  const voiceStatus = element('span', 'voice-status');
  voiceStatus.setAttribute('role', 'status');
  const waveform = element('span', 'voice-wave');
  waveform.setAttribute('aria-hidden', 'true');
  waveform.append(...Array.from({ length: 4 }, () => element('i')));
  const voicePreview = element('span', 'voice-preview');
  voiceStatus.append(waveform, voicePreview);
  const voiceButton = element('button', 'voice-button');
  voiceButton.type = 'button';
  const voice = composerVoice = mountVoice({
    button: voiceButton, status: voiceStatus, preview: voicePreview, notice,
    insert: (text) => insertReply(editor, text, '', false),
  });
  const submit = element('button', 'primary', '提交回复');
  submit.type = 'submit';
  actions.append(errorNode, shortcut, voiceStatus, voiceButton, submit);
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
    voice.stop();
    voiceButton.disabled = true;
    showError(errorNode, '');
    try {
      await request(`tasks/${task.id}/reply`, { method: 'POST', body: { reply: editor.value } });
    } catch (error) {
      showError(errorNode, error.message);
      submit.disabled = false;
      voiceButton.disabled = false;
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

function insertReply(editor, text, separator, focus = true) {
  const { selectionStart: start, selectionEnd: end } = editor;
  const lineBreak = start > 0 && !editor.value.slice(0, start).endsWith('\n') ? separator : '';
  const value = (lineBreak + text).slice(0, editor.maxLength - editor.value.length + end - start);
  if (!value) return;
  editor.setRangeText(value, start, end, 'end');
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  if (focus) editor.focus();
}

function showRequestedTask(taskId) {
  if (!taskId || !/^[0-9a-f-]{1,64}$/u.test(taskId)) return;
  requestedTask = taskId;
  if (location.hash !== `#${taskId}`) history.replaceState(null, '', `#${taskId}`);
  void refreshQueue().catch(() => connection('offline', '连接中断'));
}

window.name = 'dsh-humanagent-workbench';
window.addEventListener('hashchange', () => showRequestedTask(location.hash.slice(1)));
window.addEventListener('message', ({ data, origin }) => {
  if (origin === location.origin && data?.type === 'dsh-humanagent-focus') showRequestedTask(data.taskId);
});
navigator.serviceWorker?.addEventListener('message', ({ data }) => {
  if (data?.type === 'dsh-humanagent-focus') showRequestedTask(data.taskId);
});
if (typeof BroadcastChannel === 'function') {
  const channel = new BroadcastChannel('dsh-humanagent-workbench');
  const pageId = String(Math.random());
  channel.addEventListener('message', ({ data }) => {
    if (data?.type === 'find') channel.postMessage({ type: 'found', request: data.request, pageId });
    if (data?.type === 'focus' && data.pageId === pageId) {
      showRequestedTask(data.taskId);
      window.focus();
    }
  });
}

try {
  await refreshQueue();
  connection('online', '已连接 dsh');
} catch (error) {
  connection('offline', '连接中断');
  byId('task').replaceChildren(empty('无法读取人工任务', error.message));
}
scheduleRefresh();
