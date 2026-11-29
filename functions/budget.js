// Жесткий дневной лимит: токены резервируются транзакцией до вызова модели.
import {
  FALLBACK_CHAIN,
  MODEL_COST_WEIGHTS,
  estimateTextTokens,
  evaluateBudgetStatus,
  getModelGenerationConfig,
  readTeamConfig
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

// Точный подсчет через API модели (ai.models.countTokens), с откатом на эвристику выше
// при недоступности сети/метода — резерв бюджета не должен зависеть от лишнего вызова.
export async function estimateInputTokensPrecise(ai, model, contents, systemInstruction = '') {
  try {
    const request = { model, contents };
    const trimmed = typeof systemInstruction === 'string' ? systemInstruction.trim() : '';
    if (trimmed) request.config = { systemInstruction: trimmed };
    const result = await ai.models.countTokens(request);
    const total = Number(result?.totalTokens);
    if (Number.isFinite(total) && total > 0) return { tokens: total, estimated: false };
  } catch (_err) {
    // SDK недоступен, метод не поддержан моделью или сетевая ошибка — используем эвристику
  }
  return { tokens: estimateInputTokens(contents, systemInstruction), estimated: true };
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

export const teamRefs = (db) => ({
  config: db.collection('team_config').doc('main'),
  usage: db.collection('team_usage').doc('main')
});

const usedToday = (data, field, dateField, dateStr) =>
  data?.[dateField] === dateStr && Number.isFinite(data[field]) ? data[field] : 0;

// Резерв должен помещаться и в личный лимит, и в общий лимит команды.
// Возвращает { exceeded: 'daily_limit_exceeded' | 'team_limit_exceeded' }, если места нет.
export async function reserveBudget({ db, convRef, inputTokens, model }) {
  const team = teamRefs(db);
  return db.runTransaction(async (tx) => {
    const config = readTeamConfig((await tx.get(team.config)).data());
    const conv = (await tx.get(convRef)).data() || {};
    const teamData = (await tx.get(team.usage)).data() || {};
    const limit = Number.isFinite(conv.dailyTokenLimit) ? conv.dailyTokenLimit : config.memberDefaultLimit;
    const state = evaluateBudgetStatus({ ...conv, dailyTokenLimit: limit }, config.timeZone);
    const teamUsed = usedToday(teamData, 'used', 'date', state.dateStr);

    if (!planReservation(state.remainingTokens, inputTokens, model)) return { exceeded: 'daily_limit_exceeded' };
    const plan = planReservation(
      Math.min(state.remainingTokens, Math.max(0, config.teamLimit - teamUsed)),
      inputTokens,
      model
    );
    if (!plan) return { exceeded: 'team_limit_exceeded' };

    tx.set(convRef, { dailyTokenDate: state.dateStr, dailyTokensUsed: state.usedTokens + plan.weighted }, { merge: true });
    tx.set(team.usage, { date: state.dateStr, used: teamUsed + plan.weighted }, { merge: true });
    return { ...plan, dateStr: state.dateStr };
  });
}

// Заменяет резерв фактическим расходом. Вызывается внутри транзакции после всех чтений.
export function settleInTransaction(tx, { convRef, convData, usageRef, usageData }, reservation, actualWeighted) {
  if (!reservation) return;
  const correct = (used) => Math.max(0, (Number.isFinite(used) ? used : 0) - reservation.weighted + actualWeighted);
  if (convData?.dailyTokenDate === reservation.dateStr) {
    tx.set(convRef, { dailyTokensUsed: correct(convData.dailyTokensUsed) }, { merge: true });
  }
  if (usageData?.date === reservation.dateStr) {
    tx.set(usageRef, { used: correct(usageData.used) }, { merge: true });
  }
}
