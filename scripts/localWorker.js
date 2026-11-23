import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

import {
  routeToGeminiModel,
  generateWithCascadeFallback,
  evaluateBudgetStatus,
  sanitizeDailyLimit,
  canAcquireLease,
  buildSlidingWindowContents,
  isRetryableModelError,
  estimateTextTokens,
  DEFAULT_TIMEZONE,
  CONTEXT_HISTORY_LIMIT,
  MODEL_COST_WEIGHTS
} from '../functions/modelRouterV2.js';

// Подключаем @google/genai из папки functions/node_modules
const requireFromFunctions = createRequire(
  path.resolve(process.cwd(), 'functions', 'index.js')
);
const { GoogleGenAI } = requireFromFunctions('@google/genai');

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'agent-254e3';
const SERVICE_ACCOUNT_PATH = path.resolve(process.cwd(), 'serviceAccountKey.json');

// 1. Инициализация Firebase Admin SDK
if (process.env.FIRESTORE_EMULATOR_HOST) {
  console.log(`[Worker] Подключение к эмулятору Firestore (${process.env.FIRESTORE_EMULATOR_HOST})...`);
  initializeApp({ projectId: PROJECT_ID });
} else if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
  const serviceAccount = JSON.parse(fs.readFileSync(SERVICE_ACCOUNT_PATH, 'utf8'));
  initializeApp({
    credential: cert(serviceAccount),
    projectId: serviceAccount.project_id || PROJECT_ID
  });
  console.log(`[Worker] Авторизован в облачном проекте "${serviceAccount.project_id || PROJECT_ID}"`);
} else {
  console.error('[Worker] ОШИБКА: Файл serviceAccountKey.json не найден в корне проекта!');
  console.error('Скачайте его в Firebase Console -> Project Settings -> Service accounts -> Generate new private key');
  process.exit(1);
}

const db = getFirestore();

let cachedGenAIClient = null;
let cachedApiKey = null;

function getGenAIClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY secret is not configured in environment');
  }
  if (!cachedGenAIClient || cachedApiKey !== apiKey) {
    cachedGenAIClient = new GoogleGenAI({ apiKey });
    cachedApiKey = apiKey;
  }
  return cachedGenAIClient;
}

// 2. Обработчик документа (1-в-1 повторяет processAgentHistoryItem из functions/index.js)
async function handleHistoryDocument(snapshot) {
  if (!snapshot || !snapshot.exists) return null;
  const taskPayload = snapshot.data();
  const tempId = snapshot.id;

  const shouldProcess = await db.runTransaction(async (tx) => {
    const doc = await tx.get(snapshot.ref);
    const data = doc.data();
    if (!canAcquireLease(data, Date.now())) return false;
    tx.update(snapshot.ref, {
      agentStatus: 'processing',
      processingStartedAt: FieldValue.serverTimestamp()
    });
    return true;
  });

  if (!shouldProcess) return null;

  console.log(`[Worker] ▶ Обработка задачи ${tempId} (userId: ${taskPayload.userId})...`);

  try {
    const ai = getGenAIClient();
    const convRef = db.collection('agent_conversations').doc(taskPayload.userId);
    const convSnap = await convRef.get();
    const convData = convSnap.exists ? convSnap.data() : {};

    const serverTimeZone = convData.timeZone || DEFAULT_TIMEZONE;
    const hasServerLimit = Number.isFinite(convData.dailyTokenLimit);
    const effectiveLimit = hasServerLimit
      ? sanitizeDailyLimit(convData.dailyTokenLimit)
      : sanitizeDailyLimit(taskPayload.dailyTokenLimit);

    const budgetState = evaluateBudgetStatus(
      { ...convData, dailyTokenLimit: effectiveLimit },
      serverTimeZone
    );
    const routeDecision = routeToGeminiModel(taskPayload, budgetState);

    let recentDocs = [];
    try {
      const historySnap = await db
        .collection('agent_history')
        .where('userId', '==', taskPayload.userId)
        .orderBy('createdAt', 'desc')
        .limit(CONTEXT_HISTORY_LIMIT + 1)
        .get();
      recentDocs = historySnap.docs.map((d) => ({ tempId: d.id, ...d.data() }));
    } catch (_histErr) {
      recentDocs = [];
    }

    const contents = buildSlidingWindowContents(
      recentDocs,
      { tempId, text: taskPayload.text },
      CONTEXT_HISTORY_LIMIT
    );

    const { stream, usedModel, isFallback, fallbackReason, attemptedModels } =
      await generateWithCascadeFallback(ai, routeDecision, contents);

    let accumulatedText = '';
    let promptTokens = 0;
    let outputTokens = 0;
    let hasUsageMetadata = false;
    let tokensEstimated = false;

    for await (const chunk of stream) {
      if (chunk.text) accumulatedText += chunk.text;
      if (
        chunk.usageMetadata &&
        (chunk.usageMetadata.promptTokenCount > 0 ||
          chunk.usageMetadata.candidatesTokenCount > 0)
      ) {
        hasUsageMetadata = true;
        promptTokens = chunk.usageMetadata.promptTokenCount ?? promptTokens;
        outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens;
      }
    }

    if (accumulatedText.trim().length === 0) {
      const emptyErr = new Error('empty_model_response');
      emptyErr.retryable = true;
      throw emptyErr;
    }

    if (!hasUsageMetadata || (promptTokens === 0 && outputTokens === 0)) {
      tokensEstimated = true;
      const fullInputText = contents
        .map((c) => (c.parts || []).map((p) => p.text || '').join(' '))
        .join(' ');
      promptTokens = Math.max(1, estimateTextTokens(fullInputText));
      outputTokens = Math.max(1, estimateTextTokens(accumulatedText));
    }

    const totalTokens = promptTokens + outputTokens;
    const costWeight = MODEL_COST_WEIGHTS[usedModel] ?? 1.0;
    const weightedTokens = Math.ceil(totalTokens * costWeight);

    await db.runTransaction(async (tx) => {
      const taskDoc = await tx.get(snapshot.ref);
      if (!taskDoc.exists || taskDoc.data()?.agentStatus === 'completed') return;

      const cSnap = await tx.get(convRef);
      const cData = cSnap.exists ? cSnap.data() : {};
      const isSameDay = cData.dailyTokenDate === budgetState.dateStr;

      const convUpdate = {
        dailyTokenDate: budgetState.dateStr,
        dailyTokensUsed: isSameDay
          ? FieldValue.increment(weightedTokens)
          : weightedTokens
      };

      if (!Number.isFinite(cData.dailyTokenLimit)) {
        convUpdate.dailyTokenLimit = effectiveLimit;
      }

      tx.set(convRef, convUpdate, { merge: true });

      tx.update(snapshot.ref, {
        agentStatus: 'completed',
        agentResponse: accumulatedText,
        completedAt: FieldValue.serverTimestamp(),
        telemetry: {
          usedModel,
          isFallback,
          fallbackReason,
          attemptedModels,
          score: routeDecision.telemetry.score,
          tier: routeDecision.telemetry.tier,
          budgetThrottled: routeDecision.telemetry.budgetThrottled,
          factors: routeDecision.telemetry.factors,
          costWeight,
          weightedTokens,
          tokensEstimated,
          tokens: { promptTokens, outputTokens, totalTokens }
        }
      });
    });

    console.log(
      `[Worker] ✓ Задача ${tempId} завершена | Модель: ${usedModel} | Токены: ${totalTokens} (взвеш.: ${weightedTokens})`
    );
  } catch (err) {
    console.error('[Agent] Failed for ' + tempId + ':', err);
    const retryable =
      err?.retryable !== undefined ? Boolean(err.retryable) : isRetryableModelError(err);
    await snapshot.ref
      .update({
        agentStatus: 'failed',
        errorReason: err.message || 'Unknown generation error',
        retryable,
        failedAt: FieldValue.serverTimestamp()
      })
      .catch((e) => console.warn('[Agent] mark-failed update error:', e.message));
  }
}

// 3. Подписка на задачи в коллекции agent_history
console.log('====================================================================');
console.log('[Worker] Локальный воркер Agent Offline Cluster v2.5.1 запущен');
console.log('[Worker] Ожидание задач в коллекции agent_history...');
console.log('====================================================================');

const unsubscribe = db
  .collection('agent_history')
  .where('agentStatus', 'in', ['pending', 'processing'])
  .onSnapshot(
    (querySnapshot) => {
      querySnapshot.docChanges().forEach((change) => {
        if (change.type === 'added' || change.type === 'modified') {
          handleHistoryDocument(change.doc);
        }
      });
    },
    (err) => {
      console.error('[Worker] Ошибка слушателя Firestore:', err);
    }
  );

// Периодическая проверка зависших processing-задач (stale lock recovery по контракту canAcquireLease)
const staleCheckTimer = setInterval(async () => {
  try {
    const stuckSnap = await db
      .collection('agent_history')
      .where('agentStatus', '==', 'processing')
      .get();
    stuckSnap.docs.forEach((doc) => {
      if (canAcquireLease(doc.data(), Date.now())) {
        console.log(`[Worker] ⟳ Перехват зависшей задачи (stale lease): ${doc.id}`);
        handleHistoryDocument(doc);
      }
    });
  } catch (_e) {
    // Игнорируем временные сетевые сбои при фоновом опросе
  }
}, 30_000);

process.on('SIGINT', () => {
  console.log('\n[Worker] Остановка воркера...');
  clearInterval(staleCheckTimer);
  unsubscribe();
  process.exit(0);
});