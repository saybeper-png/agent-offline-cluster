import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { GoogleGenAI } from '@google/genai';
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
} from './modelRouterV2.js';

initializeApp();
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

export const setUserTimeZone = onCall({ region: 'europe-west1' }, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'Authentication is required');
  }
  const timeZone = request.data?.timeZone;
  if (typeof timeZone !== 'string' || !Intl.supportedValuesOf('timeZone').includes(timeZone)) {
    throw new HttpsError('invalid-argument', 'Invalid IANA timeZone');
  }

  const convRef = db.collection('agent_conversations').doc(request.auth.uid);
  let storedTimeZone = timeZone;
  let updated = false;

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(convRef);
    if (snap.exists && snap.data()?.timeZone) {
      storedTimeZone = snap.data().timeZone;
      updated = false;
      return;
    }
    storedTimeZone = timeZone;
    updated = true;
    tx.set(convRef, { timeZone, createdAt: FieldValue.serverTimestamp() }, { merge: true });
  });

  return { ok: true, timeZone: storedTimeZone, updated };
});

export const processAgentHistoryItem = onDocumentWritten(
  {
    document: 'agent_history/{tempId}',
    region: 'europe-west1',
    timeoutSeconds: 540,
    memory: '1GiB',
    retry: false,
    secrets: ['GEMINI_API_KEY']
  },
  async (event) => {
    const snapshot = event.data?.after;
    if (!snapshot || !snapshot.exists) return null;
    const taskPayload = snapshot.data();
    const tempId = event.params.tempId;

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
);
