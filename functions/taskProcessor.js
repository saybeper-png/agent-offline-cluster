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
  CONTEXT_HISTORY_LIMIT,
  MODEL_COST_WEIGHTS
} from './modelRouterV2.js';
import { estimateInputTokens, reserveBudget, settleInTransaction, teamRefs } from './budget.js';

const STREAM_FLUSH_INTERVAL_MS = 1200;
const HISTORY_SCAN_LIMIT = 60;
const STOP_NOTE = '\n\n_[Генерация остановлена пользователем]_';

export async function isUserAllowed(db, userId) {
  if (typeof userId !== 'string' || !userId || userId.includes('/')) return false;
  return (await db.collection('allowed_users').doc(userId).get()).exists;
}

async function loadChatHistory(db, task) {
  const snap = await db
    .collection('agent_history')
    .where('userId', '==', task.userId)
    .orderBy('createdAt', 'desc')
    .limit(HISTORY_SCAN_LIMIT)
    .get();
  const chatId = task.chatId || 'chat_default';
  return snap.docs
    .map((d) => ({ tempId: d.id, ...d.data() }))
    .filter((d) => (d.chatId || 'chat_default') === chatId);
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
  let accumulated = '';
  let unsubscribe = null;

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
    const config = readTeamConfig((await teamRefs(db).config.get()).data());
    const limit = Number.isFinite(convData.dailyTokenLimit) ? convData.dailyTokenLimit : config.memberDefaultLimit;
    const route = routeToGeminiModel(task, evaluateBudgetStatus({ ...convData, dailyTokenLimit: limit }, config.timeZone));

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
    inputTokens = estimateInputTokens(contents, systemInstruction);

    const ai = getAI();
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
          tokens: { promptTokens, outputTokens, totalTokens }
        }
      },
      weightedTokens
    );
    logger.log('[Task] done ' + tempId + ' model=' + usedModel + ' weighted=' + weightedTokens);
  } catch (err) {
    logger.error('[Task] failed ' + tempId + ': ' + err.message);
    await finish(
      {
        agentStatus: 'failed',
        errorReason: err.message || 'Unknown generation error',
        retryable: err?.retryable !== undefined ? Boolean(err.retryable) : isRetryableModelError(err),
        failedAt: FieldValue.serverTimestamp()
      },
      spentSoFar()
    ).catch((e) => logger.warn('[Task] finish failed: ' + e.message));
  } finally {
    if (unsubscribe) unsubscribe();
  }
}
