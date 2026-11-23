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
  onSnapshot,
  serverTimestamp
} from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import { auth, db, ensureAuthenticatedUser, syncBrowserTimeZone } from '../firebaseClient.js';
import {
  saveToOfflineQueue,
  removeFromOfflineQueue,
  removeFromChatCache,
  getAllOfflineQueuedTasks,
  upsertChatCacheItems,
  getCachedChatHistory
} from '../utils/db.js';
import {
  DEFAULT_DAILY_TOKEN_LIMIT,
  sanitizeDailyLimit,
  mergeServerAndOfflineMessages
} from '../../functions/modelRouterV2.js';

export function useOfflineCluster() {
  const [user, setUser] = useState(null);
  const [messages, setMessages] = useState([]);
  const [dailyLimit, setDailyLimit] = useState(DEFAULT_DAILY_TOKEN_LIMIT);
  const [todayUsedTokens, setTodayUsedTokens] = useState(0);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [pendingQueueCount, setPendingQueueCount] = useState(0);
  const [workerLastSeenMs, setWorkerLastSeenMs] = useState(0);
  const [workerOnlineFlag, setWorkerOnlineFlag] = useState(false);
  const [clockTick, setClockTick] = useState(Date.now());
  const latestServerDocsRef = useRef([]);

  const syncMergedState = useCallback(async (serverDocs) => {
    const offlineQueued = await getAllOfflineQueuedTasks().catch(() => []);
    setPendingQueueCount(offlineQueued.length);
    const merged = mergeServerAndOfflineMessages(serverDocs, offlineQueued);
    setMessages(merged);
    await upsertChatCacheItems(merged).catch(() => {});
  }, []);

  const flushOfflineQueue = useCallback(
    async (uid) => {
      if (!uid || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
      const queued = await getAllOfflineQueuedTasks();
      setPendingQueueCount(queued.length);

      for (const item of queued) {
        try {
          const docRef = doc(db, 'agent_history', item.tempId);
          await setDoc(docRef, {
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
        } catch (_err) {
          // Remains in offline_queue for next online event
        }
      }
      await syncMergedState(latestServerDocsRef.current);
    },
    [syncMergedState]
  );

  useEffect(() => {
    let unsubHistory = null;
    let unsubConv = null;
    let unsubWorker = null;
    const tickId = setInterval(() => setClockTick(Date.now()), 15000);

    Promise.all([getCachedChatHistory(), getAllOfflineQueuedTasks()])
      .then(([cached, queued]) => {
        setPendingQueueCount(queued.length);
        const initialMerged = mergeServerAndOfflineMessages(cached, queued);
        if (initialMerged.length > 0) {
          setMessages(initialMerged);
        }
      })
      .catch(() => {});

    ensureAuthenticatedUser().catch(() => {});
    const unsubAuth = onAuthStateChanged(auth, (authedUser) => {
      if (!authedUser) return;
      if (unsubAuth) unsubAuth();
      if (unsubHistory) unsubHistory();
      if (unsubConv) unsubConv();
      if (unsubWorker) unsubWorker();
        setUser(authedUser);
        syncBrowserTimeZone();
        flushOfflineQueue(authedUser.uid);

        const q = query(
          collection(db, 'agent_history'),
          where('userId', '==', authedUser.uid),
          orderBy('createdAt', 'desc')
        );

        unsubHistory = onSnapshot(q, async (snap) => {
          const serverDocs = snap.docs.map((d) => ({ tempId: d.id, ...d.data() }));
          latestServerDocsRef.current = serverDocs;
          await syncMergedState(serverDocs);
        });

        const convRef = doc(db, 'agent_conversations', authedUser.uid);
        unsubConv = onSnapshot(convRef, (snap) => {
          if (snap.exists()) {
            const data = snap.data();
            if (Number.isFinite(data.dailyTokenLimit)) {
              setDailyLimit(sanitizeDailyLimit(data.dailyTokenLimit));
            }
            if (Number.isFinite(data.dailyTokensUsed)) {
              setTodayUsedTokens(data.dailyTokensUsed);
            }
          }
        });

        const workerRef = doc(db, 'system_status', 'worker');
        unsubWorker = onSnapshot(workerRef, (snap) => {
          if (snap.exists()) {
            const d = snap.data();
            setWorkerOnlineFlag(Boolean(d.online));
            setWorkerLastSeenMs(Number(d.lastSeenMs) || 0);
          }
        });
    });

    const handleOnline = () => {
      setIsOnline(true);
      if (user?.uid) flushOfflineQueue(user.uid);
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (unsubAuth) unsubAuth();
      if (unsubHistory) unsubHistory();
      if (unsubConv) unsubConv();
      if (unsubWorker) unsubWorker();
      clearInterval(tickId);
    };
  }, [flushOfflineQueue, syncMergedState, user?.uid]);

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

      if (user?.uid && isOnline) {
        await flushOfflineQueue(user.uid);
      }
    },
    [flushOfflineQueue, isOnline, syncMergedState, user?.uid]
  );

  const retryFailedTask = useCallback(
    async (tempId) => {
      if (!user?.uid) return;
      const docRef = doc(db, 'agent_history', tempId);
      await updateDoc(docRef, {
        agentStatus: 'pending'
      });
    },
    [user?.uid]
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

  const updateDailyLimit = useCallback(
    async (newLimit) => {
      const cleanLimit = sanitizeDailyLimit(newLimit);
      setDailyLimit(cleanLimit);
      if (!user?.uid) return;
      const convRef = doc(db, 'agent_conversations', user.uid);
      try {
        await updateDoc(convRef, { dailyTokenLimit: cleanLimit });
      } catch (_e) {
        await setDoc(convRef, {
          dailyTokenLimit: cleanLimit,
          createdAt: serverTimestamp()
        });
      }
    },
    [user?.uid]
  );

  return {
    user,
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
    updateDailyLimit
  };
}