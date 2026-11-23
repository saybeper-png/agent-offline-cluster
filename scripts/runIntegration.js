import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODELS,
  MODEL_COST_WEIGHTS,
  FALLBACK_CHAIN,
  evaluateTaskComplexity,
  evaluateBudgetStatus,
  routeToGeminiModel,
  generateWithCascadeFallback,
  getLocalDateString,
  sanitizeDailyLimit,
  canAcquireLease,
  buildSlidingWindowContents,
  mergeServerAndOfflineMessages
} from '../functions/modelRouterV2.js';
import {
  estimateTextTokens,
  estimateAttachmentTokens,
  previewTaskExecution
} from '../src/utils/tokenEstimator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function runIntegrationSuite() {
  console.log('====================================================================');
  console.log('[Integration] Starting Agent Offline Cluster v2.5.1 Integration Suite');
  console.log('====================================================================');

  // 0. Verify valid JSON syntax of package.json and firebase.json
  const pkgJsonPath = path.resolve(__dirname, '../package.json');
  const fbJsonPath = path.resolve(__dirname, '../firebase.json');
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')), 'Invalid package.json');
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(fbJsonPath, 'utf8')), 'Invalid firebase.json');

  // 1. Verify shared/constants.js synchronization with functions/shared/constants.js
  const rootShared = path.resolve(__dirname, '../shared/constants.js');
  const funcShared = path.resolve(__dirname, '../functions/shared/constants.js');
  if (!fs.existsSync(funcShared)) {
    fs.mkdirSync(path.dirname(funcShared), { recursive: true });
    fs.cpSync(rootShared, funcShared);
  }
  const rootContent = fs.readFileSync(rootShared, 'utf8');
  const funcContent = fs.readFileSync(funcShared, 'utf8');
  assert.equal(
    rootContent,
    funcContent,
    'Shared constants mismatch between ./shared and ./functions/shared'
  );
  console.log('[Integration] PASS 1/8: JSON configs & shared constants synchronization verified.');

  // 2. Verify complexity evaluation -> routing -> cascade fallback on 503/429
  const complexPrompt =
    'function processQueue() {}\nError: DEADLOCK at Transaction.run (db.js:45:12)\n' +
    'Требуется рефакторинг архитектуры транзакций и защита от race condition. '.repeat(55);

  const todayMoscow = getLocalDateString('Europe/Moscow');
  const freshBudget = evaluateBudgetStatus(
    {
      dailyTokenDate: todayMoscow,
      dailyTokensUsed: 12000,
      dailyTokenLimit: 100000
    },
    'Europe/Moscow'
  );
  assert.equal(freshBudget.isExceeded, false);

  const routeDecision = routeToGeminiModel(
    { text: complexPrompt, preferredTier: 'auto' },
    freshBudget
  );
  assert.equal(routeDecision.model, MODELS.G4_CARBON);
  assert.equal(routeDecision.telemetry.tier, 'G4_MAX');

  const callOrder = [];
  const mockAiCascade = {
    models: {
      generateContentStream: async ({ model }) => {
        callOrder.push(model);
        if (model === MODELS.G4_CARBON) {
          const err = new Error('Service temporarily overloaded');
          err.status = 503;
          throw err;
        }
        return (async function* () {
          yield { text: 'Часть 1: Анализ блокировок. ' };
          yield {
            text: 'Часть 2: Решение через идемпотентные транзакции.',
            usageMetadata: { promptTokenCount: 450, candidatesTokenCount: 150 }
          };
        })();
      }
    }
  };

  const cascadeResult = await generateWithCascadeFallback(mockAiCascade, routeDecision, [
    { role: 'user', parts: [{ text: complexPrompt }] }
  ]);
  assert.equal(cascadeResult.usedModel, MODELS.G4_ARGON);
  assert.equal(cascadeResult.isFallback, true);
  assert.equal(cascadeResult.fallbackReason, 'Service temporarily overloaded');
  assert.deepEqual(cascadeResult.attemptedModels, [MODELS.G4_CARBON, MODELS.G4_ARGON]);

  let fullResponse = '';
  let promptTokens = 0;
  let outputTokens = 0;
  for await (const chunk of cascadeResult.stream) {
    if (chunk.text) fullResponse += chunk.text;
    if (chunk.usageMetadata) {
      promptTokens = chunk.usageMetadata.promptTokenCount;
      outputTokens = chunk.usageMetadata.candidatesTokenCount;
    }
  }
  assert.ok(fullResponse.includes('Решение через идемпотентные транзакции'));
  assert.equal(promptTokens + outputTokens, 600);
  console.log('[Integration] PASS 2/8: Router -> Cascade Fallback (503 -> G4_ARGON) & stream aggregation verified.');

  // 3. Verify non-retryable error (400 INVALID_ARGUMENT) aborts immediately without burning fallback chain
  let badRequestCalls = 0;
  const mockAiBadRequest = {
    models: {
      generateContentStream: async () => {
        badRequestCalls += 1;
        const err = new Error('Malformed content payload');
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
    }
  };
  await assert.rejects(
    () => generateWithCascadeFallback(mockAiBadRequest, routeDecision, []),
    (err) => err.retryable === false && err.message.includes('Malformed content payload')
  );
  assert.equal(badRequestCalls, 1, 'Cascade must abort on first non-retryable 4xx error');
  console.log('[Integration] PASS 3/8: Non-retryable 4xx immediate abort verified.');

  // 4. Verify budget exhaustion throttles to DIGEST_LITE even with manual user override
  const exhaustedBudget = evaluateBudgetStatus(
    {
      dailyTokenDate: todayMoscow,
      dailyTokensUsed: 100500,
      dailyTokenLimit: 100000
    },
    'Europe/Moscow'
  );
  assert.equal(exhaustedBudget.isExceeded, true);
  assert.equal(exhaustedBudget.remainingTokens, 0);

  const throttledDecision = routeToGeminiModel(
    { text: complexPrompt, preferredTier: 'g4_deep' },
    exhaustedBudget
  );
  assert.equal(throttledDecision.model, MODELS.DIGEST_LITE);
  assert.equal(throttledDecision.telemetry.budgetThrottled, true);
  assert.equal(throttledDecision.telemetry.tier, 'BUDGET_SAVER');
  console.log('[Integration] PASS 4/8: Hard budget cap override to DIGEST_LITE verified.');

  // 5. Verify client-side & server-side unified token estimator consistency
  const sampleText = 'Проверка расчёта резерва токенов размышления для модели Carbon';
  const preview = previewTaskExecution({
    text: sampleText,
    attachments: [{ name: 'diagram.png', size: 204800, mimeType: 'image/png' }],
    dailyLimit: 50000,
    todayUsedTokens: 15000,
    model: MODELS.G4_CARBON
  });
  const expectedTextTokens = estimateTextTokens(sampleText);
  const expectedAttachmentTokens = estimateAttachmentTokens({
    name: 'diagram.png',
    size: 204800,
    mimeType: 'image/png'
  });
  assert.equal(expectedAttachmentTokens, 300);
  assert.equal(preview.promptTokens, expectedTextTokens + 300);
  assert.equal(preview.estimatedTotalTurnTokens, preview.promptTokens + 400 + 3500);
  assert.equal(
    preview.estimatedWeightedTokens,
    Math.ceil(preview.estimatedTotalTurnTokens * MODEL_COST_WEIGHTS[MODELS.G4_CARBON])
  );
  assert.equal(preview.willExceedBudget, true);
  console.log('[Integration] PASS 5/8: Unified client-server token estimator & weighted budget parity verified.');

  // 6. Verify real canAcquireLease function with Firestore Timestamp contract (.toMillis())
  const t0 = Date.now();
  let taskDoc = {
    userId: 'user_int_1',
    text: 'Тестовая задача',
    agentStatus: 'pending'
  };

  assert.equal(canAcquireLease(taskDoc, t0), true, 'First worker must acquire lease on pending doc');
  taskDoc = {
    ...taskDoc,
    agentStatus: 'processing',
    processingStartedAt: { toMillis: () => t0 }
  };

  assert.equal(
    canAcquireLease(taskDoc, t0 + 5000),
    false,
    'Concurrent worker must be blocked by active Firestore Timestamp lease'
  );
  assert.equal(
    canAcquireLease(taskDoc, t0 + 560000),
    true,
    'Stale lease (>550s) must allow recovery worker to re-acquire'
  );
  assert.equal(
    canAcquireLease({ ...taskDoc, agentStatus: 'completed' }, t0 + 600000),
    false,
    'Completed task must never re-acquire lease'
  );
  assert.equal(canAcquireLease(undefined, t0), false, 'Deleted/undefined doc must return false');
  assert.ok(FALLBACK_CHAIN.length >= 5);
  console.log('[Integration] PASS 6/8: Real canAcquireLease() with Firestore Timestamp contract verified.');

  // 7. Verify sliding window multi-turn context builder
  const mockRecentDocs = [
    { tempId: 'turn_2', agentStatus: 'completed', text: 'Второй вопрос', agentResponse: 'Второй ответ' },
    { tempId: 'turn_1', agentStatus: 'completed', text: 'Первый вопрос', agentResponse: 'Первый ответ' }
  ];
  const contents = buildSlidingWindowContents(mockRecentDocs, { tempId: 'turn_3', text: 'Третий вопрос' }, 4);
  assert.equal(contents.length, 5);
  assert.equal(contents[0].parts[0].text, 'Первый вопрос');
  assert.equal(contents[1].parts[0].text, 'Первый ответ');
  assert.equal(contents[4].parts[0].text, 'Третий вопрос');
  console.log('[Integration] PASS 7/8: Multi-turn sliding window context builder verified.');

  // 8. Verify deduplicated merge of Firestore onSnapshot docs and unsynced offline_queue items
  const serverSnapshotDocs = [
    { tempId: 'msg_1', text: 'Первое', agentStatus: 'completed', createdAt: 1000 },
    { tempId: 'msg_2', text: 'Второе', agentStatus: 'processing', createdAt: 2000 }
  ];
  const unsyncedOfflineQueue = [
    { tempId: 'msg_2', text: 'Второе (локальная копия)', agentStatus: 'pending', createdAt: 2000 },
    { tempId: 'msg_3', text: 'Третье (ещё в офлайне)', agentStatus: 'pending', createdAt: 3000 }
  ];
  const mergedList = mergeServerAndOfflineMessages(serverSnapshotDocs, unsyncedOfflineQueue);
  assert.equal(mergedList.length, 3);
  assert.equal(mergedList[1].agentStatus, 'processing', 'Server status must win on duplicate tempId');
  assert.equal(mergedList[1].offlinePending, false);
  assert.equal(mergedList[2].tempId, 'msg_3', 'Unsynced offline item must remain visible');
  assert.equal(mergedList[2].offlinePending, true);
  console.log('[Integration] PASS 8/8: Deduplicated server + offline_queue merge verified.');

  console.log('====================================================================');
  console.log('[Integration] ALL 8 INTEGRATION CHECKS PASSED SUCCESSFULLY');
  console.log('====================================================================');
}

runIntegrationSuite().catch((err) => {
  console.error('[Integration] FAILED:', err);
  process.exit(1);
});
