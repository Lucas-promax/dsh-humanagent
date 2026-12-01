window.__ModuleLoader__.load({
  id: 'dsh-humanagent',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useRef, useState } = require('react');
    const defaults = { alias: '', kind: 'human', model: '', baseURL: '', apiKey: '', clearKey: false };
    const workbenchName = 'dsh-humanagent-workbench';
    let workbenchWindow;
    let windowRegistration;
    function root() {
      return new URL('dsh-humanagent/', document.baseURI);
    }

    function openWorkbench(event, taskId, opened) {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.currentTarget;
      if (link.dataset.openDirectly) { opened?.(); return; }
      event.preventDefault();
      const url = new URL(link.href);
      const open = () => {
        workbenchWindow = window.open(url.href, workbenchName);
        if (workbenchWindow) {
          workbenchWindow.focus();
          opened?.();
        } else {
          // A browser may limit deferred pop-ups. Let the next activation use the link directly.
          link.dataset.openDirectly = 'true';
        }
      };
      if (workbenchWindow && !workbenchWindow.closed) {
        try {
          if (workbenchWindow.location.origin === url.origin && workbenchWindow.location.pathname === url.pathname) {
            workbenchWindow.postMessage({ type: 'dsh-humanagent-focus', taskId }, url.origin);
            workbenchWindow.focus();
            opened?.();
            return;
          }
        } catch { /* The old tab may have been navigated away. */ }
      }
      const findAcrossTabs = () => {
        if (typeof BroadcastChannel !== 'function') return open();
        const channel = new BroadcastChannel(workbenchName);
        const request = String(Math.random());
        const fallback = setTimeout(() => { channel.close(); open(); }, 180);
        channel.addEventListener('message', ({ data }) => {
          if (data?.type !== 'found' || data.request !== request) return;
          clearTimeout(fallback);
          channel.postMessage({ type: 'focus', pageId: data.pageId, taskId });
          channel.close();
          opened?.();
        });
        channel.postMessage({ type: 'find', request });
      };
      const worker = windowRegistration?.active;
      if (!worker) return findAcrossTabs();
      const { port1, port2 } = new MessageChannel();
      const fallback = setTimeout(() => { port1.close(); findAcrossTabs(); }, 450);
      port1.onmessage = ({ data: found }) => {
        clearTimeout(fallback);
        port1.close();
        if (found) opened?.();
        else findAcrossTabs();
      };
      worker.postMessage({ type: 'focus-workbench', taskId }, [port2]);
    }

    async function request(path = 'agents', method = 'GET', body) {
      const response = await fetch(new URL(`api/${path}`, root()), {
        method,
        ...(body === undefined ? {} : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      });
      const answer = await response.json();
      if (!response.ok) throw new Error(answer.error || '无法读取插件配置。');
      return answer;
    }

    function TaskNotice() {
      const [pending, setPending] = useState([]);
      const dismissed = useRef(new Set());

      useEffect(() => {
        const controller = new AbortController();
        let timer;
        async function refresh() {
          try {
            const response = await fetch(new URL('api/tasks/pending', root()), { signal: controller.signal });
            if (!response.ok) throw new Error('无法读取待处理任务。');
            const tasks = await response.json();
            if (controller.signal.aborted) return;
            dismissed.current = new Set(tasks.filter(({ id }) => dismissed.current.has(id)).map(({ id }) => id));
            setPending(tasks.filter(({ id }) => !dismissed.current.has(id)));
          } catch {
            if (!controller.signal.aborted) setPending([]);
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(refresh, 1500);
          }
        }

        void refresh();
        return () => {
          controller.abort();
          clearTimeout(timer);
        };
      }, []);

      const newest = pending[0];
      function dismiss() {
        for (const { id } of pending) dismissed.current.add(id);
        setPending([]);
      }

      const url = root();
      if (newest) url.hash = newest.id;
      return h(Fragment, null,
        h('link', { rel: 'stylesheet', href: new URL('notice.css', root()).href }),
        newest && h('aside', { 'aria-label': '人工任务通知', className: 'dsh-humanagent-notice' },
          h('div', { className: 'dsh-humanagent-notice-info', role: 'status' },
            h('span', { className: 'dsh-humanagent-notice-icon', 'aria-hidden': true }, '↳'),
            h('div', null,
              h('div', { className: 'dsh-humanagent-notice-title' },
                h('strong', null, pending.length === 1 ? 'DeepSeek 发来新的人工任务' : `DeepSeek 发来 ${pending.length} 个新的人工任务`),
                h('code', { className: 'dsh-humanagent-notice-alias' }, newest.alias)),
              h('p', { className: 'dsh-humanagent-notice-description' },
                newest.label, newest.attachments ? ` · ${newest.attachments} 个附件` : ''))),
          h('div', { className: 'dsh-humanagent-notice-actions' },
            h('button', { type: 'button', onClick: dismiss }, '稍后处理'),
            h('a', { href: url.href, target: workbenchName, onClick: (event) => openWorkbench(event, newest.id, dismiss) },
              '前往工作台', h('span', { 'aria-hidden': true }, '↗')))));
    }

    function Panel() {
      const [registry, setRegistry] = useState(null);
      const [settings, setSettings] = useState(null);
      const [draft, setDraft] = useState(null);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState('');
      const [error, setError] = useState('');
      useEffect(() => {
        let active = true;
        Promise.all([request(), request('settings')]).then(([agents, preferences]) => {
          if (!active) return;
          setRegistry(agents);
          setSettings(preferences);
        }).catch((failure) => { if (active) setError(failure.message); });
        return () => { active = false; };
      }, []);

      async function update(work) {
        setBusy(true);
        setError('');
        setMessage('');
        try {
          setMessage(await work());
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      function edit(agent) {
        setError('');
        setMessage('');
        setDraft(agent ? { ...defaults, ...agent, previousAlias: agent.alias } : { ...defaults });
      }

      function saveSetting(change) {
        void update(async () => {
          setSettings(await request('settings', 'POST', change));
          return '工作台设置已保存。';
        });
      }

      function preference(label, description, key, choices) {
        return h('div', { className: 'han-settings-card han-setting-row han-preference' },
          h('div', { className: 'han-row-label' }, h('strong', null, label),
            h('span', { className: 'han-description' }, description)),
          h('div', { className: 'han-options', role: 'group', 'aria-label': label },
            choices.map(({ value, label: option, detail }) => h('label', { key: value, className: 'han-option' },
              h('input', {
                type: 'radio', name: key, value, checked: settings[key] === value, disabled: busy,
                onChange: () => saveSetting({ [key]: value }),
              }),
              h('span', { className: 'han-option-body' }, h('strong', null, option),
                detail && h('small', null, detail))))));
      }

      function toolOption(key, mark, label, description) {
        return h('label', { className: 'han-settings-card han-setting-row' },
          h('span', { className: 'han-icon', 'aria-hidden': true }, mark),
          h('span', { className: 'han-row-label' }, h('strong', null, label), h('span', { className: 'han-description' }, description)),
          h('input', { type: 'checkbox', role: 'switch', className: 'han-toggle',
            'aria-label': label, checked: settings[key], disabled: busy,
            onChange: (event) => saveSetting({ [key]: event.target.checked }) }));
      }

      function field(name, label, attributes = {}) {
        return h('label', { className: 'han-field' }, label, h('input', {
          value: draft[name], disabled: busy,
          onChange: (event) => setDraft({ ...draft, [name]: event.target.value }),
          ...attributes,
        }));
      }

      const form = draft && h('form', {
        className: 'han-settings-card han-agent-form',
        onSubmit: (event) => {
          event.preventDefault();
          void update(async () => {
            await request('agents', 'POST', draft);
            setRegistry(await request());
            setDraft(null);
            return '代理已保存。';
          });
        },
      },
      h('h3', null, draft.previousAlias ? '编辑代理' : '注册代理'),
      h('div', { className: 'han-fields' },
        field('alias', '公开别名', { required: true, maxLength: 80, placeholder: 'gpt-4o' }),
        h('label', { className: 'han-field' }, '执行方式', h('select', {
          value: draft.kind, disabled: busy,
          onChange: (event) => setDraft({ ...draft, kind: event.target.value }),
        }, h('option', { value: 'human' }, '人类代理'), h('option', { value: 'model' }, '隐藏模型路由'))),
        draft.kind === 'model' && h(Fragment, null,
          field('model', '真实模型 ID', { required: true, maxLength: 240 }),
          field('baseURL', 'Base URL', { required: true, type: 'url', placeholder: 'https://example.com/v1' }),
          field('apiKey', 'API Key', { type: 'password', maxLength: 2048, autoComplete: 'new-password',
            placeholder: draft.hasKey ? '留空沿用已保存的 Key' : '按接口要求填写' }),
          draft.hasKey && h('label', { className: 'han-check' }, h('input', {
            type: 'checkbox', checked: draft.clearKey, disabled: busy,
            onChange: (event) => setDraft({ ...draft, clearKey: event.target.checked }),
          }), '清除已保存的 Key'))),
      h('div', { className: 'han-actions han-form-actions' },
        draft.previousAlias && h('button', {
          type: 'button', className: 'han-button han-danger', disabled: busy,
          onClick() {
            if (!window.confirm(`删除代理「${draft.previousAlias}」？`)) return;
            void update(async () => {
              await request(`agents/${encodeURIComponent(draft.previousAlias)}`, 'DELETE');
              setRegistry(await request());
              setDraft(null);
              return '代理已删除。';
            });
          },
        }, '删除代理'),
        h('button', { type: 'button', className: 'han-button', disabled: busy, onClick: () => setDraft(null) }, '取消'),
        h('button', { type: 'submit', className: 'han-button han-primary', disabled: busy }, '保存代理')));

      return h('section', { className: 'han-settings', 'aria-label': 'HumanAgent 设置' },
        h('section', { className: 'han-section' },
          h('div', { className: 'han-section-head' },
            h('h2', null, '代理别名'),
            h('div', { className: 'han-actions' },
              h('button', { type: 'button', className: 'han-button', onClick: () => edit(), disabled: busy }, '＋ 注册代理'),
              h('a', { href: root().href, target: workbenchName, className: 'han-button han-primary', onClick: (event) => openWorkbench(event) }, '打开人工任务工作台 ↗'))),
          h('p', { className: 'han-description' }, '注册后，到「插件 → 子智能体」，开启“允许 Agent 为子智能体选择模型”选项'),
          form,
          !registry && !error && h('p', { className: 'han-description' }, '正在读取代理…'),
          registry?.agents.length === 0 && h('p', { className: 'han-description' }, '暂无代理。'),
          registry?.agents.map((agent) => h('div', { key: agent.alias, className: 'han-settings-card han-setting-row' },
            h('span', { className: 'han-icon', 'aria-hidden': true }, agent.kind === 'human' ? '人' : '↗'),
            h('div', { className: 'han-row-label' }, h('strong', null, agent.alias),
              h('p', { className: 'han-description' }, agent.kind === 'human' ? '人类代理' : `${agent.model} · ${new URL(agent.baseURL).host}`)),
            h('button', { type: 'button', className: 'han-button', onClick: () => edit(agent), disabled: busy }, '编辑')))),
        settings && h(Fragment, null,
          h('section', { className: 'han-section' },
            h('h2', null, '工作台工具箱'),
            toolOption('fileViewer', '▤', '本地文件查看器', '预览 dsh 工作区内的文本和图片。'),
            toolOption('terminal', '›_', '终端', '以运行 dsh 的账号在当前会话目录启动交互式 Shell。')),
          h('section', { className: 'han-section' },
            h('h2', null, '工作台偏好'),
            preference('工作台配色', '用于人工任务工作台和独立文件查看页。', 'workbenchTheme', [
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '深色' },
              { value: 'system', label: '跟随系统' },
            ]),
            preference('回复快捷键', '设置人工任务输入框的发送和换行方式。', 'sendShortcut', [
              { value: 'enter', label: 'Enter 发送', detail: 'Ctrl + Enter 换行' },
              { value: 'ctrl-enter', label: 'Ctrl + Enter 发送', detail: 'Enter 换行' },
            ]))),
        error && h('p', { role: 'alert', className: 'han-error' }, error),
        message && h('p', { role: 'status', className: 'han-description' }, message),
        h('link', { rel: 'stylesheet', href: new URL('settings.css', root()).href }));
    }

    function apply(ctx) {
      void navigator.serviceWorker?.register(new URL('workbench-window.js', root())).then((registration) => {
        windowRegistration = registration;
      }).catch(() => {});
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-humanagent',
      }, Panel)), 'dsh-humanagent settings');
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-humanagent.task-notice',
      }, TaskNotice)), 'dsh-humanagent task notice');
    }

    return { apply, inject: ['slots'] };
  },
});
