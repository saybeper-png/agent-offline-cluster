// Единственный обработчик задач agent_history для локального воркера и Cloud Functions.
// db и FieldValue передаются вызывающей стороной, чтобы не смешивать копии firebase-admin.
import {
  routeToGeminiModel,
  generateWithCascadeFallback,
  readTeamConfig,
  canAcquireLease,
  buildSlidingWindowContents,
  isRetryableModelError,
  estimateTextTokens,
  evaluateBudgetStatus,
  getLocalDateString,
  CONTEXT_HISTORY_LIMIT,
  MODEL_COST_WEIGHTS,
  MAX_OPEN_TASKS_PER_USER
} from './modelRouterV2.js';
import { estimateInputTokensPrecise, reserveBudget, settleInTransaction, teamRefs } from './budget.js';
import { recordDailyOutcome } from './telemetry.js';

const STREAM_FLUSH_INTERVAL_MS = 1200;
const HISTORY_SCAN_LIMIT = 60;
const STOP_NOTE = '\n\n_[Генерация остановлена пользователем]_';

export async function isUserAllowed(db, userId) {
  if (typeof userId !== 'string' || !userId || userId.includes('/')) return false;
  return (await db.collection('allowed_users').doc(userId).get()).exists;
}

// Запрашиваем историю только текущего чата (composite-индекс userId+chatId+createdAt),
// а не последние HISTORY_SCAN_LIMIT сообщений пользователя во всех чатах с постфильтром.
// Ограничение: документы, созданные до появления chatId (поле отсутствует), не попадут
// в историю 'chat_default' — это старые переписки, подхват истории для них начинается заново.
async function loadChatHistory(db, task) {
  const chatId = task.chatId || 'chat_default';
  const snap = await db
    .collection('agent_history')
    .where('userId', '==', task.userId)
    .where('chatId', '==', chatId)
    .orderBy('createdAt', 'desc')
    .limit(HISTORY_SCAN_LIMIT)
    .get();
  return snap.docs.map((d) => ({ tempId: d.id, ...d.data() }));
}

// Сколько у пользователя сейчас своих задач в очереди/обработке (не считая текущую) —
// защита от burst-создания pending-задач раньше, чем их отклонит дневной бюджет.
async function countOpenTasks(db, userId, excludeTempId) {
  const snap = await db
    .collection('agent_history')
    .where('userId', '==', userId)
    .where('agentStatus', 'in', ['pending', 'processing'])
    .get();
  return snap.docs.filter((d) => d.id !== excludeTempId).length;
}

export function exceedsBurstLimit(openCount, cap = MAX_OPEN_TASKS_PER_USER) {
  return Number(openCount) > cap;
}

export async function processTask({ db, getAI, docRef, tempId, FieldValue, logger = console }) {
  const leaseId = tempId + ':' + Date.now() + ':' + Math.random().toString(36).slice(2);
  const task = await db.runTransaction(async (tx) => {
    const data = (await tx.get(docRef)).data();
    if (!canAcquireLease(data, Date.now())) return null;
    tx.update(docRef, {
      agentStatus: 'processing',
      leaseId,
      partialResponse: '',
      processingStartedAt: FieldValue.serverTimestamp()
    });
    return data;
  });
  if (!task) return;

  let cancelled = false;
  let reservation = null;
  let convRef = null;
  let usedModel = null;
  let inputTokens = 0;
  let inputTokensEstimated = true;
  let accumulated = '';
  let unsubscribe = null;
  let config = null;
  let route = null;

  const usage = { prompt: 0, output: 0 };
  const weightOf = (model) => MODEL_COST_WEIGHTS[model] ?? 1;
  // Расход прерванной генерации: если API его не сообщил, оцениваем по тексту
  const spentSoFar = () =>
    usedModel
      ? Math.ceil(((usage.prompt || inputTokens) + (usage.output || estimateTextTokens(accumulated))) * weightOf(usedModel))
      : 0;

  // Завершает задачу и расчет по лимиту в одной транзакции, только пока захват принадлежит нам
  const finish = (patch, actualWeighted) =>
    db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const conv = reservation ? (await tx.get(convRef)).data() : null;
      const usageRef = teamRefs(db).usage;
      const teamUsage = reservation ? (await tx.get(usageRef)).data() : null;
      const data = snap.exists ? snap.data() : null;
      // Расчет по резерву выполняется всегда, даже если задачу уже перехватили или удалили
      settleInTransaction(tx, { convRef, convData: conv, usageRef, usageData: teamUsage }, reservation, actualWeighted);
      if (!data || data.leaseId !== leaseId) return;
      if (data.agentStatus === 'cancelled') {
        const text = accumulated.trim();
        tx.update(docRef, {
          agentResponse: text ? text + STOP_NOTE : '',
          partialResponse: FieldValue.delete(),
          cancelledAt: FieldValue.serverTimestamp()
        });
      } else if (data.agentStatus === 'processing') {
        tx.update(docRef, { ...patch, partialResponse: FieldValue.delete() });
      }
    });

  try {
    if (!(await isUserAllowed(db, task.userId))) {
      const err = new Error('access_denied');
      err.retryable = false;
      throw err;
    }
    const openCount = await countOpenTasks(db, task.userId, tempId).catch(() => 0);
    if (exceedsBurstLimit(openCount)) {
      const err = new Error('too_many_pending_tasks');
      err.retryable = false;
      throw err;
    }
    if (docRef.onSnapshot) {
      unsubscribe = docRef.onSnapshot(
        (snap) => {
          if (snap.data()?.agentStatus === 'cancelled') cancelled = true;
        },
        () => {}
      );
    }

    convRef = db.collection('agent_conversations').doc(task.userId);
    const convData = (await convRef.get()).data() || {};
    // Лимиты задает только администратор; значения из задачи клиента не учитываются
    config = readTeamConfig((await teamRefs(db).config.get()).data());
    const limit = Number.isFinite(convData.dailyTokenLimit) ? convData.dailyTokenLimit : config.memberDefaultLimit;
    route = routeToGeminiModel(task, evaluateBudgetStatus({ ...convData, dailyTokenLimit: limit }, config.timeZone));

    let history = [];
    try {
      history = await loadChatHistory(db, task);
    } catch (err) {
      logger.warn('[Task] history unavailable: ' + err.message);
    }
    const contents = buildSlidingWindowContents(history, { ...task, tempId }, CONTEXT_HISTORY_LIMIT);
    const nowStr = new Intl.DateTimeFormat('ru-RU', {
      timeZone: config.timeZone,
      dateStyle: 'full',
      timeStyle: 'short'
    }).format(new Date());
    const netHint =
      config.pythonNetMode === 'allowlist'
        ? 'Сеть Python: белый список доменов (' + (config.pythonAllowedDomains || []).join(', ') + ').'
        : config.pythonNetMode === 'full'
          ? 'Сеть Python: полная сеть (временно).'
          : 'Сеть Python: отключена (не используй requests/yfinance).';
    const runtimeHeader =
      'Текущая дата и время (' + config.timeZone + '): ' + nowStr + '.\n' +
      'Считай эту дату актуальным настоящим временем (не будущим).\n' +
      'У тебя подключён живой поиск Google Search — используй его для актуальных курсов валют, новостей, погоды и событий, не отвечай что у тебя нет интернета.\n' +
      'Среда Python: Linux Docker без GUI; графики сохраняй через plt.savefig("chart.png", dpi=130, bbox_inches="tight") без plt.show() и без путей D:\\. ' +
      netHint;
    const userSys = typeof task.systemInstruction === 'string' ? task.systemInstruction.trim() : '';
    const systemInstruction = userSys ? runtimeHeader + '\n\n' + userSys : runtimeHeader;

    const ai = getAI();
    const tokenEstimate = await estimateInputTokensPrecise(ai, route.model, contents, systemInstruction);
    inputTokens = tokenEstimate.tokens;
    inputTokensEstimated = tokenEstimate.estimated;

    const reserved = await reserveBudget({ db, convRef, inputTokens, model: route.model });
    if (reserved.exceeded) {
      const err = new Error(reserved.exceeded);
      err.retryable = true;
      throw err;
    }
    reservation = reserved;

    const generation = await generateWithCascadeFallback(
      ai, route, contents, systemInstruction, reservation.maxOutputTokens
    );
    usedModel = generation.usedModel;

    let lastFlush = Date.now();
    for await (const chunk of generation.stream) {
      if (cancelled) break;
      if (chunk.text) accumulated += chunk.text;
      const meta = chunk.usageMetadata;
      if (meta) {
        if (meta.promptTokenCount > 0) usage.prompt = meta.promptTokenCount;
        const output = (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0);
        if (output > 0) usage.output = output;
      }
      if (accumulated && Date.now() - lastFlush >= STREAM_FLUSH_INTERVAL_MS) {
        lastFlush = Date.now();
        await docRef.update({ partialResponse: accumulated, streamingModel: usedModel }).catch(() => {});
      }
    }

    if (!cancelled && !accumulated.trim()) {
      const err = new Error('empty_model_response');
      err.retryable = true;
      throw err;
    }

    const tokensEstimated = !usage.prompt || !usage.output;
    const promptTokens = usage.prompt || inputTokens;
    const outputTokens = usage.output || Math.max(1, estimateTextTokens(accumulated));
    const totalTokens = promptTokens + outputTokens;
    const costWeight = weightOf(usedModel);
    const weightedTokens = Math.ceil(totalTokens * costWeight);

    await finish(
      {
        agentStatus: 'completed',
        agentResponse: accumulated,
        completedAt: FieldValue.serverTimestamp(),
        telemetry: {
          usedModel,
          isFallback: generation.isFallback,
          fallbackReason: generation.fallbackReason,
          attemptedModels: generation.attemptedModels,
          score: route.telemetry.score,
          tier: route.telemetry.tier,
          budgetThrottled: route.telemetry.budgetThrottled,
          factors: route.telemetry.factors,
          costWeight,
          weightedTokens,
          tokensEstimated,
          inputTokensEstimated,
          tokens: { promptTokens, outputTokens, totalTokens }
        }
      },
      weightedTokens
    );
    logger.log(JSON.stringify({
      evt: 'task_done',
      tempId,
      userId: task.userId,
      model: usedModel,
      tier: route.telemetry.tier,
      budgetThrottled: route.telemetry.budgetThrottled,
      weightedTokens,
      inputTokensEstimated
    }));
    recordDailyOutcome(db, FieldValue, getLocalDateString(config.timeZone), {
      status: 'completed',
      budgetThrottled: route.telemetry.budgetThrottled
    }).catch(() => {});
  } catch (err) {
    logger.error(JSON.stringify({
      evt: 'task_failed',
      tempId,
      userId: task.userId,
      error: err.message || 'Unknown generation error',
      retryable: err?.retryable !== undefined ? Boolean(err.retryable) : isRetryableModelError(err)
    }));
    await finish(
      {
        agentStatus: 'failed',
        errorReason: err.message || 'Unknown generation error',
        retryable: err?.retryable !== undefined ? Boolean(err.retryable) : isRetryableModelError(err),
        failedAt: FieldValue.serverTimestamp()
      },
      spentSoFar()
    ).catch((e) => logger.warn('[Task] finish failed: ' + e.message));
    recordDailyOutcome(db, FieldValue, getLocalDateString(config?.timeZone), {
      status: 'failed',
      budgetThrottled: route?.telemetry?.budgetThrottled
    }).catch(() => {});
  } finally {
    if (unsubscribe) unsubscribe();
  }
}
