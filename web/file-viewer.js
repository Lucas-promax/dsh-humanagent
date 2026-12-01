export function mountFileViewer(container, { taskId, initialPath = '', standalone = false }) {
  container.innerHTML = `
    <form class="file-path-form">
      <label>文件路径
        <input type="text" required spellcheck="false" maxlength="4096" placeholder="例如 ./test-artifact.png">
      </label>
      <button type="submit" class="primary">打开文件</button>
      ${standalone ? '' : '<a class="small" target="_blank" rel="noopener noreferrer">新标签页 ↗</a>'}
    </form>
    <div class="file-meta" role="status" hidden></div>
    <p class="file-error" role="alert" hidden></p>
    <div class="file-preview"></div>`;
  const form = container.querySelector('form');
  const input = form.elements[0];
  const tabLink = form.querySelector('a');
  const meta = container.querySelector('.file-meta');
  const error = container.querySelector('.file-error');
  const preview = container.querySelector('.file-preview');
  let imageURL;
  let controller;

  function updateLink() {
    if (!tabLink) return;
    const url = new URL('./file-viewer.html', location.href);
    const params = new URLSearchParams();
    if (taskId()) params.set('task', taskId());
    if (input.value) params.set('path', input.value);
    url.hash = params.toString();
    tabLink.href = url.href;
  }

  function clear() {
    controller?.abort();
    if (imageURL) URL.revokeObjectURL(imageURL);
    imageURL = undefined;
    preview.replaceChildren();
    error.hidden = true;
    meta.hidden = true;
  }

  async function load() {
    clear();
    const request = new AbortController();
    controller = request;
    meta.textContent = '正在读取文件…';
    meta.hidden = false;
    try {
      const response = await fetch(new URL('./api/tools/file', location.href), {
        method: 'POST',
        signal: request.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: input.value, taskId: taskId() || undefined }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || '无法预览此文件。');
      }
      const name = decodeURIComponent(response.headers.get('x-file-name') || '');
      const size = new Intl.NumberFormat('zh-CN').format(Number(response.headers.get('x-file-size')));
      const truncated = response.headers.get('x-preview-truncated') === 'true';
      const mediaType = response.headers.get('content-type') || '';
      if (mediaType.startsWith('image/')) {
        const blob = await response.blob();
        if (request.signal.aborted) return;
        const image = document.createElement('img');
        imageURL = URL.createObjectURL(blob);
        image.src = imageURL;
        image.alt = name;
        preview.replaceChildren(image);
      } else {
        const text = (await response.text()).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
        if (request.signal.aborted) return;
        const code = document.createElement('pre');
        code.textContent = text;
        const lines = text.split('\n').length;
        if (lines <= 5000) {
          const gutter = document.createElement('pre');
          gutter.className = 'file-gutter';
          gutter.setAttribute('aria-hidden', 'true');
          gutter.textContent = Array.from({ length: lines }, (_, index) => index + 1).join('\n');
          preview.replaceChildren(gutter, code);
        } else {
          preview.replaceChildren(code);
        }
      }
      meta.textContent = `${name} · ${size} B${truncated ? ' · 仅预览前 1 MiB' : ''}`;
    } catch (failure) {
      if (request.signal.aborted) return;
      meta.hidden = true;
      error.textContent = failure.message;
      error.hidden = false;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void load();
  });
  input.addEventListener('input', updateLink);
  input.value = initialPath;
  updateLink();
  if (initialPath) void load();
  return { clear, focus: () => { updateLink(); input.focus(); } };
}

const standalone = document.getElementById('standalone-file-viewer');
if (standalone) {
  const params = new URLSearchParams(location.hash.slice(1));
  mountFileViewer(standalone, {
    taskId: () => params.get('task'),
    initialPath: params.get('path') ?? '',
    standalone: true,
  });
  async function syncTheme() {
    try {
      const response = await fetch(new URL('./api/settings', location.href));
      if (response.ok) document.documentElement.dataset.theme = (await response.json()).workbenchTheme;
    } catch {
      // Keep the current palette if the settings endpoint is temporarily unavailable.
    }
  }
  void syncTheme();
  window.addEventListener('focus', syncTheme);
}
