// Дневные агрегаты по исходам задач, для мониторинга качества/стабильности пайплайна
// (вне agent_history, чтобы не сканировать всю коллекцию ради подсчета). Пишутся лучшим
// усилием: сбой записи никогда не должен ломать ответ пользователю, поэтому вызывающая
// сторона всегда оборачивает это в .catch(() => {}) или ждет промис, не бросающий наружу.

export function telemetryDocId(dateStr) {
  return 'telemetry_' + dateStr;
}

export async function recordDailyOutcome(db, FieldValue, dateStr, { status, budgetThrottled = false } = {}) {
  if (status !== 'completed' && status !== 'failed') return;
  const patch = { date: dateStr, [status]: FieldValue.increment(1) };
  if (budgetThrottled) patch.budgetThrottled = FieldValue.increment(1);
  await db.collection('system_status').doc(telemetryDocId(dateStr)).set(patch, { merge: true });
}

// Чистая функция: решает, пора ли бить тревогу по доле неудачных задач за сегодня.
// minSample защищает от ложных тревог в начале дня (1 из 1 — это 100%, но не сигнал).
export function evaluateTelemetryHealth(counters = {}, { minSample = 5, failureRateThreshold = 0.4 } = {}) {
  const completed = Number(counters?.completed) || 0;
  const failed = Number(counters?.failed) || 0;
  const total = completed + failed;
  if (total < minSample) {
    return { ok: true, reason: 'недостаточно данных за сегодня (' + total + ')' };
  }
  const rate = failed / total;
  if (rate >= failureRateThreshold) {
    return {
      ok: false,
      reason: 'высокая доля ошибок за сегодня: ' + failed + '/' + total + ' (' + Math.round(rate * 100) + '%)'
    };
  }
  return { ok: true, reason: 'доля ошибок в норме: ' + failed + '/' + total };
}
