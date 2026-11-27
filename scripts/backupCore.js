// Выгрузка и восстановление Firestore. db и конструкторы передаются вызывающей стороной.
const BATCH_MAX_DOCS = 400;
const BATCH_MAX_BYTES = 4 * 1024 * 1024;

export function encodeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(encodeValue);
  if (typeof value.toDate === 'function' && Number.isInteger(value.seconds)) {
    return { __type: 'timestamp', seconds: value.seconds, nanoseconds: value.nanoseconds };
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error('Неподдерживаемый тип значения: ' + value.constructor?.name);
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeValue(v)]));
}

export function decodeValue(value, Timestamp) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => decodeValue(v, Timestamp));
  if (value.__type === 'timestamp') return new Timestamp(value.seconds, value.nanoseconds);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeValue(v, Timestamp)]));
}

export async function exportDatabase(db) {
  const documents = [];
  async function walk(collection) {
    // listDocuments включает и «пустые» документы, у которых есть только подколлекции
    for (const ref of await collection.listDocuments()) {
      const snap = await ref.get();
      if (snap.exists) documents.push({ path: ref.path, data: encodeValue(snap.data()) });
      for (const sub of await ref.listCollections()) await walk(sub);
    }
  }
  for (const collection of await db.listCollections()) await walk(collection);
  return documents;
}

// Незавершенные задачи после восстановления не должны запуститься повторно и тратить лимит
export function neutralize(path, data) {
  if (path.startsWith('agent_history/') && ['pending', 'processing'].includes(data.agentStatus)) {
    return { ...data, agentStatus: 'cancelled' };
  }
  if (path.startsWith('agent_python_runs/') && ['pending', 'running'].includes(data.status)) {
    return { ...data, status: 'failed', stderr: 'Восстановлено из копии, запуск отменен' };
  }
  if (path === 'system_status/worker') return { ...data, online: false };
  return data;
}

export async function importDocuments(db, documents, Timestamp) {
  let batch = db.batch();
  let count = 0;
  let size = 0;
  let written = 0;
  const commit = async () => {
    if (count === 0) return;
    await batch.commit();
    written += count;
    batch = db.batch();
    count = 0;
    size = 0;
  };
  for (const { path, data } of documents) {
    const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
    if (count >= BATCH_MAX_DOCS || size + bytes > BATCH_MAX_BYTES) await commit();
    batch.set(db.doc(path), decodeValue(neutralize(path, data), Timestamp));
    count += 1;
    size += bytes;
  }
  await commit();
  return written;
}

// npm run restore -- <файл> --project <ID> [--yes] [--force]
export function checkRestore({ args, backup, projectId, targetEmpty }) {
  const at = args.indexOf('--project');
  const target = at >= 0 ? args[at + 1] : null;
  const file = args.find((a, i) => !a.startsWith('--') && i !== at + 1);
  const unknown = args.filter((a) => a.startsWith('--') && !['--project', '--yes', '--force'].includes(a));
  if (!file || !target || at < 0 || unknown.length) return { error: 'Использование: npm run restore -- <файл> --project <ID> [--yes] [--force]' };
  if (backup === undefined) return { file };
  if (!Array.isArray(backup?.documents)) return { error: 'Это не файл резервной копии' };
  if (target !== projectId) return { error: 'Подключен проект ' + projectId + ', а указан ' + target };
  const force = args.includes('--force');
  if (backup.projectId === projectId && !force) return { error: 'Это исходный проект копии. Для перезаписи добавьте --force' };
  if (targetEmpty === false && !force) return { error: 'В проекте уже есть данные. Для записи поверх добавьте --force' };
  return { file, apply: args.includes('--yes') };
}
