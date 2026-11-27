import React, { useState, useEffect, useRef, useMemo } from 'react';
import { doc, setDoc, onSnapshot } from 'firebase/firestore';
import { auth, db } from './firebaseClient.js';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { previewTaskExecution, resolvePreviewModel } from './utils/tokenEstimator.js';
import { MODEL_META } from './ModelTelemetryDashboard.jsx';
import { bundleFromFolderFileList, bundleFromZipFile, isSecretFileName, containsSecret } from './utils/projectBundler.js';
import { compressImageFileToInline } from './utils/imageCompressor.js';

const DEFAULT_PROMPTS = [
  { id: 'def_1', label: 'Ревью кода', template: 'Сделай продакшен-ревью этого кода и найди скрытые баги:\n\n', builtin: true },
  { id: 'def_2', label: 'Найти баг', template: 'Помоги найти причину ошибки и предложи минимальный фикс:\n\n', builtin: true },
  { id: 'def_3', label: 'Архитектура', template: 'Спроектируй отказоустойчивую архитектуру для следующей задачи:\n\n', builtin: true },
  { id: 'def_4', label: 'Сократить', template: 'Перепиши этот текст короче, структурно и по делу:\n\n', builtin: true }
];

const RESPONSE_STYLES = {
  normal: { label: 'Стиль: Обычный', directive: '' },
  brief: { label: 'Стиль: Кратко', directive: 'Отвечай максимально кратко и по сути (2-4 предложения или короткий список без воды).' },
  code_only: { label: 'Стиль: Только код', directive: 'Верни только готовый рабочий код с краткими комментариями внутри, без лишних вступлений.' },
  detailed: { label: 'Стиль: Подробно', directive: 'Дай подробный пошаговый разбор с примерами, граничными случаями и выводами.' }
};

function loadCustomPrompts() {
  try {
    const raw = localStorage.getItem('aoc_custom_prompts_v1');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (_e) {}
  return [];
}

function formatFriendlyError(rawReason) {
  if (!rawReason) return 'Неизвестный сбой генерации';
  const text = String(rawReason);
  if (text.startsWith('team_limit_exceeded')) {
    return 'Запрос не помещается в остаток общего дневного лимита команды. Обратитесь к администратору или подождите до завтра.';
  }
  if (text.startsWith('daily_limit_exceeded')) {
    return 'Запрос не помещается в остаток дневного лимита токенов. Сократите запрос, подождите до завтра или попросите администратора увеличить лимит.';
  }
  if (text.includes('429') || text.includes('RESOURCE_EXHAUSTED')) {
    const retryMatch = text.match(/retry in (\d+)/i) || text.match(/"retryDelay":\s*"(\d+)s"/i);
    return retryMatch
      ? 'Превышен лимит Free Tier (429). Повторите через ' + retryMatch[1] + ' сек.'
      : 'Превышен лимит запросов API (429). Подождите минуту и нажмите «Повторить».';
  }
  if (text.includes('User location is not supported')) {
    return 'Регион IP воркера не поддерживается Gemini API (включите VPN для воркера).';
  }
  if (text.includes('404') || text.includes('NOT_FOUND')) {
    return 'Модель не найдена в API (404). Проверьте ID модели в shared/constants.js.';
  }
  if (text.includes('fetch failed')) {
    return 'Нет сетевого соединения воркера с Gemini API (проверьте интернет или прокси).';
  }
  if (text.includes('empty_model_response')) {
    return 'Модель вернула пустой ответ (возможно сработал фильтр безопасности).';
  }
  return text.length > 220 ? text.slice(0, 220) + '...' : text;
}

function formatTime(ts) {
  if (!ts) return '';
  try {
    return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
  } catch (_e) {
    return '';
  }
}

function ProcessingSkeleton({ startedAt }) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const base = startedAt || Date.now();
    const tick = () => setElapsedSec(Math.max(0, (Date.now() - base) / 1000));
    tick();
    const id = setInterval(tick, 200);
    return () => clearInterval(id);
  }, [startedAt]);

  return (
    <div className="skeleton-box">
      <div style={{ fontSize: '12px', color: 'var(--accent)', fontWeight: 500 }}>
        Агент думает и генерирует ответ... {elapsedSec.toFixed(1)} сек
      </div>
      <div className="skeleton-line" style={{ width: '92%' }} />
      <div className="skeleton-line" style={{ width: '78%' }} />
      <div className="skeleton-line" style={{ width: '56%' }} />
    </div>
  );
}

function CodeBlock({ inline, className, children, onFixPythonError, ...props }) {
  const [copied, setCopied] = useState(false);
  const [pyRun, setPyRun] = useState(null);
  const unsubRef = useRef(null);

  useEffect(() => {
    return () => {
      if (unsubRef.current) unsubRef.current();
    };
  }, []);

  const rawCode = String(children || '').replace(/\n$/, '');
  const match = /language-([\w-]+)/.exec(className || '');
  const isBlock = !inline && (match || rawCode.includes('\n'));

  if (!isBlock) {
    return <code className="inline-code" {...props}>{children}</code>;
  }

  const lang = (match ? match[1] : 'code').toLowerCase();
  const isPython = lang === 'python' || lang === 'py' || lang === 'python3';

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (_e) {}
  };

  const runPython = async () => {
    const uid = auth.currentUser?.uid;
    if (!uid) {
      window.alert('Подождите завершения авторизации перед запуском Python.');
      return;
    }
    if (unsubRef.current) unsubRef.current();

    const runId = 'py_' + crypto.randomUUID();
    const runRef = doc(db, 'agent_python_runs', runId);
    setPyRun({ status: 'pending', stdout: '', stderr: '', outputImages: [] });

    try {
      await setDoc(runRef, {
        userId: uid,
        code: rawCode,
        status: 'pending',
        createdAt: Date.now()
      });

      unsubRef.current = onSnapshot(runRef, (snap) => {
        if (!snap.exists()) return;
        const data = snap.data();
        setPyRun(data);
        if (data.status === 'completed' || data.status === 'failed') {
          if (unsubRef.current) {
            unsubRef.current();
            unsubRef.current = null;
          }
        }
      });
    } catch (err) {
      setPyRun({ status: 'failed', exitCode: 1, stdout: '', stderr: err.message || 'Ошибка отправки в Python' });
    }
  };

  const isRunning = pyRun && (pyRun.status === 'pending' || pyRun.status === 'running');

  return (
    <div className="code-card">
      <div className="code-card-header">
        <span>{lang}</span>
        <div className="code-card-actions">
          {isPython && (
            <button
              type="button"
              className="code-card-run"
              onClick={runPython}
              disabled={isRunning}
              title="Выполнить этот Python-код на локальном ПК через воркер" aria-label="Выполнить этот Python-код на локальном ПК через воркер"
            >
              {isRunning ? '⏳ Выполняется...' : '▶ Запустить в Python'}
            </button>
          )}
          <button type="button" className="code-card-copy" onClick={copyCode}>
            {copied ? 'Скопировано ✓' : 'Копировать код'}
          </button>
        </div>
      </div>
      <pre><code {...props}>{rawCode}</code></pre>

      {pyRun && (
        <div className="py-console">
          <div className="py-console-head">
            <span>
              Python: {pyRun.status === 'pending' ? 'в очереди (нужен npm run worker)...' : pyRun.status === 'running' ? 'выполняется...' : pyRun.exitCode === 0 ? '✓ Успешно (' + (pyRun.durationMs || 0) + ' мс)' : '✕ Ошибка (код ' + pyRun.exitCode + ', ' + (pyRun.durationMs || 0) + ' мс)'}
            </span>
            {pyRun.status === 'failed' && onFixPythonError && (
              <button
                type="button"
                className="py-fix-btn"
                onClick={() => onFixPythonError(rawCode, pyRun.stderr || 'Unknown Python error')}
              >
                🔧 Починить ошибку с ИИ
              </button>
            )}
          </div>
          {pyRun.stdout && <div className="py-stdout">{pyRun.stdout}</div>}
          {pyRun.stderr && <div className="py-stderr">{pyRun.stderr}</div>}
          {!pyRun.stdout && !pyRun.stderr && pyRun.status === 'completed' && (
            <div style={{ color: '#94A3B8', fontSize: '11px' }}>(Скрипт завершился без текстового вывода)</div>
          )}
          {Array.isArray(pyRun.outputImages) && pyRun.outputImages.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '10px' }}>
              {pyRun.outputImages.map((img, idx) => (
                <img
                  key={idx}
                  src={'data:' + img.mimeType + ';base64,' + img.data}
                  alt={img.name || 'Python plot'}
                  style={{ maxWidth: '100%', maxHeight: '360px', borderRadius: '8px', background: '#FFFFFF' }}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function AgentChatCluster({
  headerSlot,
  enqueueMultimodal,
  retryFailedTask,
  cancelProcessingTask,
  deleteTask,
  onSaveAnswerToNotes,
  activeNotebookId = 'nb_default',
  activeChatId = 'chat_default',
  systemInstruction = '',
  pinnedIds = [],
  onTogglePin,
  messages = [],
  dailyLimit = 100000,
  todayUsedTokens = 0,
  hasOlder = false,
  onLoadOlder
}) {
  const [preferredTier, setPreferredTier] = useState('auto');
  const [responseStyle, setResponseStyle] = useState('normal');
  const [input, setInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [onlyPinned, setOnlyPinned] = useState(false);
  const [viewMode, setViewMode] = useState(() => { try { return localStorage.getItem('aoc_view_mode') || 'masonry'; } catch (_e) { return 'masonry'; } });
  const toggleViewMode = () => setViewMode((v) => { const next = v === 'masonry' ? 'list' : 'masonry'; try { localStorage.setItem('aoc_view_mode', next); } catch (_e) {} return next; });
  const [customPrompts, setCustomPrompts] = useState(loadCustomPrompts);
  const [collapsedMap, setCollapsedMap] = useState({});
  const [telemetryOpenMap, setTelemetryOpenMap] = useState({});
  const [copiedId, setCopiedId] = useState(null);
  const [savedNoteId, setSavedNoteId] = useState(null);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);
  const zipInputRef = useRef(null);
  const [bundleStatus, setBundleStatus] = useState('');
  const imageInputRef = useRef(null);
  const recognitionRef = useRef(null);
  const [pendingImage, setPendingImage] = useState(null);
  const [isListening, setIsListening] = useState(false);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const recStartMsRef = useRef(0);
  const [pendingAudio, setPendingAudio] = useState(null);

  useEffect(() => {
    try {
      localStorage.setItem('aoc_custom_prompts_v1', JSON.stringify(customPrompts));
    } catch (_e) {}
  }, [customPrompts]);

  const allPrompts = [...DEFAULT_PROMPTS, ...customPrompts];

  const previewModel = resolvePreviewModel(preferredTier);
  const preview = previewTaskExecution({
    text: input,
    dailyLimit,
    todayUsedTokens,
    model: previewModel
  });

  const submitTask = () => {
    const trimmed = input.trim();
    if (!trimmed && !pendingImage && !pendingAudio) return;

    const styleDirective = RESPONSE_STYLES[responseStyle]?.directive || '';
    const combinedSystem = [systemInstruction, styleDirective].filter(Boolean).join('\n\n');

    enqueueMultimodal({
      tempId: crypto.randomUUID(),
      text: trimmed || (pendingAudio ? 'Прослушай голосовое сообщение, кратко расшифруй его и дай ответ по сути.' : 'Проанализируй это изображение и объясни, что на нём показано.'),
      preferredTier,
      notebookId: activeNotebookId,
      chatId: activeChatId,
      ...(pendingImage ? { inlineImage: { mimeType: pendingImage.mimeType, data: pendingImage.data, name: pendingImage.name } } : {}),
      ...(pendingAudio ? { inlineAudio: { mimeType: pendingAudio.mimeType, data: pendingAudio.data, durationSec: pendingAudio.durationSec } } : {}),
      ...(combinedSystem ? { systemInstruction: combinedSystem } : {}),
      createdAt: Date.now()
    });
    setInput('');
    setPendingImage(null);
    setPendingAudio(null);
  };

  const attachImageBlob = async (file) => {
    try {
      setBundleStatus('Сжатие скриншота...');
      const compressed = await compressImageFileToInline(file);
      setPendingImage(compressed);
      setBundleStatus('Скриншот прикреплён (~' + compressed.approxKb + ' КБ)');
      setTimeout(() => setBundleStatus(''), 4000);
    } catch (err) {
      window.alert('Ошибка изображения: ' + err.message);
      setBundleStatus('');
    }
  };

  const handlePaste = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          attachImageBlob(file);
          return;
        }
      }
    }
  };

  const handleToggleVoice = async () => {
    // 1. If already recording via MediaRecorder (Firefox / universal) -> stop and encode
    if (isListening && mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
      setIsListening(false);
      return;
    }

    // 2. If already listening via Web Speech API -> stop
    if (isListening && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsListening(false);
      return;
    }

    // 3. Use Web Speech API when available (Chrome / Edge)
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SpeechRec) {
      const rec = new SpeechRec();
      rec.lang = 'ru-RU';
      rec.interimResults = false;
      rec.continuous = false;
      rec.onstart = () => setIsListening(true);
      rec.onend = () => setIsListening(false);
      rec.onerror = () => setIsListening(false);
      rec.onresult = (event) => {
        const transcript = Array.from(event.results || [])
          .map((r) => r[0]?.transcript || '')
          .join(' ')
          .trim();
        if (transcript) {
          setInput((prev) => (prev.trim() ? prev.trim() + ' ' + transcript : transcript));
        }
      };
      recognitionRef.current = rec;
      rec.start();
      return;
    }

    // 4. Universal MediaRecorder fallback for Firefox -> sends compressed audio directly to Gemini
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      window.alert('Браузер не предоставляет доступ к микрофону. Проверьте разрешения сайта.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredMime = MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')
        ? 'audio/ogg;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';

      const recorder = new MediaRecorder(stream, {
        mimeType: preferredMime,
        audioBitsPerSecond: 24000
      });

      audioChunksRef.current = [];
      recStartMsRef.current = Date.now();

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const durationSec = Math.max(1, Math.round((Date.now() - recStartMsRef.current) / 1000));
        const cleanMime = preferredMime.split(';')[0];
        const blob = new Blob(audioChunksRef.current, { type: cleanMime });
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result || '');
          const base64 = dataUrl.split(',')[1] || '';
          if (base64.length > 440000) {
            window.alert('Запись слишком длинная (лимит ~90 сек / 440 КБ). Запишите сообщение покороче.');
            return;
          }
          setPendingAudio({
            mimeType: cleanMime,
            data: base64,
            previewUrl: dataUrl,
            durationSec,
            approxKb: Math.round((base64.length * 0.75) / 1024)
          });
          setBundleStatus('Голосовое записано (' + durationSec + ' сек) — нажмите «Отправить»');
          setTimeout(() => setBundleStatus(''), 5000);
        };
        reader.readAsDataURL(blob);
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsListening(true);
      setBundleStatus('🔴 Запись голоса... Нажмите 🔴 ещё раз, чтобы остановить');
    } catch (err) {
      setIsListening(false);
      window.alert('Нет доступа к микрофону в Firefox: ' + (err?.message || err) + '\nНажмите на иконку замка/микрофона в адресной строке и разрешите доступ.');
    }
  };

  const applyBundledProject = (result) => {
    const summary =
      'Загружено ' +
      result.includedCount +
      ' из ' +
      result.totalFound +
      ' файлов (~' +
      Math.round(result.charCount / 1000) +
      ' КБ' +
      (result.truncatedCount > 0 ? ', обрезано ' + result.truncatedCount : '') +
      ')';

    if (result.secretFiles?.length) {
      window.alert('Не отправлены файлы с секретами (' + result.secretFiles.length + '):\n' + result.secretFiles.slice(0, 10).join('\n'));
    }

    const saveAsNote =
      onSaveAnswerToNotes &&
      window.confirm(
        'Проект "' +
          result.sourceName +
          '" (' +
          summary +
          ').\n\nНажмите OK — сохранить в Заметки-источники блокнота (чтобы задавать много вопросов по проекту).\nНажмите Отмена — вставить прямо в поле ввода текущего запроса.'
      );

    if (saveAsNote) {
      onSaveAnswerToNotes('Проект: ' + result.sourceName, result.bundleText);
      setBundleStatus('Проект сохранён в Заметки блокнота: ' + summary);
    } else {
      setInput((prev) =>
        prev.trim()
          ? prev + '\n\n' + result.bundleText
          : 'Проанализируй этот проект, найди ошибки и предложи улучшения:\n\n' + result.bundleText
      );
      setBundleStatus('Вставлено в запрос: ' + summary);
      textareaRef.current?.focus();
    }
    setTimeout(() => setBundleStatus(''), 6000);
  };

  const handleAttachFolder = async (e) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    try {
      setBundleStatus('Сканирование папки...');
      const res = await bundleFromFolderFileList(files);
      applyBundledProject(res);
    } catch (err) {
      window.alert('Ошибка чтения папки: ' + err.message);
      setBundleStatus('');
    } finally {
      e.target.value = '';
    }
  };

  const handleAttachZip = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setBundleStatus('Распаковка ZIP-архива...');
      const res = await bundleFromZipFile(file);
      applyBundledProject(res);
    } catch (err) {
      window.alert('Ошибка чтения ZIP: ' + err.message);
      setBundleStatus('');
    } finally {
      e.target.value = '';
    }
  };

  const handleAttachFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 120000) {
      window.alert('Файл слишком большой (максимум 120 КБ для текстовых файлов/исходников).');
      e.target.value = '';
      return;
    }
    if (isSecretFileName(file.name)) {
      window.alert('Файл похож на секретный и не будет прикреплен: ' + file.name);
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result || '');
      if (containsSecret(content)) {
        window.alert('В файле найден ключ или токен, он не будет прикреплен: ' + file.name);
        return;
      }
      const fence = String.fromCharCode(96).repeat(3);
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      const snippet = '\n\nФайл: ' + file.name + '\n' + fence + ext + '\n' + content + '\n' + fence + '\n';
      setInput((prev) => (prev ? prev + snippet : snippet.trimStart()));
      textareaRef.current?.focus();
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleSaveCustomPrompt = () => {
    const templateText = input.trim() || window.prompt('Текст шаблона (можно использовать {{переменная}}):', '');
    if (!templateText || !templateText.trim()) return;
    const label = window.prompt('Короткое название кнопки шаблона:', templateText.slice(0, 22));
    if (!label || !label.trim()) return;
    setCustomPrompts((prev) => [
      ...prev,
      { id: 'cp_' + crypto.randomUUID().slice(0, 8), label: label.trim(), template: templateText.trim() + '\n\n', builtin: false }
    ]);
  };

  const handleDeleteCustomPrompt = (id) => {
    setCustomPrompts((prev) => prev.filter((p) => p.id !== id));
  };

  const applyQuickPrompt = (template) => {
    setInput((prev) => (prev.trim() ? template + prev : template));
    textareaRef.current?.focus();
  };

  const handleFixPythonError = (failedCode, stderrText) => {
    const fence = String.fromCharCode(96).repeat(3);
    const fixPrompt =
      'При выполнении этого Python-кода возникла ошибка. Исправь код и верни рабочую версию:\n\n' +
      fence + 'python\n' + failedCode + '\n' + fence + '\n\nОшибка:\n' +
      fence + '\n' + stderrText + '\n' + fence;

    const styleDirective = RESPONSE_STYLES[responseStyle]?.directive || '';
    const combinedSystem = [systemInstruction, styleDirective].filter(Boolean).join('\n\n');

    enqueueMultimodal({
      tempId: crypto.randomUUID(),
      text: fixPrompt,
      preferredTier,
      notebookId: activeNotebookId,
      chatId: activeChatId,
      ...(combinedSystem ? { systemInstruction: combinedSystem } : {}),
      createdAt: Date.now()
    });
  };

  // Компонент code должен быть одним и тем же между рендерами, иначе вывод Python сбрасывается
  const fixErrorRef = useRef(handleFixPythonError);
  fixErrorRef.current = handleFixPythonError;
  const markdownComponents = useMemo(
    () => ({
      code: (p) => <CodeBlock {...p} onFixPythonError={(code, stderr) => fixErrorRef.current(code, stderr)} />
    }),
    []
  );

  const handleCopy = async (id, text) => {
    try {
      await navigator.clipboard.writeText(text || '');
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    } catch (_e) {}
  };

  const handleEditAndResend = (text) => {
    setInput(text || '');
    textareaRef.current?.focus();
  };

  const handleSaveToNotes = (msg) => {
    if (!onSaveAnswerToNotes || !msg.agentResponse) return;
    const title = (msg.text || 'Ответ агента').replace(/\s+/g, ' ').trim().slice(0, 36);
    onSaveAnswerToNotes(title, msg.agentResponse);
    setSavedNoteId(msg.tempId);
    setTimeout(() => setSavedNoteId((prev) => (prev === msg.tempId ? null : prev)), 1800);
  };

  const pinnedInChatCount = messages.filter((m) => pinnedIds.includes(m.tempId)).length;
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const orderedMessages = [...messages]
    .reverse()
    .filter((msg) => {
      if (onlyPinned && !pinnedIds.includes(msg.tempId)) return false;
      if (!normalizedQuery) return true;
      return (
        (msg.text || '').toLowerCase().includes(normalizedQuery) ||
        (msg.agentResponse || '').toLowerCase().includes(normalizedQuery)
      );
    })
    .sort((a, b) => {
      const aPin = pinnedIds.includes(a.tempId) ? 1 : 0;
      const bPin = pinnedIds.includes(b.tempId) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });

  return (
    <div className="main-pane">
      <div className="fixed-top-region">
        {headerSlot}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitTask();
          }}
          className="composer-region"
        >
          <div className="composer-capsule">
            {pendingAudio && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 12px', borderRadius: '14px', background: 'var(--bg-subtle)' }}>
                <audio controls src={pendingAudio.previewUrl} style={{ height: '32px', maxWidth: '220px' }} />
                <span style={{ fontSize: 'calc(12px * var(--font-scale))', flex: 1 }}>
                  🎤 Голосовое ({pendingAudio.durationSec} сек, ~{pendingAudio.approxKb} КБ)
                </span>
                <button type="button" className="icon-btn" onClick={() => setPendingAudio(null)} title="Удалить запись">✕</button>
              </div>
            )}

            {pendingImage && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 12px', borderRadius: '14px', background: 'var(--bg-subtle)' }}>
                <img src={pendingImage.previewUrl} alt="Скриншот" style={{ width: '48px', height: '48px', objectFit: 'cover', borderRadius: '8px' }} />
                <span style={{ fontSize: 'calc(12px * var(--font-scale))', flex: 1 }}>
                  🖼 {pendingImage.name} (~{pendingImage.approxKb} КБ)
                </span>
                <button type="button" className="icon-btn" onClick={() => setPendingImage(null)} title="Убрать изображение">✕</button>
              </div>
            )}

            <textarea aria-label="Поле ввода сообщения для ИИ-агента"
              ref={textareaRef}
              rows={2}
              value={input}
              maxLength={380000}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  submitTask();
                }
              }}
              placeholder="Введите задачу, вставьте код или скриншот (Ctrl + V)... (Ctrl + Enter — отправить)"
              className="composer-textarea-full"
            />

            <div className="composer-toolbar">
              <div className="composer-tools-left">
                <button
                  type="button"
                  className="tool-pill"
                  onClick={() => fileInputRef.current?.click()}
                  title="Прикрепить один текстовый файл или код" aria-label="Прикрепить один текстовый файл или код"
                >
                  📎 Файл
                </button>
                <button
                  type="button"
                  className="tool-pill"
                  onClick={() => folderInputRef.current?.click()}
                  title="Прикрепить целую папку проекта (автофильтр node_modules/.git)" aria-label="Прикрепить целую папку проекта (автофильтр node_modules/.git)"
                >
                  📁 Папка
                </button>
                <button
                  type="button"
                  className="tool-pill"
                  onClick={() => zipInputRef.current?.click()}
                  title="Прикрепить ZIP-архив проекта" aria-label="Прикрепить ZIP-архив проекта"
                >
                  📦 ZIP
                </button>
                <button
                  type="button"
                  className="tool-pill"
                  onClick={() => imageInputRef.current?.click()}
                  title="Прикрепить скриншот или фото (также работает Ctrl+V)" aria-label="Прикрепить скриншот или фото (также работает Ctrl+V)"
                >
                  🖼 Фото
                </button>
                <button
                  type="button"
                  className={'tool-pill' + (isListening ? ' recording' : '')}
                  onClick={handleToggleVoice}
                  title="Голосовой ввод / запись аудио в Firefox и Chrome" aria-label="Голосовой ввод / запись аудио в Firefox и Chrome"
                >
                  {isListening ? '⏹ Стоп' : '🎤 Голос'}
                </button>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".js,.jsx,.ts,.tsx,.py,.json,.md,.txt,.csv,.log,.html,.css,.sql,.ps1,.sh,.yaml,.yml,.xml"
                  style={{ display: 'none' }}
                  onChange={handleAttachFile}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  webkitdirectory=""
                  directory=""
                  multiple
                  style={{ display: 'none' }}
                  onChange={handleAttachFolder}
                />
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  style={{ display: 'none' }}
                  onChange={handleAttachZip}
                />
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) attachImageBlob(f);
                    e.target.value = '';
                  }}
                />
              </div>

              <div className="composer-tools-right">
                <select
                  className="select-ctrl"
                  value={preferredTier}
                  onChange={(e) => setPreferredTier(e.target.value)}
                  title="Модель маршрутизации"
                >
                  <option value="auto">Авто (G3 / G4)</option>
                  <option value="g3_fast">Gemini 3.8 Flash</option>
                  <option value="g3_research">Gemini 3.1 Pro</option>
                  <option value="g4_deep">Gemini 4 Argon</option>
                </select>

                <select
                  className="select-ctrl"
                  value={responseStyle}
                  onChange={(e) => setResponseStyle(e.target.value)}
                  title="Стиль ответа агента"
                >
                  {Object.entries(RESPONSE_STYLES).map(([key, item]) => (
                    <option key={key} value={key}>{item.label}</option>
                  ))}
                </select>

                <button
                  type="submit"
                  className="btn-primary"
                  disabled={!input.trim() && !pendingImage && !pendingAudio}
                >
                  Отправить ➤
                </button>
              </div>
            </div>
          </div>

          <div className="composer-meta-row">
            <div className="quick-chips">
              {allPrompts.map((qp) => (
                <span key={qp.id} className="chip-wrap">
                  <button
                    type="button"
                    className="chip-btn"
                    onClick={() => applyQuickPrompt(qp.template)}
                  >
                    + {qp.label}
                  </button>
                  {!qp.builtin && (
                    <button
                      type="button"
                      className="chip-del"
                      title="Удалить шаблон"
                      onClick={() => handleDeleteCustomPrompt(qp.id)}
                    >
                      ✕
                    </button>
                  )}
                </span>
              ))}
              <button
                type="button"
                className="btn-ghost"
                onClick={handleSaveCustomPrompt}
                title="Сохранить текущий текст как шаблон"
              >
                + Шаблон
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {bundleStatus && (
                <span style={{ fontSize: 'calc(12px * var(--font-scale))', color: 'var(--accent)', fontWeight: 600 }}>
                  {bundleStatus}
                </span>
              )}
              {input.trim().length > 0 && (
                <span
                  style={{
                    fontSize: 'calc(12px * var(--font-scale))',
                    color: preview.willExceedBudget ? '#D97706' : 'var(--text-muted)'
                  }}
                >
                  ~{preview.promptTokens} вх. | ~{preview.estimatedWeightedTokens} взвеш.
                  {preview.willExceedBudget ? ' (может не поместиться в лимит)' : ''}
                </span>
              )}
              {pinnedInChatCount > 0 && (
                <button
                  type="button"
                  className={'btn-ghost' + (onlyPinned ? ' active-filter' : '')}
                  onClick={() => setOnlyPinned((v) => !v)}
                >
                  ★ Избранные ({pinnedInChatCount})
                </button>
              )}
              <button
                type="button"
                className={'btn-ghost' + (viewMode === 'masonry' ? ' active-filter' : '')}
                onClick={toggleViewMode}
                title="Переключить вид: Доска Pinterest / Список"
              >
                {viewMode === 'masonry' ? '📌 Доска' : '☰ Список'}
              </button>
              {messages.length > 0 && (
                <input
                  type="search"
                  className="search-ctrl"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Поиск в чате..."
                  style={{ width: '165px' }}
                />
              )}
            </div>
          </div>
        </form>
      </div>
      <div className="messages-scroll-region">
        <div className="messages-inner">
          {orderedMessages.length === 0 && (
            <div style={{ textAlign: 'center', padding: '42px 16px', color: 'var(--text-muted)', fontSize: '14px' }}>
              {messages.length === 0
                ? 'В этом чате пока нет сообщений. Введите задачу выше или прикрепите исходник через 📎.'
                : 'По фильтру ничего не найдено.'}
            </div>
          )}

          {orderedMessages.map((msg) => {
            const isPinned = pinnedIds.includes(msg.tempId);
            const isCollapsed = Boolean(collapsedMap[msg.tempId]);
            const isTelemetryOpen = Boolean(telemetryOpenMap[msg.tempId]);
            const t = msg.telemetry || {};
            const usedModel = t.usedModel;
            const modelMeta = usedModel ? MODEL_META[usedModel] : null;
            const startedAtMs = msg.processingStartedAt?.toMillis?.() || msg.createdAt;

            return (
              <div key={msg.tempId} className={'msg-card' + (isPinned ? ' pinned' : '')}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px' }}>
                  <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '14px', lineHeight: 1.5 }}>
                    <strong>Вы:</strong> {msg.text}{msg.inlineImage?.data && (<div style={{ marginTop: "8px" }}><img src={"data:" + msg.inlineImage.mimeType + ";base64," + msg.inlineImage.data} alt={msg.inlineImage.name || "Скриншот"} style={{ maxWidth: "280px", maxHeight: "200px", borderRadius: "10px", border: "1px solid var(--border)" }} /></div>)}{msg.inlineAudio?.data && (<div style={{ marginTop: "8px" }}><audio controls src={"data:" + msg.inlineAudio.mimeType + ";base64," + msg.inlineAudio.data} style={{ height: "34px", maxWidth: "260px" }} /></div>)}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      {formatTime(msg.createdAt)}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => handleEditAndResend(msg.text)}
                      title="Скопировать запрос в поле ввода для правки" aria-label="Скопировать запрос в поле ввода для правки"
                    >
                      ✎
                    </button>
                    {onTogglePin && (
                      <button
                        type="button"
                        className={'star-btn' + (isPinned ? ' active' : '')}
                        onClick={() => onTogglePin(msg.tempId)}
                        title={isPinned ? 'Убрать из избранного' : 'Закрепить в избранное'} aria-label={isPinned ? 'Убрать из избранного' : 'Закрепить в избранное'}
                      >
                        {isPinned ? '★' : '☆'}
                      </button>
                    )}
                    {msg.agentStatus !== 'processing' && deleteTask && (
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => deleteTask(msg.tempId)}
                        title="Удалить задачу" aria-label="Удалить задачу"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>

                {msg.agentStatus === 'pending' && (
                  <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px' }}>
                    {msg.offlinePending
                      ? 'Сохранено локально в offline_queue (ожидает сети)...'
                      : 'В очереди на обработку...'}
                  </div>
                )}

                                {msg.agentStatus === 'processing' && (
                  <div style={{ marginTop: '10px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                      <span style={{ fontSize: '12px', color: 'var(--accent)', fontWeight: 600 }}>
                        {msg.partialResponse
                          ? '⚡ Печатает (' + (msg.streamingModel || 'Gemini') + ')...'
                          : 'Агент думает...'}
                      </span>
                      {cancelProcessingTask && (
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => cancelProcessingTask(msg.tempId)}
                          style={{ color: 'var(--danger-text)', padding: '3px 10px' }}
                        >
                          ⏹ Стоп
                        </button>
                      )}
                    </div>
                    {msg.partialResponse ? (
                      <div className="md-body" style={{ fontSize: '14px', lineHeight: 1.6, opacity: 0.92 }}>
                        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                          {msg.partialResponse}
                        </ReactMarkdown>
                      </div>
                    ) : (
                      <ProcessingSkeleton startedAt={startedAtMs} />
                    )}
                  </div>
                )}

                {msg.agentStatus === 'cancelled' && (
                  <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span>⏹ Генерация остановлена.</span>
                    {retryFailedTask && (
                      <button type="button" className="btn-ghost" onClick={() => retryFailedTask(msg.tempId)}>
                        Повторить
                      </button>
                    )}
                  </div>
                )}

                {msg.agentStatus === 'failed' && (
                  <div
                    style={{
                      fontSize: '13px',
                      color: 'var(--danger-text)',
                      background: 'var(--danger-bg)',
                      border: '1px solid var(--danger-border)',
                      borderRadius: '8px',
                      padding: '10px 12px',
                      marginTop: '10px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '10px',
                      flexWrap: 'wrap'
                    }}
                  >
                    <span>{formatFriendlyError(msg.errorReason)}</span>
                    {msg.retryable !== false && retryFailedTask && (
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => retryFailedTask(msg.tempId)}
                        style={{ borderColor: 'var(--danger-border)', color: 'var(--danger-text)' }}
                      >
                        Повторить
                      </button>
                    )}
                  </div>
                )}

                {msg.agentResponse && (
                  <div style={{ marginTop: '12px', borderTop: '1px solid var(--border)', paddingTop: '10px' }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        marginBottom: isCollapsed ? 0 : '8px',
                        flexWrap: 'wrap'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          onClick={() => setTelemetryOpenMap((p) => ({ ...p, [msg.tempId]: !p[msg.tempId] }))}
                          title="Показать подробную телеметрию роутера"
                          style={{
                            padding: '3px 10px',
                            borderRadius: '999px',
                            border: 'none',
                            color: '#FFFFFF',
                            background: modelMeta?.color || '#4B5563',
                            fontWeight: 600,
                            fontSize: '12px',
                            cursor: 'pointer'
                          }}
                        >
                          {modelMeta?.label || usedModel || 'Агент'} {isTelemetryOpen ? '▲' : '▼'}
                        </button>
                        <span style={{ color: 'var(--text-muted)' }}>
                          взвешено: <strong>{t.weightedTokens || 0}</strong> ток.
                          {t.isFallback ? ' (fallback)' : ''}
                        </span>
                      </div>

                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {onSaveAnswerToNotes && (
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={() => handleSaveToNotes(msg)}
                            title="Сохранить ответ в Заметки-источники этого блокнота"
                          >
                            {savedNoteId === msg.tempId ? 'В заметках ✓' : '+ В заметки'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => handleCopy(msg.tempId, msg.agentResponse)}
                        >
                          {copiedId === msg.tempId ? 'Скопировано ✓' : 'Копировать'}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => setCollapsedMap((p) => ({ ...p, [msg.tempId]: !p[msg.tempId] }))}
                        >
                          {isCollapsed ? 'Развернуть' : 'Свернуть'}
                        </button>
                      </div>
                    </div>

                    {isTelemetryOpen && (
                      <div className="telemetry-panel">
                        <div><strong>Модель:</strong> {usedModel || '-'}</div>
                        <div><strong>Уровень:</strong> {t.tier || '-'} (score: {t.score ?? 0}/100)</div>
                        <div><strong>Вес стоимости:</strong> {t.costWeight ?? 1}x</div>
                        <div><strong>Сырые токены:</strong> {t.tokens?.promptTokens || 0} вх. + {t.tokens?.outputTokens || 0} вых.</div>
                        <div><strong>Факторы:</strong> {(t.factors || []).length > 0 ? t.factors.join(', ') : 'базовый'}</div>
                        <div><strong>Цепочка:</strong> {(t.attemptedModels || []).join(' → ') || '-'}</div>
                      </div>
                    )}

                    {!isCollapsed && (
                      <div className="md-body" style={{ fontSize: '14px', lineHeight: 1.6, marginTop: '8px' }}>
                        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                          {msg.agentResponse}
                        </ReactMarkdown>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {hasOlder && onLoadOlder && (
            <button type="button" className="btn-ghost" onClick={onLoadOlder}>
              Загрузить более ранние сообщения
            </button>
          )}
        </div>
      </div>
    </div>
  );
}