// npm run check:worker — запускать планировщиком каждые несколько минут, лучше с другого компьютера.
// ALERT_WEBHOOK_URL получает POST с JSON {"text": "..."}. Код выхода 1 — воркер недоступен.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFirestore } from 'firebase-admin/firestore';
import { initAdmin } from './adminInit.js';
import { evaluateWorker, decideAlert } from './workerAlert.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const statePath = path.join(rootDir, 'logs', 'worker-check.json');
initAdmin();

let current;
try {
  const read = getFirestore().collection('system_status').doc('worker').get();
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Firestore не отвечает')), 20000).unref());
  current = evaluateWorker((await Promise.race([read, timeout])).data(), Date.now());
} catch (err) {
  current = { ok: false, reason: 'не удалось проверить (' + err.message + ')' };
}

let previous = null;
try { previous = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (_e) {}
const now = Date.now();
const message = decideAlert(previous, current, now);
let alertedAt = previous?.alertedAt || 0;
let delivered = true;

if (message) {
  console.log(message);
  const url = process.env.ALERT_WEBHOOK_URL;
  if (url) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: message }),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      alertedAt = now;
    } catch (err) {
      delivered = false;
      console.error('Оповещение не доставлено: ' + err.message);
    }
  } else {
    alertedAt = now;
    console.log('ALERT_WEBHOOK_URL не задан: сообщение выведено только здесь.');
  }
}

// Если доставить не удалось, состояние не меняется и следующий запуск повторит попытку
if (delivered) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ ok: current.ok, alertedAt }));
}
if (!message) console.log('Воркер: ' + current.reason);
process.exit(current.ok ? 0 : 1);
