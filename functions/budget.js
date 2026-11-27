// Жесткий дневной лимит: токены резервируются транзакцией до вызова модели.
import {
  FALLBACK_CHAIN,
  MODEL_COST_WEIGHTS,
  estimateTextTokens,
  evaluateBudgetStatus,
  getModelGenerationConfig
} from './modelRouterV2.js';

export const MIN_OUTPUT_TOKENS = 1024;
const IMAGE_TOKENS = 1100;
const AUDIO_BASE64_CHARS_PER_TOKEN = 120;

export function estimateInputTokens(contents = [], systemInstruction = '') {
  let total = estimateTextTokens(systemInstruction);
  for (const turn of contents) {
    for (const part of turn.parts || []) {
      if (part.text) total += estimateTextTokens(part.text);
      const inline = part.inlineData;
      if (inline) {
        total += inline.mimeType?.startsWith('audio/')
          ? Math.ceil((inline.data?.length || 0) / AUDIO_BASE64_CHARS_PER_TOKEN)
          : IMAGE_TOKENS;
      }
    }
  }
  return Math.max(1, total);
}

// Возвращает null, если даже минимальный ответ не помещается в остаток.
export function planReservation(remainingWeighted, inputTokens, model) {
  const start = FALLBACK_CHAIN.indexOf(model);
  const chain = start >= 0 ? FALLBACK_CHAIN.slice(start) : [model, ...FALLBACK_CHAIN];
  // Берем самый дорогой вес из возможных запасных моделей
  const weight = Math.max(...chain.map((m) => MODEL_COST_WEIGHTS[m] ?? 1));
  const affordableOutput = Math.floor(remainingWeighted / weight) - inputTokens;
  if (affordableOutput < MIN_OUTPUT_TOKENS) return null;
  const maxOutputTokens = Math.min(getModelGenerationConfig(model).maxOutputTokens, affordableOutput);
  return { maxOutputTokens, weighted: Math.ceil((inputTokens + maxOutputTokens) * weight) };
}

export async function reserveBudget({ db, convRef, timeZone, limit, inputTokens, model }) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(convRef);
    const data = snap.exists ? snap.data() : {};
    const state = evaluateBudgetStatus({ ...data, dailyTokenLimit: limit }, timeZone);
    const plan = planReservation(state.remainingTokens, inputTokens, model);
    if (!plan) return null;
    const update = { dailyTokenDate: state.dateStr, dailyTokensUsed: state.usedTokens + plan.weighted };
    if (!Number.isFinite(data.dailyTokenLimit)) update.dailyTokenLimit = state.dailyLimit;
    tx.set(convRef, update, { merge: true });
    return { ...plan, dateStr: state.dateStr };
  });
}

// Заменяет резерв фактическим расходом. Вызывается внутри транзакции после всех чтений.
export function settleInTransaction(tx, convRef, convData, reservation, actualWeighted) {
  if (!reservation || convData?.dailyTokenDate !== reservation.dateStr) return;
  const used = Number.isFinite(convData.dailyTokensUsed) ? convData.dailyTokensUsed : 0;
  tx.set(convRef, { dailyTokensUsed: Math.max(0, used - reservation.weighted + actualWeighted) }, { merge: true });
}
