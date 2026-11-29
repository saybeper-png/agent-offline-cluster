// npm run check:worker — запускать планировщиком каждые несколько минут, лучше с другого компьютера.
// ALERT_WEBHOOK_URL получает POST с JSON {"text": "..."}. Код выхода 1 — воркер недоступен.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFirestore } from 'firebase-admin/firestore';
import { initAdmin } from './adminInit.js';
import { evaluateWorker, decideAlert } from './workerAlert.js';
import { getLocalDateString } from '../functions/modelRouterV2.js';
import { evaluateTelemetryHealth, telemetryDocId } from '../functions/telemetry.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const statePath = path.join(rootDir, 'logs', 'worker-check.json');
initAdmin();
const db = getFirestore();
const withTimeout = (promise, ms, label) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(label)), ms).unref())]);

let current;
try {
  const snap = await withTimeout(db.collection('system_status').doc('worker').get(), 20000, 'Firestore не отвечает');
  current = evaluateWorker(snap.data(), Date.now());
} catch (err) {
  current = { ok: false, reason: 'не удалось проверить (' + err.message + ')' };
}

let telemetryCurrent;
try {
  const snap = await withTimeout(
    db.collection('system_status').doc(telemetryDocId(getLocalDateString())).get(),
    20000,
    'Firestore не отвечает'
  );
  telemetryCurrent = evaluateTelemetryHealth(snap.data() || {});
} catch (err) {
  // Отсутствие телеметрии не должно считаться инцидентом — это необязательная проверка сверху
  telemetryCurrent = { ok: true, reason: 'проверка телеметрии пропущена (' + err.message + ')' };
}

let previousState = { worker: null, telemetry: null };
try { previousState = { ...previousState, ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }; } catch (_e) {}
const now = Date.now();

const workerMessage = decideAlert(previousState.worker, current, now);
const telemetryMessage = decideAlert(previousState.telemetry, telemetryCurrent, now);
const messages = [workerMessage, telemetryMessage].filter(Boolean);

let workerAlertedAt = previousState.worker?.alertedAt || 0;
let telemetryAlertedAt = previousState.telemetry?.alertedAt || 0;
let delivered = true;

if (messages.length > 0) {
  const text = messages.join('\n');
  console.log(text);
  const url = process.env.ALERT_WEBHOOK_URL;
  if (url) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (workerMessage) workerAlertedAt = now;
      if (telemetryMessage) telemetryAlertedAt = now;
    } catch (err) {
      delivered = false;
      console.error('Оповещение не доставлено: ' + err.message);
    }
  } else {
    if (workerMessage) workerAlertedAt = now;
    if (telemetryMessage) telemetryAlertedAt = now;
    console.log('ALERT_WEBHOOK_URL не задан: сообщение выведено только здесь.');
  }
}

// Если доставить не удалось, состояние не меняется и следующий запуск повторит попытку
if (delivered) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    worker: { ok: current.ok, alertedAt: workerAlertedAt },
    telemetry: { ok: telemetryCurrent.ok, alertedAt: telemetryAlertedAt }
  }));
}
if (!workerMessage) console.log('Воркер: ' + current.reason);
if (!telemetryMessage) console.log('Телеметрия: ' + telemetryCurrent.reason);
process.exit(current.ok && telemetryCurrent.ok ? 0 : 1);
