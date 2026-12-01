import { icon } from './icons.js';

export function mountVoice({ button, status, preview, insert, notice }) {
  const SpeechRecognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  let current;

  function update(phase, text = '') {
    button.dataset.voice = phase;
    const active = phase !== 'idle';
    button.setAttribute('aria-pressed', String(active));
    button.setAttribute('aria-label', active ? '停止语音输入' : '语音输入');
    button.title = active ? '停止语音输入（Alt + V）' : '语音输入（Alt + V）';
    button.replaceChildren(icon(active ? 'stop' : 'microphone'));
    status.hidden = !active;
    preview.textContent = text;
  }

  function reset(recognition) {
    if (recognition !== current) return false;
    current = undefined;
    update('idle');
    return true;
  }

  function toggle() {
    if (button.disabled) return;
    if (current) {
      if (button.dataset.voice !== 'stopping') {
        update('stopping', '正在完成转写…');
        try { current.stop(); } catch { reset(current); }
      }
      return;
    }
    if (!SpeechRecognition) {
      notice('此浏览器不支持语音识别，请使用支持 Web Speech 的浏览器或继续键入。');
      return;
    }
    if (!window.isSecureContext) {
      notice('请用本机地址或 HTTPS 打开工作台，再试语音输入。');
      return;
    }
    const recognition = new SpeechRecognition();
    current = recognition;
    recognition.lang = document.documentElement.lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onstart = () => {
      if (current === recognition && button.dataset.voice !== 'stopping') update('listening', '正在聆听…');
    };
    recognition.onresult = (event) => {
      if (current !== recognition) return;
      const final = [];
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) final.push(event.results[i][0].transcript);
      }
      if (final.length) insert(final.join(''));
      const interim = Array.from(event.results).filter(({ isFinal }) => !isFinal).map((result) => result[0].transcript).join('');
      preview.textContent = interim || (button.dataset.voice === 'stopping' ? '正在完成转写…' : '正在聆听…');
    };
    recognition.onerror = ({ error }) => {
      if (!reset(recognition) || error === 'aborted') return;
      const messages = {
        'not-allowed': '麦克风权限未获准，请检查浏览器权限。',
        'audio-capture': '找不到可用的麦克风。',
        'no-speech': '没有识别到语音，请再试一次。',
        network: '浏览器暂时无法连接语音识别服务。',
        'service-not-allowed': '浏览器无法使用语音识别服务。',
        'language-not-supported': '浏览器的语音识别服务不支持当前语言。',
      };
      notice(messages[error] || '语音识别暂时不可用，请重试。');
    };
    recognition.onend = () => reset(recognition);
    try {
      update('starting', '正在连接麦克风…');
      recognition.start();
    } catch {
      reset(recognition);
      notice('无法启动语音识别，请检查麦克风权限。');
    }
  }

  button.addEventListener('click', toggle);
  update('idle');
  return {
    toggle,
    stop() {
      const recognition = current;
      if (recognition && reset(recognition)) {
        try { recognition.abort(); } catch { /* The browser may have already ended recognition. */ }
      }
    },
  };
}
