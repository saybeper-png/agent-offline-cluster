import { useState, useEffect, useCallback, useRef } from 'react';
import {
  collection,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp
} from 'firebase/firestore';
import { onIdTokenChanged } from 'firebase/auth';
import { auth, db, ensureAuthenticatedUser } from '../firebaseClient.js';
import {
  saveToOfflineQueue,
  removeFromOfflineQueue,
  removeFromChatCache,
  getAllOfflineQueuedTasks,
  upsertChatCacheItems,
  getCachedChatHistory,
  clearChatCache
} from '../utils/db.js';
import {
  DEFAULT_DAILY_TOKEN_LIMIT,
  sanitizeDailyLimit,
  mergeServerAndOfflineMessages,
  getLocalDateString,
  readTeamConfig,
  sanitizeTeamLimit,
  sanitizeDomainList,
  resolveEffectivePythonNetConfig,
  PYTHON_FULL_NET_TTL_MS,
  sanitizeSharedFileList
} from '../../functions/modelRouterV2.js';

const HISTORY_PAGE_SIZE = 50;
const OWNER_KEY = 'aoc_cache_owner';
const ANONYMOUS_OFFLINE = 'anonymous_offline';

const belongsTo = (item, uid) => !item.userId || item.userId === ANONYMOUS_OFFLINE || item.userId === uid;

function readOwner() {
  try { return localStorage.getItem(OWNER_KEY); } catch (_e) { return null; }
}

function toUserState(u) {
  if (!u) return null;
  return { uid: u.uid, isAnonymous: u.isAnonymous, displayName: u.displayName, email: u.email, photoURL: u.photoURL };
}

export function useOfflineCluster() {
  const [user, setUser] = useState(null);
  const [messages, setMessages] = useState([]);
  const [personalLimit, setPersonalLimit] = useState(null);
  const [usage, setUsage] = useState({ date: '', used: 0 });
  const [team, setTeam] = useState(() => readTeamConfig());
  const [teamUsage, setTeamUsage] = useState({ date: '', used: 0 });
  const [role, setRole] = useState('member');
  const [authReady, setAuthReady] = useState(false);
  // null — еще неизвестно, true/false — есть ли UID в allowed_users
  const [accessGranted, setAccessGranted] = useState(null);
  const [pageLimit, setPageLimit] = useState(HISTORY_PAGE_SIZE);
  const [hasOlder, setHasOlder] = useState(false);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [pendingQueueCount, setPendingQueueCount] = useState(0);
  const [workerLastSeenMs, setWorkerLastSeenMs] = useState(0);
  const [workerOnlineFlag, setWorkerOnlineFlag] = useState(false);
  const [clockTick, setClockTick] = useState(Date.now());
  const latestServerDocsRef = useRef([]);

  const syncMergedState = useCallback(async (serverDocs) => {
    const owner = readOwner();
    const offlineQueued = (await getAllOfflineQueuedTasks().catch(() => []))
      .filter((item) => belongsTo(item, owner));
    setPendingQueueCount(offlineQueued.length);
    const merged = mergeServerAndOfflineMessages(serverDocs, offlineQueued);
    setMessages(merged);
    await upsertChatCacheItems(merged).catch(() => {});
  }, []);

  const flushingRef = useRef(false);

  const flushOfflineQueue = useCallback(
    async (uid) => {
      if (!uid || flushingRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
      flushingRef.current = true;
      try {
        // Повторяем, пока в очереди появляются новые задачи
        const attempted = new Set();
        for (;;) {
          const queued = (await getAllOfflineQueuedTasks())
            .filter((item) => belongsTo(item, uid) && !item.syncError && !attempted.has(item.tempId));
          if (queued.length === 0) break;
          for (const item of queued) {
            attempted.add(item.tempId);
            try {
              await setDoc(doc(db, 'agent_history', item.tempId), {
                userId: uid,
                text: item.text,
                preferredTier: item.preferredTier || 'auto',
                notebookId: item.notebookId || 'nb_default',
                chatId: item.chatId || 'chat_default',
                ...(item.systemInstruction ? { systemInstruction: item.systemInstruction } : {}),
                ...(item.inlineImage ? { inlineImage: item.inlineImage } : {}),
                ...(item.inlineAudio ? { inlineAudio: item.inlineAudio } : {}),
                agentStatus: 'pending',
                createdAt: item.createdAt || Date.now()
              });
              await removeFromOfflineQueue(item.tempId);
            } catch (err) {
              if (err?.code === 'permission-denied' || err?.code === 'invalid-argument') {
                if (latestServerDocsRef.current.some((d) => d.tempId === item.tempId)) {
                  // Задача уже на сервере, локальная копия не нужна
                  await removeFromOfflineQueue(item.tempId);
                } else {
                  await saveToOfflineQueue({
                    ...item,
                    agentStatus: 'failed',
                    syncError: true,
                    retryable: true,
                    errorReason: 'Сервер отклонил запрос: проверьте доступ и размер вложений.'
                  });
                }
              }
              // Сетевые ошибки: задача остается в очереди
            }
          }
        }
      } finally {
        flushingRef.current = false;
        await syncMergedState(latestServerDocsRef.current);
      }
    },
    [syncMergedState]
  );

  // Постоянная подписка на авторизацию: вход, выход, смена и привязка аккаунта
  useEffect(() => {
    ensureAuthenticatedUser().catch(() => {});
    return onIdTokenChanged(auth, async (authedUser) => {
      const owner = readOwner();
      if (authedUser && owner !== authedUser.uid) {
        if (owner) {
          latestServerDocsRef.current = [];
          setMessages([]);
          await clearChatCache().catch(() => {});
        }
        try { localStorage.setItem(OWNER_KEY, authedUser.uid); } catch (_e) {}
      }
      if (!authedUser) {
        latestServerDocsRef.current = [];
        setMessages([]);
      }
      setUser(toUserState(authedUser));
      setAuthReady(true);
    });
  }, []);

  useEffect(() => {
    Promise.all([getCachedChatHistory(), getAllOfflineQueuedTasks()])
      .then(([cached, queued]) => {
        const owner = readOwner();
        const mine = queued.filter((item) => belongsTo(item, owner));
        setPendingQueueCount(mine.length);
        const initial = mergeServerAndOfflineMessages(cached.filter((item) => belongsTo(item, owner)), mine);
        if (initial.length > 0) setMessages(initial);
      })
      .catch(() => {});
    const tickId = setInterval(() => setClockTick(Date.now()), 15000);
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      clearInterval(tickId);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  useEffect(() => {
    setAccessGranted(null);
    setPageLimit(HISTORY_PAGE_SIZE);
    setHasOlder(false);
    setRole('member');
    setPersonalLimit(null);
    setUsage({ date: '', used: 0 });
    if (!user?.uid) return undefined;
    return onSnapshot(
      doc(db, 'allowed_users', user.uid),
      (snap) => {
        // Пустой ответ из кэша без сети не означает отказ
        if (!snap.exists() && snap.metadata.fromCache) return;
        setAccessGranted(snap.exists());
        setRole(snap.data()?.role === 'admin' ? 'admin' : 'member');
      },
      () => setAccessGranted(false)
    );
  }, [user?.uid]);

  useEffect(() => {
    if (!user?.uid || !accessGranted) return undefined;
    const unsubConv = onSnapshot(doc(db, 'agent_conversations', user.uid), (snap) => {
      const data = snap.data() || {};
      setPersonalLimit(Number.isFinite(data.dailyTokenLimit) ? sanitizeDailyLimit(data.dailyTokenLimit) : null);
      setUsage({
        date: data.dailyTokenDate || '',
        used: Number.isFinite(data.dailyTokensUsed) ? data.dailyTokensUsed : 0
      });
    }, () => {});
    const unsubTeam = onSnapshot(doc(db, 'team_config', 'main'), (snap) => setTeam(readTeamConfig(snap.data())), () => {});
    const unsubTeamUsage = onSnapshot(doc(db, 'team_usage', 'main'), (snap) => {
      const data = snap.data() || {};
      setTeamUsage({ date: data.date || '', used: Number.isFinite(data.used) ? data.used : 0 });
    }, () => {});
    const unsubWorker = onSnapshot(doc(db, 'system_status', 'worker'), (snap) => {
      const d = snap.data();
      if (!d) return;
      setWorkerOnlineFlag(Boolean(d.online));
      setWorkerLastSeenMs(Number(d.lastSeenMs) || 0);
    }, () => {});
    return () => {
      unsubConv();
      unsubTeam();
      unsubTeamUsage();
      unsubWorker();
    };
  }, [user?.uid, accessGranted]);

  useEffect(() => {
    if (!user?.uid || !accessGranted) return undefined;
    const q = query(
      collection(db, 'agent_history'),
      where('userId', '==', user.uid),
      orderBy('createdAt', 'desc'),
      limit(pageLimit)
    );
    return onSnapshot(q, async (snap) => {
      const serverDocs = snap.docs.map((d) => ({ tempId: d.id, ...d.data() }));
      latestServerDocsRef.current = serverDocs;
      setHasOlder(snap.docs.length >= pageLimit);
      await syncMergedState(serverDocs);
    }, () => {});
  }, [user?.uid, accessGranted, pageLimit, syncMergedState]);

  useEffect(() => {
    if (user?.uid && accessGranted && isOnline) flushOfflineQueue(user.uid).catch(() => {});
  }, [user?.uid, accessGranted, isOnline, flushOfflineQueue]);

  const loadOlder = useCallback(() => setPageLimit((n) => n + HISTORY_PAGE_SIZE), []);

  const today = getLocalDateString(team.timeZone);
  const todayUsedTokens = usage.date === today ? usage.used : 0;
  const teamUsedTokens = teamUsage.date === today ? teamUsage.used : 0;
  const dailyLimit = personalLimit ?? team.memberDefaultLimit;
  const isAdmin = role === 'admin';

  const enqueueMultimodal = useCallback(
    async (task) => {
      const enriched = {
        ...task,
        userId: user?.uid || 'anonymous_offline',
        notebookId: task.notebookId || 'nb_default',
        chatId: task.chatId || 'chat_default',
        ...(task.systemInstruction ? { systemInstruction: task.systemInstruction } : {}),
        ...(task.inlineImage ? { inlineImage: task.inlineImage } : {}),
        ...(task.inlineAudio ? { inlineAudio: task.inlineAudio } : {}),
        agentStatus: 'pending',
        offlinePending: true,
        createdAt: task.createdAt || Date.now()
      };

      await saveToOfflineQueue(enriched);
      await syncMergedState(latestServerDocsRef.current);

      if (user?.uid && accessGranted && isOnline) {
        await flushOfflineQueue(user.uid);
      }
    },
    [accessGranted, flushOfflineQueue, isOnline, syncMergedState, user?.uid]
  );

  const retryFailedTask = useCallback(
    async (tempId) => {
      if (!user?.uid) return;
      const local = (await getAllOfflineQueuedTasks()).find((item) => item.tempId === tempId);
      if (local) {
        const { syncError: _s, errorReason: _r, ...rest } = local;
        await saveToOfflineQueue({ ...rest, agentStatus: 'pending' });
        await flushOfflineQueue(user.uid);
        return;
      }
      const docRef = doc(db, 'agent_history', tempId);
      await updateDoc(docRef, {
        agentStatus: 'pending'
      });
    },
    [flushOfflineQueue, user?.uid]
  );

  const cancelProcessingTask = useCallback(
    async (tempId) => {
      if (!user?.uid) return;
      try {
        await updateDoc(doc(db, 'agent_history', tempId), {
          agentStatus: 'cancelled'
        });
      } catch (_err) {}
    },
    [user?.uid]
  );

  const workerOnline = workerOnlineFlag && clockTick - workerLastSeenMs < 65000;

  const deleteTask = useCallback(
    async (tempId) => {
      await removeFromOfflineQueue(tempId).catch(() => {});
      await removeFromChatCache(tempId).catch(() => {});
      latestServerDocsRef.current = latestServerDocsRef.current.filter((d) => d.tempId !== tempId);
      setMessages((prev) => prev.filter((m) => m.tempId !== tempId));

      if (user?.uid) {
        try {
          await deleteDoc(doc(db, 'agent_history', tempId));
        } catch (_err) {
          // Document might have existed only locally
        }
      }
    },
    [user?.uid]
  );

  // Менять лимиты может только администратор (это же проверяют правила Firestore)
  const updateDailyLimit = useCallback(
    async (newLimit) => {
      if (!user?.uid || !isAdmin) return;
      const cleanLimit = sanitizeDailyLimit(newLimit);
      const convRef = doc(db, 'agent_conversations', user.uid);
      try {
        await updateDoc(convRef, { dailyTokenLimit: cleanLimit });
      } catch (_e) {
        await setDoc(convRef, { dailyTokenLimit: cleanLimit, createdAt: serverTimestamp() }).catch(() => {});
      }
    },
    [isAdmin, user?.uid]
  );

  const updateTeamLimit = useCallback(
    async (newLimit) => {
      if (!isAdmin) return;
      await setDoc(doc(db, 'team_config', 'main'), { dailyTokenLimit: sanitizeTeamLimit(newLimit) }, { merge: true })
        .catch(() => {});
    },
    [isAdmin]
  );

  const effectivePythonNet = resolveEffectivePythonNetConfig(team, clockTick);

  const updatePythonNetConfig = useCallback(
    async ({ mode, allowedDomains }) => {
      if (!isAdmin) return;
      const patch = {};
      if (mode && ['none', 'allowlist', 'full'].includes(mode)) {
        patch.pythonNetMode = mode;
        patch.pythonNetFullUntil = mode === 'full' ? Date.now() + PYTHON_FULL_NET_TTL_MS : 0;
      }
      if (allowedDomains !== undefined) {
        patch.pythonAllowedDomains = sanitizeDomainList(allowedDomains);
      }
      if (Object.keys(patch).length === 0) return;
      await setDoc(doc(db, 'team_config', 'main'), patch, { merge: true }).catch(() => {});
    },
    [isAdmin]
  );

  // Шаг B: список "горячих" файлов (team_config/main.pythonSharedFiles) — не связан с
  // pythonNetMode, см. SECURITY.md.
  const updateSharedFiles = useCallback(
    async (sharedFiles) => {
      if (!isAdmin) return;
      await setDoc(
        doc(db, 'team_config', 'main'),
        { pythonSharedFiles: sanitizeSharedFileList(sharedFiles) },
        { merge: true }
      ).catch(() => {});
    },
    [isAdmin]
  );

  return {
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
    teamLimit: team.teamLimit,
    teamUsedTokens,
    updateTeamLimit,
    pythonNetMode: effectivePythonNet.mode,
    pythonAllowedDomains: effectivePythonNet.allowedDomains,
    pythonNetFullUntil: effectivePythonNet.fullUntil,
    updatePythonNetConfig,
    pythonSharedFiles: effectivePythonNet.sharedFiles,
    updateSharedFiles
  };
}