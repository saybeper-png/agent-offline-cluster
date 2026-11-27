// Решение об оповещении: сообщаем только при смене состояния и повторяем раз в несколько часов.
export const WORKER_STALE_MS = 3 * 60 * 1000;
export const REPEAT_ALERT_MS = 6 * 60 * 60 * 1000;

export function evaluateWorker(status, now) {
  if (!status) return { ok: false, reason: 'воркер ни разу не выходил на связь' };
  if (!status.online) return { ok: false, reason: 'воркер остановлен' };
  const age = now - (Number(status.lastSeenMs) || 0);
  if (age > WORKER_STALE_MS) return { ok: false, reason: 'нет сигнала ' + Math.round(age / 60000) + ' мин.' };
  return { ok: true, reason: 'на связи' };
}

export function decideAlert(previous, current, now) {
  if (!current.ok) {
    const due = !previous || previous.ok || now - (previous.alertedAt || 0) >= REPEAT_ALERT_MS;
    return due ? 'Воркер агента недоступен: ' + current.reason : null;
  }
  return previous && !previous.ok ? 'Воркер агента снова на связи' : null;
}
