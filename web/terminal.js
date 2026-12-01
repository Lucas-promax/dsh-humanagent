const terminalFont = 'ui-monospace, Consolas, monospace';
const terminalOptions = {
  fontFamily: terminalFont, fontSize: 13, lineHeight: 1.23, cursorBlink: true, scrollback: 1800,
  theme: { background: '#141d2b', foreground: '#d6e0ee', cursor: '#aebfff', selectionBackground: '#3a5579' },
};

export function mountTerminal({ panel, onInsert, onClose, notice }) {
  const output = panel.querySelector('.terminal-output');
  const status = panel.querySelector('.terminal-status');
  const restart = panel.querySelector('[data-restart]');
  const insert = panel.querySelector('[data-insert]');
  let session;
  let insertable = false;

  async function request(path = '', { method = 'GET', body, signal, keepalive } = {}) {
    const response = await fetch(`./api/tools/terminal${path}`, {
      method, signal, keepalive,
      headers: { 'x-humanagent-terminal': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '无法连接工作台终端。');
    return data;
  }

  function updateStatus(state, text) {
    status.dataset.state = state;
    status.textContent = text;
    restart.hidden = state !== 'ended';
  }

  function release(id) {
    if (id) void request(`/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {});
  }

  function close() {
    if (session) {
      const previous = session;
      session = undefined;
      previous.controller.abort();
      clearTimeout(previous.inputTimer);
      previous.observer?.disconnect();
      previous.terminal?.dispose();
      release(previous.id);
    }
    panel.hidden = true;
  }

  const canvas = document.createElement('canvas').getContext('2d');
  canvas.font = `13px ${terminalFont}`;
  const cellWidth = canvas.measureText('0123456789').width / 10;
  function dimensions() {
    return {
      cols: Math.max(2, Math.min(240, Math.floor((output.clientWidth - 18) / cellWidth))),
      rows: Math.max(1, Math.min(120, Math.floor((output.clientHeight - 2) / (terminalOptions.fontSize * terminalOptions.lineHeight)))),
    };
  }

  async function sendInput(state) {
    state.inputTimer = undefined;
    if (state.sending || !state.id || state.controller.signal.aborted || !state.input) return;
    state.sending = true;
    const length = /^[\uDC00-\uDFFF]/u.test(state.input.slice(16_384, 16_385)) ? 16_385 : 16_384;
    const input = state.input.slice(0, length);
    state.input = state.input.slice(input.length);
    try {
      await request(`/${state.id}`, { method: 'POST', body: { input }, signal: state.controller.signal });
    } catch (error) {
      if (session === state) notice(error.message);
    } finally {
      state.sending = false;
      if (state.input) queueInput(state);
    }
  }

  function queueInput(state) {
    if (!state.inputTimer && !state.sending && !state.controller.signal.aborted) {
      state.inputTimer = setTimeout(() => void sendInput(state), 15);
    }
  }

  async function readOutput(state) {
    let offset = 0;
    while (!state.controller.signal.aborted) {
      const response = await request(`/${state.id}?offset=${offset}`, { signal: state.controller.signal });
      if (session !== state) return;
      offset = response.offset;
      if (response.skipped) {
        state.terminal.reset();
        state.terminal.writeln('\r\n[已跳过较早的终端输出]');
      }
      if (response.output) {
        const signal = state.controller.signal;
        await new Promise((resolve) => {
          function done() {
            signal.removeEventListener('abort', done);
            resolve();
          }
          signal.addEventListener('abort', done, { once: true });
          state.terminal.write(response.output, done);
        });
        if (session !== state) return;
      }
      if (response.exited) {
        updateStatus('ended', response.failed ? '终端连接中断' : 'Shell 已退出');
        return;
      }
    }
  }

  async function open(taskId) {
    close();
    panel.hidden = false;
    updateStatus('connecting', '正在启动终端…');
    const state = { taskId, controller: new AbortController(), input: '' };
    session = state;
    try {
      const { Terminal } = await import('./vendor/xterm.mjs');
      if (session !== state) return;
      const bounds = dimensions();
      const terminal = state.terminal = new Terminal({ ...terminalOptions, ...bounds });
      terminal.open(output);
      terminal.focus();
      terminal.onData((input) => {
        if (state.input.length >= 100_000) return;
        state.input += input;
        queueInput(state);
      });
      // Wait for a response even if the pane closes so a newly allocated PTY can be released immediately.
      const opened = await request('', { method: 'POST', body: { taskId, ...bounds } });
      if (session !== state) return release(opened.id);
      state.id = opened.id;
      updateStatus('online', `${opened.shell} · ${opened.cwd}`);
      queueInput(state);
      let resizing = Promise.resolve();
      const resize = () => {
        if (session !== state || status.dataset.state !== 'online') return;
        const { cols, rows } = dimensions();
        if (terminal.cols === cols && terminal.rows === rows) return;
        terminal.resize(cols, rows);
        resizing = resizing.then(() => {
          if (session !== state || terminal.cols !== cols || terminal.rows !== rows) return;
          return request(`/${state.id}`, { method: 'POST', body: { cols, rows }, signal: state.controller.signal });
        }).catch((error) => {
          if (session === state && status.dataset.state === 'online') notice(error.message);
        });
      };
      state.observer = new ResizeObserver(resize);
      state.observer.observe(output);
      await readOutput(state);
    } catch (error) {
      if (session === state) updateStatus('ended', error.message);
    }
  }

  panel.querySelector('[data-close]').addEventListener('click', () => {
    close();
    onClose();
  });
  restart.addEventListener('click', () => { if (session) void open(session.taskId); });
  panel.querySelector('[data-clear]').addEventListener('click', () => {
    session?.terminal?.clear();
    session?.terminal?.focus();
  });
  insert.addEventListener('click', () => {
    const terminal = session?.terminal;
    if (!terminal || !insertable) return;
    const buffer = terminal.buffer.active;
    const lines = [];
    const last = buffer.baseY + buffer.cursorY;
    for (let index = Math.max(0, last - 29); index <= last; index++) {
      lines.push(buffer.getLine(index)?.translateToString(true) ?? '');
    }
    const text = terminal.getSelection() || lines.join('\n').trim();
    if (text) onInsert(text);
    else notice('终端还没有可插入的内容。');
  });
  window.addEventListener('pagehide', close);

  return {
    open, close,
    get visible() { return !panel.hidden; },
    setInsertable(value) {
      insertable = value;
      insert.disabled = !value;
    },
  };
}
