import { useEffect, useRef, useState } from 'react';
import { collection, doc, onSnapshot, writeBatch, serverTimestamp, deleteField } from 'firebase/firestore';
import { db } from '../firebaseClient.js';
import { toMap, fromMap, mergeMaps, diffMaps, hashMap, docSizeBytes, MAX_DOC_BYTES } from '../utils/workspaceModel.js';

const OWNER_KEY = 'aoc_ws_owner';
const baseKey = (uid) => 'aoc_ws_base_' + uid;

const read = (key) => { try { return localStorage.getItem(key); } catch (_e) { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch (_e) {} };
const remove = (key) => { try { localStorage.removeItem(key); } catch (_e) {} };

export function useWorkspaceSync({ uid, enabled, state, applyState, resetState, isPristine }) {
  const [syncError, setSyncError] = useState('');
  const [remote, setRemote] = useState(null);
  const [owner, setOwner] = useState(() => read(OWNER_KEY));
  const stateRef = useRef(state);
  stateRef.current = state;
  // Основа слияния своя у каждой вкладки; localStorage нужен только после перезагрузки
  const baseRef = useRef(null);

  // Данные другого аккаунта не должны попасть в новый
  useEffect(() => {
    if (!uid) return;
    const previous = read(OWNER_KEY);
    if (previous && previous !== uid) {
      resetState();
      // Локальные данные сброшены: старая основа превратила бы это в удаление всего в облаке
      baseRef.current = null;
      remove(baseKey(uid));
    }
    write(OWNER_KEY, uid);
    setOwner(uid);
  }, [uid, resetState]);

  useEffect(() => {
    setRemote(null);
    setSyncError('');
    if (!uid || !enabled) return undefined;
    const parts = {};
    const publish = () => {
      const { root, notebooks, notes } = parts;
      if (!root || !notebooks || !notes) return;
      const data = root.data || {};
      let map = {};
      // Старый формат: все лежало в одном документе
      const legacy = Array.isArray(data.notebooks);
      if (legacy) map = toMap(data);
      else if (root.exists) {
        map['root:pinnedIds'] = data.pinnedIds || [];
        map['root:notebookTasks'] = data.notebookTasks || [];
      }
      Object.assign(map, notebooks, notes);
      setRemote({ uid, map, legacy });
    };
    const onError = (err) => setSyncError('Нет синхронизации: ' + err.message);
    // Ждем ответ сервера: пустой кэш нельзя принимать за пустое облако
    const options = { includeMetadataChanges: true };
    const usable = (snap) => !snap.metadata.fromCache && !snap.metadata.hasPendingWrites;
    const unsubs = [
      onSnapshot(doc(db, 'agent_workspaces', uid), options, (snap) => {
        if (!usable(snap)) return;
        parts.root = { exists: snap.exists(), data: snap.data() };
        publish();
      }, onError),
      ...['notebooks', 'notes'].map((name) =>
        onSnapshot(collection(db, 'agent_workspaces', uid, name), options, (snap) => {
          if (!usable(snap)) return;
          parts[name] = Object.fromEntries(snap.docs.map((d) => [name + '/' + d.id, d.data()]));
          publish();
        }, onError))
    ];
    return () => unsubs.forEach((u) => u());
  }, [uid, enabled]);

  // Получили состояние сервера: сливаем с локальным
  useEffect(() => {
    if (!remote || remote.uid !== uid || owner !== uid) return;
    let local = toMap(stateRef.current);
    let base = baseRef.current?.uid === uid ? baseRef.current.hashes : null;
    if (!base) {
      // Первое слияние после загрузки или смены аккаунта
      base = {};
      try { base = JSON.parse(read(baseKey(uid)) || '{}'); } catch (_e) {}
      const remoteHasNotebooks = Object.keys(remote.map).some((k) => k.startsWith('notebooks/'));
      // Нетронутое локальное состояние не должно удалять или перезаписывать облачное
      if (remoteHasNotebooks && isPristine(stateRef.current)) {
        base = {};
        local = {};
      }
    }
    const merged = mergeMaps(base, local, remote.map);
    const hashes = hashMap(remote.map);
    baseRef.current = { uid, hashes };
    write(baseKey(uid), JSON.stringify(hashes));
    const next = fromMap(merged);
    if (next.notebooks.length > 0) applyState(next);
  }, [remote, uid, owner, applyState, isPristine]);

  // Отправляем только измененные документы
  useEffect(() => {
    if (!remote || remote.uid !== uid || owner !== uid) return undefined;
    const timer = setTimeout(async () => {
      const local = toMap(state);
      const { sets, deletes } = diffMaps(remote.map, local);
      if (!sets.length && !deletes.length && !remote.legacy) return;
      const tooBig = sets.filter((k) => docSizeBytes(local[k]) > MAX_DOC_BYTES);
      const ops = [];
      const keys = remote.legacy ? Object.keys(local) : sets;
      for (const key of keys) {
        if (key.startsWith('root:') || tooBig.includes(key)) continue;
        const [name, id] = key.split('/');
        ops.push((b) => b.set(doc(db, 'agent_workspaces', uid, name, id), local[key]));
      }
      for (const key of deletes) {
        if (key.startsWith('root:')) continue;
        const [name, id] = key.split('/');
        ops.push((b) => b.delete(doc(db, 'agent_workspaces', uid, name, id)));
      }
      try {
        // Пакеты небольшие из-за лимита размера одного запроса (10 МБ)
        for (let i = 0; i < ops.length; i += 8) {
          const batch = writeBatch(db);
          ops.slice(i, i + 8).forEach((op) => op(batch));
          await batch.commit();
        }
        // Корневой документ последним: старый формат удаляется только после переноса
        if (remote.legacy || [...sets, ...deletes].some((k) => k.startsWith('root:'))) {
          const batch = writeBatch(db);
          batch.set(doc(db, 'agent_workspaces', uid), {
            pinnedIds: local['root:pinnedIds'],
            notebookTasks: local['root:notebookTasks'],
            ...(remote.legacy && !tooBig.length ? { notebooks: deleteField() } : {}),
            updatedAt: serverTimestamp()
          }, { merge: true });
          await batch.commit();
        }
        setSyncError(tooBig.length ? 'Слишком большие заметки не синхронизированы: ' + tooBig.length : '');
      } catch (err) {
        setSyncError('Изменения не сохранены в облаке: ' + err.message);
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [state, remote, uid, owner]);

  return { syncError };
}
