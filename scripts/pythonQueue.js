// Очередь запусков Python: ограничение параллельности, захват задачи, восстановление после перезапуска.
// db, FieldValue и run передаются вызывающей стороной (так очередь проверяется без Firebase и Docker).
import { isUserAllowed } from '../functions/taskProcessor.js';

// Документ Firestore ограничен 1 МиБ; запас оставлен на служебные поля
const MAX_RUN_DOC_BYTES = 1000000;
const STALE_RUNNING_MS = 2 * 60 * 1000;

const bytes = (s) => Buffer.byteLength(String(s || ''), 'utf8');

// Картинки добавляются, только пока результат вместе с кодом помещается в один документ
export function fitResult(code, result) {
  let used = bytes(code) + bytes(result.stdout) + bytes(result.stderr);
  const outputImages = [];
  let skipped = 0;
  for (const img of result.outputImages || []) {
    const size = bytes(img.data) + bytes(img.name);
    if (used + size > MAX_RUN_DOC_BYTES) {
      skipped += 1;
      continue;
    }
    used += size;
    outputImages.push(img);
  }
  const note = skipped ? '\n[Графики не сохранены: ' + skipped + ' — результат превышает лимит документа]' : '';
  return { ...result, stderr: String(result.stderr || '') + note, outputImages };
}

export function createPythonQueue({ db, FieldValue, run, isEnabled, maxParallel = 2, logger = console }) {
  const known = new Set();
  const waiting = [];
  let running = 0;

  const fail = (docRef, message) =>
    docRef.update({
      status: 'failed',
      exitCode: 1,
      stderr: message,
      finishedAt: FieldValue.serverTimestamp()
    });

  async function execute(docRef, runId) {
    try {
      const task = await db.runTransaction(async (tx) => {
        const data = (await tx.get(docRef)).data();
        if (!data || data.status !== 'pending') return null;
        tx.update(docRef, { status: 'running', startedAt: FieldValue.serverTimestamp() });
        return data;
      });
      if (!task) return;

      if (!(await isUserAllowed(db, task.userId))) throw new Error('Доступ запрещен');
      if (!isEnabled()) throw new Error('Запуск Python выключен на воркере (см. SECURITY.md)');

      logger.log('[PythonRunner] Executing run ' + runId);
      const code = String(task.code || '');
      const result = fitResult(code, await run(code));
      await docRef.update({
        ...result,
        status: result.exitCode === 0 ? 'completed' : 'failed',
        finishedAt: FieldValue.serverTimestamp()
      });
    } catch (err) {
      logger.error('[PythonRunner] Error on ' + runId + ':', err.message);
      await fail(docRef, err.message || 'Python runner error').catch(() => {});
    }
  }

  function pump() {
    while (running < maxParallel && waiting.length > 0) {
      const { docRef, runId } = waiting.shift();
      running += 1;
      execute(docRef, runId).finally(() => {
        running -= 1;
        known.delete(runId);
        pump();
      });
    }
  }

  function enqueue(docRef, runId) {
    if (known.has(runId)) return;
    known.add(runId);
    waiting.push({ docRef, runId });
    pump();
  }

  // Запуски, оставшиеся в 'running' после остановки воркера, иначе «выполняются» вечно
  async function recoverStale(now = Date.now()) {
    const snap = await db.collection('agent_python_runs').where('status', '==', 'running').get();
    let recovered = 0;
    for (const docSnap of snap.docs) {
      if (known.has(docSnap.id)) continue;
      const done = await db.runTransaction(async (tx) => {
        const data = (await tx.get(docSnap.ref)).data();
        if (!data || data.status !== 'running') return false;
        const startedMs = data.startedAt?.toMillis?.() ?? 0;
        if (now - startedMs < STALE_RUNNING_MS) return false;
        tx.update(docSnap.ref, {
          status: 'failed',
          exitCode: 1,
          stderr: 'Воркер был остановлен во время выполнения. Запустите код еще раз.',
          finishedAt: FieldValue.serverTimestamp()
        });
        return true;
      });
      if (done) recovered += 1;
    }
    return recovered;
  }

  return { enqueue, recoverStale };
}
