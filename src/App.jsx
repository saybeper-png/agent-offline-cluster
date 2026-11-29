import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { signInWithGoogleAccount, signOutToAnonymous } from './firebaseClient.js';
import './styles.css';
import { SidebarNotebooks } from './SidebarNotebooks.jsx';
import { ModelTelemetryDashboard } from './ModelTelemetryDashboard.jsx';
import { AgentChatCluster } from './AgentChatCluster.jsx';
import { NotebookSettingsModal } from './NotebookSettingsModal.jsx';
import { GlobalSearchModal } from './GlobalSearchModal.jsx';
import { RightCalendarPanel } from './RightCalendarPanel.jsx';
import { useOfflineCluster } from './hooks/useOfflineCluster.js';
import { useWorkspaceSync } from './hooks/useWorkspaceSync.js';
import { hashValue } from './utils/workspaceModel.js';

const STORAGE_KEY_NOTEBOOKS = 'aoc_notebooks_v1';
const STORAGE_KEY_PINS = 'aoc_pinned_ids_v1';
const STORAGE_KEY_TASKS = 'aoc_notebook_tasks_v1';

const DEFAULT_NOTEBOOKS = [
  {
    id: 'nb_default',
    title: 'Общий блокнот',
    systemPrompt: '',
    contextNotes: [],
    chats: [{ id: 'chat_default', title: 'Основной чат', createdAt: 0 }]
  }
];

const isPristineWorkspace = (state) =>
  hashValue(state.notebooks) === hashValue(DEFAULT_NOTEBOOKS) &&
  state.pinnedIds.length === 0 &&
  state.notebookTasks.length === 0;

function loadNotebooks() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_NOTEBOOKS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (_e) {}
  return DEFAULT_NOTEBOOKS;
}

const localDateKey = () => new Intl.DateTimeFormat('en-CA').format(new Date());

function loadPinnedIds() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PINS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (_e) {}
  return [];
}

function getInitialTheme() {
  try {
    const saved = localStorage.getItem('aoc_theme');
    if (['light', 'light-gray', 'dark-gray', 'dark', 'sepia', 'nord'].includes(saved)) return saved;
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
  } catch (_e) {}
  return 'light';
}

function buildSmartTitle(text) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return 'Чат';
  const short = words.slice(0, 5).join(' ');
  return short.length > 42 ? short.slice(0, 42) + '...' : short;
}

function buildNotebookSystemInstruction(notebook) {
  if (!notebook) return '';
  const parts = [];
  if (notebook.systemPrompt && notebook.systemPrompt.trim()) {
    parts.push(notebook.systemPrompt.trim());
  }
  const activeNotes = (notebook.contextNotes || []).filter((n) => n.enabled && n.content);
  if (activeNotes.length > 0) {
    parts.push('=== КОНТЕКСТНЫЕ ЗАМЕТКИ БЛОКНОТА ===');
    for (const note of activeNotes) {
      parts.push('[' + note.title + ']\n' + note.content.trim());
    }
  }
  return parts.join('\n\n');
}

function downloadMarkdown(filename, content) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function formatChatMessagesMd(chatTitle, chatMsgs) {
  const lines = ['## Чат: ' + chatTitle + '\n'];
  if (chatMsgs.length === 0) {
    lines.push('_Нет сообщений_\n');
    return lines.join('\n');
  }
  for (const msg of chatMsgs) {
    const ts = msg.createdAt ? new Date(msg.createdAt).toLocaleString('ru-RU') : '';
    lines.push('### Вы (' + ts + ')\n\n' + (msg.text || '') + '\n');
    if (msg.agentResponse) {
      const model = msg.telemetry?.usedModel || 'agent';
      lines.push('#### Агент (' + model + ')\n\n' + msg.agentResponse + '\n');
    } else if (msg.agentStatus === 'failed') {
      lines.push('> Ошибка: ' + (msg.errorReason || 'failed') + '\n');
    }
    lines.push('\n---\n');
  }
  return lines.join('\n');
}

export function App() {
  const [theme, setTheme] = useState(getInitialTheme);
  const [fontScale, setFontScale] = useState(() => { try { const v = localStorage.getItem('aoc_font_scale'); const map = { sm: '90', md: '100', lg: '110', xl: '130' }; const norm = map[v] || v; return ['90', '100', '110', '120', '130'].includes(norm) ? norm : '100'; } catch (_e) { return '100'; } });
  const [accent, setAccent] = useState(() => { try { return localStorage.getItem('aoc_accent') || 'pinterest'; } catch (_e) { return 'pinterest'; } });
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth > 768 : true
  );
  const [notebooks, setNotebooks] = useState(loadNotebooks);
  const [activeNotebookId, setActiveNotebookId] = useState(() => loadNotebooks()[0].id);
  const [activeChatId, setActiveChatId] = useState(() => loadNotebooks()[0].chats[0].id);
  const [pinnedIds, setPinnedIds] = useState(loadPinnedIds);
  const [settingsNotebookId, setSettingsNotebookId] = useState(null);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [rightPanelOpen, setRightPanelOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth > 1120 : true));
  const [notebookTasks, setNotebookTasks] = useState(() => { try { const r = localStorage.getItem(STORAGE_KEY_TASKS); return r ? JSON.parse(r) : []; } catch (_e) { return []; } });

  const {
    user,
    authReady,
    accessGranted,
    hasOlder,
    loadOlder,
    messages,
    dailyLimit,
    todayUsedTokens,
    isOnline,
    pendingQueueCount,
    enqueueMultimodal,
    retryFailedTask,
    cancelProcessingTask,
    workerOnline,
    deleteTask,
    updateDailyLimit,
    isAdmin,
    teamLimit,
    teamUsedTokens,
    updateTeamLimit,
    pythonNetMode,
    pythonAllowedDomains,
    pythonNetFullUntil,
    updatePythonNetConfig,
    pythonSharedFiles,
    updateSharedFiles
  } = useOfflineCluster();

  const restoreInputRef = useRef(null);

  // Cloud sync: каждый блокнот и каждая заметка в своем документе
  const workspaceState = useMemo(
    () => ({ notebooks, pinnedIds, notebookTasks }),
    [notebooks, pinnedIds, notebookTasks]
  );
  const applyWorkspace = useCallback((next) => {
    // Без этой проверки слияние создавало бы бесконечный цикл обновлений
    const keep = (value) => (prev) => (hashValue(prev) === hashValue(value) ? prev : value);
    setNotebooks(keep(next.notebooks));
    setPinnedIds(keep(next.pinnedIds));
    setNotebookTasks(keep(next.notebookTasks));
  }, []);
  const resetWorkspace = useCallback(() => {
    setNotebooks(DEFAULT_NOTEBOOKS);
    setPinnedIds([]);
    setNotebookTasks([]);
  }, []);
  const { syncError } = useWorkspaceSync({
    uid: user?.uid,
    enabled: Boolean(accessGranted),
    state: workspaceState,
    applyState: applyWorkspace,
    resetState: resetWorkspace,
    isPristine: isPristineWorkspace
  });

  // В продакшене старый анонимный сеанс не должен получить доступ: предлагаем войти через Google
  const isStaleAnonymous = Boolean(user?.isAnonymous) && accessGranted === false && !import.meta.env?.DEV;

  const handleGoogleSignIn = useCallback(async () => {
    try {
      await signInWithGoogleAccount();
    } catch (err) {
      if (err?.code !== 'auth/popup-closed-by-user') {
        window.alert('Не удалось войти через Google: ' + (err?.message || err) + '\nУбедитесь, что провайдер Google включён в Firebase Console -> Authentication.');
      }
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    if (!window.confirm('Выйти из Google-аккаунта?')) return;
    try {
      await signOutToAnonymous();
    } catch (_e) {}
  }, []);

  const handleBackupJson = useCallback(() => {
    const payload = {
      version: '3.5.0',
      exportedAt: new Date().toISOString(),
      theme,
      accent,
      fontScale,
      notebooks,
      pinnedIds,
      notebookTasks,
      customPrompts: (() => {
        try { return JSON.parse(localStorage.getItem('aoc_custom_prompts_v1') || '[]'); } catch (_e) { return []; }
      })()
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'agent-cluster-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    URL.revokeObjectURL(url);
  }, [accent, fontScale, notebookTasks, notebooks, pinnedIds, theme]);

  const handleRestoreJsonFile = useCallback((e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        if (Array.isArray(parsed.notebooks) && parsed.notebooks.length > 0) {
          setNotebooks(parsed.notebooks);
          setActiveNotebookId(parsed.notebooks[0].id);
          setActiveChatId(parsed.notebooks[0].chats[0].id);
        }
        if (Array.isArray(parsed.pinnedIds)) setPinnedIds(parsed.pinnedIds);
        if (Array.isArray(parsed.notebookTasks)) setNotebookTasks(parsed.notebookTasks);
        if (Array.isArray(parsed.customPrompts)) {
          localStorage.setItem('aoc_custom_prompts_v1', JSON.stringify(parsed.customPrompts));
        }
        if (parsed.theme) setTheme(parsed.theme);
        if (parsed.accent) setAccent(parsed.accent);
        if (parsed.fontScale) setFontScale(parsed.fontScale);
        window.alert('Бэкап успешно восстановлен и синхронизирован!');
      } catch (err) {
        window.alert('Ошибка чтения JSON-бэкапа: ' + err.message);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-font-scale', fontScale);
    try { localStorage.setItem('aoc_font_scale', fontScale); } catch (_e) {}
    document.documentElement.setAttribute('data-accent', accent);
    try { localStorage.setItem('aoc_accent', accent); } catch (_e) {}
    try { localStorage.setItem('aoc_theme', theme); } catch (_e) {}
  }, [theme, accent, fontScale]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_NOTEBOOKS, JSON.stringify(notebooks)); } catch (_e) {}
  }, [notebooks]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_PINS, JSON.stringify(pinnedIds)); } catch (_e) {}
    try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(notebookTasks)); } catch (_e) {}
  }, [pinnedIds, notebookTasks]);

  const activeNotebook = notebooks.find((n) => n.id === activeNotebookId) || notebooks[0];
  const activeChat = activeNotebook.chats.find((c) => c.id === activeChatId) || activeNotebook.chats[0];

  const handleCreateChat = useCallback((nbId) => {
    const chatId = 'chat_' + crypto.randomUUID().slice(0, 8);
    setNotebooks((prev) =>
      prev.map((n) =>
        n.id === nbId
          ? { ...n, chats: [{ id: chatId, title: 'Новый чат', createdAt: Date.now() }, ...n.chats] }
          : n
      )
    );
    setActiveNotebookId(nbId);
    setActiveChatId(chatId);
  }, []);

  // Global hotkeys: Ctrl+K (global search), Alt+N / Ctrl+Shift+N (new chat)
  useEffect(() => {
    const onGlobalKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setGlobalSearchOpen((v) => !v);
      } else if ((e.altKey && e.key.toLowerCase() === 'n') || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'n')) {
        e.preventDefault();
        handleCreateChat(activeNotebook.id);
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [activeNotebook.id, handleCreateChat]);

  const activeSystemInstruction = useMemo(
    () => buildNotebookSystemInstruction(activeNotebook),
    [activeNotebook]
  );

  const activeRoleAndNotesCount =
    (activeNotebook.systemPrompt?.trim() ? 1 : 0) +
    (activeNotebook.contextNotes || []).filter((n) => n.enabled).length;

  const activeChatMessages = messages.filter((m) => (m.chatId || 'chat_default') === activeChat.id);
  const failedInActiveChat = activeChatMessages.filter((m) => m.agentStatus === 'failed');

  const handleSelectChat = useCallback((nbId, chatId) => {
    setActiveNotebookId(nbId);
    setActiveChatId(chatId);
    if (window.innerWidth <= 768) setSidebarOpen(false);
  }, []);

  const handleCreateNotebook = useCallback(() => {
    const title = window.prompt('Название нового блокнота:', 'Новый блокнот');
    if (!title || !title.trim()) return;
    const nbId = 'nb_' + crypto.randomUUID().slice(0, 8);
    const chatId = 'chat_' + crypto.randomUUID().slice(0, 8);
    const newNb = {
      id: nbId,
      title: title.trim(),
      systemPrompt: '',
      contextNotes: [],
      chats: [{ id: chatId, title: 'Новый чат', createdAt: Date.now() }]
    };
    setNotebooks((prev) => [newNb, ...prev]);
    setActiveNotebookId(nbId);
    setActiveChatId(chatId);
  }, []);

  const handleSaveAnswerToNotes = useCallback((title, content) => {
    setNotebooks((prev) => prev.map((n) => n.id === activeNotebook.id ? { ...n, contextNotes: [{ id: 'note_' + crypto.randomUUID().slice(0, 8), title, content, enabled: true }, ...(n.contextNotes || [])] } : n));
  }, [activeNotebook.id]);

  const handleSaveNotebookSettings = useCallback((nbId, patch) => {
    setNotebooks((prev) => prev.map((n) => (n.id === nbId ? { ...n, ...patch } : n)));
  }, []);

  const handleRenameNotebook = useCallback(
    (nbId) => {
      const target = notebooks.find((n) => n.id === nbId);
      if (!target) return;
      const next = window.prompt('Новое название блокнота:', target.title);
      if (!next || !next.trim()) return;
      setNotebooks((prev) => prev.map((n) => (n.id === nbId ? { ...n, title: next.trim() } : n)));
    },
    [notebooks]
  );

  const handleDeleteNotebook = useCallback(
    (nbId) => {
      if (notebooks.length <= 1) return;
      if (!window.confirm('Удалить блокнот и скрыть его чаты из панели?')) return;
      const remaining = notebooks.filter((n) => n.id !== nbId);
      setNotebooks(remaining);
      if (activeNotebookId === nbId) {
        setActiveNotebookId(remaining[0].id);
        setActiveChatId(remaining[0].chats[0].id);
      }
    },
    [activeNotebookId, notebooks]
  );

  const handleRenameChat = useCallback(
    (nbId, chatId) => {
      const nb = notebooks.find((n) => n.id === nbId);
      const chat = nb?.chats.find((c) => c.id === chatId);
      if (!chat) return;
      const next = window.prompt('Новое название чата:', chat.title);
      if (!next || !next.trim()) return;
      setNotebooks((prev) =>
        prev.map((n) =>
          n.id === nbId
            ? { ...n, chats: n.chats.map((c) => (c.id === chatId ? { ...c, title: next.trim() } : c)) }
            : n
        )
      );
    },
    [notebooks]
  );

  const handleDeleteChat = useCallback(
    (nbId, chatId) => {
      const nb = notebooks.find((n) => n.id === nbId);
      if (!nb || nb.chats.length <= 1) return;
      if (!window.confirm('Удалить этот чат из блокнота?')) return;
      const nextChats = nb.chats.filter((c) => c.id !== chatId);
      setNotebooks((prev) => prev.map((n) => (n.id === nbId ? { ...n, chats: nextChats } : n)));
      if (activeChatId === chatId) setActiveChatId(nextChats[0].id);
    },
    [activeChatId, notebooks]
  );

  const handleTogglePin = useCallback((tempId) => {
    setPinnedIds((prev) =>
      prev.includes(tempId) ? prev.filter((id) => id !== tempId) : [...prev, tempId]
    );
  }, []);

  const handleEnqueue = useCallback(
    async (task) => {
      if (activeChat.title === 'Новый чат' && task.text) {
        const autoTitle = buildSmartTitle(task.text);
        setNotebooks((prev) =>
          prev.map((n) =>
            n.id === activeNotebook.id
              ? { ...n, chats: n.chats.map((c) => (c.id === activeChat.id ? { ...c, title: autoTitle } : c)) }
              : n
          )
        );
      }
      await enqueueMultimodal(task);
    },
    [activeChat.id, activeChat.title, activeNotebook.id, enqueueMultimodal]
  );

  const handleAddNotebookTask = useCallback(({ notebookId, title, date, time }) => {
    setNotebookTasks((prev) => [
      {
        id: 'nt_' + crypto.randomUUID().slice(0, 8),
        notebookId: notebookId || 'nb_default',
        title,
        date: date || localDateKey(),
        time: time || '',
        done: false,
        createdAt: Date.now()
      },
      ...prev
    ]);
  }, []);

  const handleQuickAddNotebookTask = useCallback((nbId) => {
    const title = window.prompt('Текст новой задачи для блокнота:', '');
    if (!title || !title.trim()) return;
    const today = localDateKey();
    const date = window.prompt('Дата задачи (ГГГГ-ММ-ДД):', today) || today;
    handleAddNotebookTask({ notebookId: nbId, title: title.trim(), date: date.trim(), time: '12:00' });
    setRightPanelOpen(true);
  }, [handleAddNotebookTask]);

  const handleToggleNotebookTask = useCallback((taskId) => {
    setNotebookTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, done: !t.done } : t)));
  }, []);

  const handleDeleteNotebookTask = useCallback((taskId) => {
    setNotebookTasks((prev) => prev.filter((t) => t.id !== taskId));
  }, []);

  const handlePlanDayWithAI = useCallback((promptText) => {
    handleEnqueue({
      tempId: crypto.randomUUID(),
      text: promptText,
      preferredTier: 'auto',
      notebookId: activeNotebook.id,
      chatId: activeChat.id,
      ...(activeSystemInstruction ? { systemInstruction: activeSystemInstruction } : {}),
      createdAt: Date.now()
    });
  }, [activeChat.id, activeNotebook.id, activeSystemInstruction, handleEnqueue]);

  const handleSendTaskToAgent = useCallback((taskTitle) => {
    handleEnqueue({
      tempId: crypto.randomUUID(),
      text: 'Помоги выполнить задачу: ' + taskTitle,
      preferredTier: 'auto',
      notebookId: activeNotebook.id,
      chatId: activeChat.id,
      ...(activeSystemInstruction ? { systemInstruction: activeSystemInstruction } : {}),
      createdAt: Date.now()
    });
  }, [activeChat.id, activeNotebook.id, activeSystemInstruction, handleEnqueue]);

  const handleClearFailed = useCallback(async () => {
    for (const item of failedInActiveChat) {
      await deleteTask(item.tempId);
    }
  }, [deleteTask, failedInActiveChat]);

  const handleExportChat = useCallback(
    (nbId = activeNotebook.id, chatId = activeChat.id) => {
      const nb = notebooks.find((n) => n.id === nbId) || activeNotebook;
      const chat = nb.chats.find((c) => c.id === chatId) || activeChat;
      const chatMsgs = messages.filter((m) => (m.chatId || 'chat_default') === chat.id);
      const md = '# Блокнот: ' + nb.title + '\n\n' + formatChatMessagesMd(chat.title, chatMsgs);
      const safeName = (chat.title || 'chat').replace(/[^\wа-яА-ЯёЁ-]+/g, '_').slice(0, 40);
      downloadMarkdown(safeName + '-' + new Date().toISOString().slice(0, 10) + '.md', md);
    },
    [activeChat, activeNotebook, messages, notebooks]
  );

  const handleExportNotebook = useCallback(
    (nbId = activeNotebook.id) => {
      const nb = notebooks.find((n) => n.id === nbId) || activeNotebook;
      const sections = ['# Блокнот: ' + nb.title + '\n'];
      if (nb.systemPrompt) sections.push('> Роль агента: ' + nb.systemPrompt + '\n');
      for (const chat of nb.chats) {
        const chatMsgs = messages.filter((m) => (m.chatId || 'chat_default') === chat.id);
        sections.push(formatChatMessagesMd(chat.title, chatMsgs));
      }
      const safeName = (nb.title || 'notebook').replace(/[^\wа-яА-ЯёЁ-]+/g, '_').slice(0, 40);
      downloadMarkdown('notebook-' + safeName + '-' + new Date().toISOString().slice(0, 10) + '.md', sections.join('\n\n'));
    },
    [activeNotebook, messages, notebooks]
  );

  const handleExportAll = useCallback(() => {
    const sections = ['# Agent Offline Cluster — Полный экспорт всех блокнотов\n'];
    for (const nb of notebooks) {
      sections.push('# 📓 Блокнот: ' + nb.title + '\n');
      if (nb.systemPrompt) sections.push('> Роль агента: ' + nb.systemPrompt + '\n');
      for (const chat of nb.chats) {
        const chatMsgs = messages.filter((m) => (m.chatId || 'chat_default') === chat.id);
        sections.push(formatChatMessagesMd(chat.title, chatMsgs));
      }
    }
    downloadMarkdown('agent-cluster-all-notebooks-' + new Date().toISOString().slice(0, 10) + '.md', sections.join('\n\n'));
  }, [messages, notebooks]);

  const settingsNotebook = settingsNotebookId
    ? notebooks.find((n) => n.id === settingsNotebookId)
    : null;

  return (
    <div className="workspace-layout"><input ref={restoreInputRef} type="file" accept=".json,application/json" style={{ display: "none" }} onChange={handleRestoreJsonFile} />
      <SidebarNotebooks
        isOpen={sidebarOpen}
        notebooks={notebooks}
        activeNotebookId={activeNotebook.id}
        activeChatId={activeChat.id}
        messages={messages}
        tasks={notebookTasks}
        onQuickAddNotebookTask={handleQuickAddNotebookTask}
        onSelectChat={handleSelectChat}
        onCreateNotebook={handleCreateNotebook}
        onOpenNotebookSettings={(id) => setSettingsNotebookId(id)}
        onRenameNotebook={handleRenameNotebook}
        onDeleteNotebook={handleDeleteNotebook}
        onCreateChat={handleCreateChat}
        onRenameChat={handleRenameChat}
        onDeleteChat={handleDeleteChat}
        onOpenGlobalSearch={() => setGlobalSearchOpen(true)}
        onExportChat={handleExportChat}
        onExportNotebook={handleExportNotebook}
        onExportAll={handleExportAll}
            onBackupJson={handleBackupJson}
            onRestoreJsonClick={() => restoreInputRef.current?.click()}
            user={user}
            onGoogleSignIn={handleGoogleSignIn}
            onSignOut={handleSignOut}
      />

      <AgentChatCluster
        headerSlot={
          <>
          {authReady && (!user || isStaleAnonymous) && (
            <div className="access-banner">
              Для синхронизации и отправки запросов войдите через Google.{' '}
              <button type="button" className="btn-primary" onClick={handleGoogleSignIn}>Войти</button>
            </div>
          )}
          {user && !isStaleAnonymous && accessGranted === false && (
            <div className="access-banner">
              Доступ не выдан. Владелец проекта должен выполнить: <code>npm run allow-user -- {user.email || user.uid}</code>
            </div>
          )}
          {syncError && <div className="access-banner">{syncError}</div>}
          <ModelTelemetryDashboard
            dailyLimit={dailyLimit}
            todayUsedTokens={todayUsedTokens}
            isOnline={isOnline}
            workerOnline={workerOnline}
            pendingQueueCount={pendingQueueCount}
            theme={theme}
            accent={accent}
            onChangeTheme={setTheme}
            onChangeAccent={setAccent}
            fontScale={fontScale}
            onChangeFontScale={setFontScale}
            failedCount={failedInActiveChat.length}
            activeNotebookTitle={activeNotebook.title}
            activeChatTitle={activeChat.title}
            activeRoleAndNotesCount={activeRoleAndNotesCount}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((v) => !v)}
            rightPanelOpen={rightPanelOpen}
            onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
            onOpenNotebookSettings={() => setSettingsNotebookId(activeNotebook.id)}
            onOpenGlobalSearch={() => setGlobalSearchOpen(true)}
            onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            onExportChat={() => handleExportChat(activeNotebook.id, activeChat.id)}
            onExportNotebook={() => handleExportNotebook(activeNotebook.id)}
            onExportAll={handleExportAll}
            onBackupJson={handleBackupJson}
            onRestoreJsonClick={() => restoreInputRef.current?.click()}
            user={user}
            onGoogleSignIn={handleGoogleSignIn}
            onSignOut={handleSignOut}
            onClearFailed={handleClearFailed}
            onChangeDailyLimit={updateDailyLimit}
            isAdmin={isAdmin}
            teamLimit={teamLimit}
            teamUsedTokens={teamUsedTokens}
            onChangeTeamLimit={updateTeamLimit}
            pythonNetMode={pythonNetMode}
            pythonAllowedDomains={pythonAllowedDomains}
            pythonNetFullUntil={pythonNetFullUntil}
            onChangePythonNetConfig={updatePythonNetConfig}
            pythonSharedFiles={pythonSharedFiles}
            onChangeSharedFiles={updateSharedFiles}
          />
          </>
        }
        messages={activeChatMessages}
        activeNotebookId={activeNotebook.id}
        activeChatId={activeChat.id}
        systemInstruction={activeSystemInstruction}
        pinnedIds={pinnedIds}
        onTogglePin={handleTogglePin}
        dailyLimit={dailyLimit}
        todayUsedTokens={todayUsedTokens}
        hasOlder={hasOlder}
        onLoadOlder={loadOlder}
        enqueueMultimodal={handleEnqueue}
        retryFailedTask={retryFailedTask}
        cancelProcessingTask={cancelProcessingTask}
        deleteTask={deleteTask}
        onSaveAnswerToNotes={handleSaveAnswerToNotes}
      />

      <RightCalendarPanel isOpen={rightPanelOpen} activeNotebook={activeNotebook} notebooks={notebooks} tasks={notebookTasks} onAddTask={handleAddNotebookTask} onToggleTask={handleToggleNotebookTask} onDeleteTask={handleDeleteNotebookTask} onSendTaskToAgent={handleSendTaskToAgent} onPlanDayWithAI={handlePlanDayWithAI} />

      {settingsNotebook && (
        <NotebookSettingsModal
          notebook={settingsNotebook}
          onClose={() => setSettingsNotebookId(null)}
          onSave={(patch) => handleSaveNotebookSettings(settingsNotebook.id, patch)}
        />
      )}

      {globalSearchOpen && (
        <GlobalSearchModal
          notebooks={notebooks}
          messages={messages}
        tasks={notebookTasks}
        onQuickAddNotebookTask={handleQuickAddNotebookTask}
          pinnedIds={pinnedIds}
          onSelectResult={handleSelectChat}
          onClose={() => setGlobalSearchOpen(false)}
        />
      )}
    </div>
  );
}

export default App;