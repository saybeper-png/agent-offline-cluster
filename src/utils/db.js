import { openDB } from 'idb';

let dbPromise = null;

export function initDB() {
  return (dbPromise ??= openDB('AgentClusterDB', 3, {
    upgrade(db, oldVersion, _newVersion, tx) {
      if (oldVersion < 1) {
        db.createObjectStore('offline_queue', { keyPath: 'tempId' });
      }
      if (oldVersion < 2) {
        db.createObjectStore('chat_cache', { keyPath: 'tempId' });
      }
      if (oldVersion < 3) {
        tx.objectStore('chat_cache').createIndex('createdAt', 'createdAt');
      }
    },
    blocked() {
      console.warn('DB upgrade blocked - please close other open tabs of this app.');
    },
    blocking() {
      const p = dbPromise;
      dbPromise = null;
      if (p) {
        p.then((db) => db.close()).catch(() => {});
      }
    }
  }));
}

export async function saveToOfflineQueue(task) {
  const db = await initDB();
  await db.put('offline_queue', task);
  await db.put('chat_cache', task);
}

export async function removeFromOfflineQueue(tempId) {
  const db = await initDB();
  await db.delete('offline_queue', tempId);
}

export async function removeFromChatCache(tempId) {
  const db = await initDB();
  await db.delete('chat_cache', tempId);
}

export async function clearChatCache() {
  const db = await initDB();
  await db.clear('chat_cache');
}

export async function getAllOfflineQueuedTasks() {
  const db = await initDB();
  return db.getAll('offline_queue');
}

export async function upsertChatCacheItems(items = []) {
  const db = await initDB();
  const tx = db.transaction('chat_cache', 'readwrite');
  for (const item of items) {
    await tx.store.put(item);
  }
  await tx.done;
}

export async function getCachedChatHistory() {
  const db = await initDB();
  const all = await db.getAllFromIndex('chat_cache', 'createdAt');
  return all.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}
