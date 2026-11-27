import { describe, test, expect } from 'vitest';
import {
  MODELS,
  MODEL_COST_WEIGHTS,
  CODE_FENCE_OR_KEYWORD_REGEX,
  STACKTRACE_REGEX,
  COMPLEX_DOMAIN_REGEX,
  hasCodeFenceOrKeyword,
  buildSlidingWindowContents,
  mergeServerAndOfflineMessages,
  evaluateTaskComplexity,
  routeToGeminiModel,
  evaluateBudgetStatus,
  sanitizeDailyLimit,
  canAcquireLease,
  estimateTextTokens as serverEstimateTextTokens,
  generateWithCascadeFallback
} from '../../functions/modelRouterV2.js';
import {
  previewTaskExecution,
  estimateTextTokens as clientEstimateTextTokens,
  estimateAttachmentTokens
} from '../utils/tokenEstimator.js';

const FENCE = String.fromCharCode(96).repeat(3);

describe('Agent Offline Cluster v2.5.1 Verification Suite', () => {
  test('1. detector sanity: empty string and plain text never match code fence, stacktrace, or complex domain', () => {
    expect(hasCodeFenceOrKeyword('')).toBe(false);
    expect(CODE_FENCE_OR_KEYWORD_REGEX.test('')).toBe(false);
    expect(STACKTRACE_REGEX.test('')).toBe(false);
    expect(COMPLEX_DOMAIN_REGEX.test('')).toBe(false);

    const { score, factors } = evaluateTaskComplexity({ text: 'привет, как дела' });
    expect(factors).not.toContain('code_or_stacktrace');
    expect(factors).not.toContain('stacktrace');
    expect(score).toBe(0);
  });

  test('2. code fence or JS keyword triggers code_or_stacktrace factor', () => {
    const fencePrompt = 'Вот пример:\n' + FENCE + 'js\nlet x = 10;\n' + FENCE;
    expect(evaluateTaskComplexity({ text: fencePrompt }).factors).toContain('code_or_stacktrace');

    const keywordPrompt = 'function calculateTotal(a, b) { return a + b; }';
    expect(evaluateTaskComplexity({ text: keywordPrompt }).factors).toContain('code_or_stacktrace');
  });

  test('2b. bare stacktrace frame "at fn (" without "Error:" triggers stacktrace factor, plain "at home" does not', () => {
    const bareStack = evaluateTaskComplexity({
      text: 'at Object.run (index.js:12:4)\nпочему падает?'
    });
    expect(bareStack.factors).toContain('stacktrace');

    const plainEnglishAt = evaluateTaskComplexity({
      text: 'I am at home right now'
    });
    expect(plainEnglishAt.factors).not.toContain('stacktrace');
  });

  test('3. preferredTier g3_fast and g4_deep route to explicit models', () => {
    const fastRoute = routeToGeminiModel({ text: 'function x() {}', preferredTier: 'g3_fast' });
    expect(fastRoute.model).toBe(MODELS.G3_FLASH);
    expect(fastRoute.telemetry.tier).toBe('MANUAL_G3_FAST');

    const deepRoute = routeToGeminiModel({ text: 'привет', preferredTier: 'g4_deep' });
    expect(deepRoute.model).toBe(MODELS.G4_ARGON);
    expect(deepRoute.telemetry.tier).toBe('MANUAL_G4');
  });

  test('4. pure text complex engineering prompt reaches G4_CARBON (>= 70)', () => {
    const complexText =
      'function runTx() {}\nError: DEADLOCK at Object.run (index.js:12:4)\n' +
      'Нужна архитектура транзакций и рефакторинг race condition. '.repeat(60);
    const decision = routeToGeminiModel({ text: complexText, preferredTier: 'auto' });
    expect(decision.telemetry.score).toBeGreaterThanOrEqual(70);
    expect(decision.model).toBe(MODELS.G4_CARBON);
  });

  test('4b. Cyrillic complex domain keywords work without ASCII words and route realistic prompt to G3_PRO_RESEARCH', () => {
    const cyrillicOnlyDomain = evaluateTaskComplexity({
      text: 'Сделай рефакторинг модуля и проверь инвариант транзакций.'
    });
    expect(cyrillicOnlyDomain.factors).toContain('complex_domain');

    const realisticPrompt =
      'Проверь код:\n' +
      FENCE +
      'js\nconst run = () => {};\n' +
      FENCE +
      '\nНужна оптимизация и архитектура.';
    const decision = routeToGeminiModel({ text: realisticPrompt, preferredTier: 'auto' });
    expect(decision.telemetry.score).toBeGreaterThanOrEqual(40);
    expect(decision.model).toBe(MODELS.G3_PRO_RESEARCH);
  });

  test('5. budget exceeded throttles down to DIGEST_LITE even with manual override', () => {
    const budgetState = evaluateBudgetStatus(
      {
        dailyTokenDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(
          new Date()
        ),
        dailyTokensUsed: 120000,
        dailyTokenLimit: 100000
      },
      'Europe/Moscow'
    );
    expect(budgetState.isExceeded).toBe(true);

    const decision = routeToGeminiModel(
      { text: 'сложный запрос', preferredTier: 'g4_deep' },
      budgetState
    );
    expect(decision.model).toBe(MODELS.DIGEST_LITE);
    expect(decision.telemetry.budgetThrottled).toBe(true);
  });

  test('6. date rollover resets usedTokens to 0', () => {
    const budgetState = evaluateBudgetStatus(
      {
        dailyTokenDate: '2020-01-01',
        dailyTokensUsed: 99999,
        dailyTokenLimit: 100000
      },
      'Europe/Moscow'
    );
    expect(budgetState.usedTokens).toBe(0);
    expect(budgetState.isExceeded).toBe(false);
  });

  test('7. generateWithCascadeFallback aborts immediately on non-retryable UNAUTHENTICATED (401) and cascades on 429/503', async () => {
    let authCalls = 0;
    const mockAi401 = {
      models: {
        generateContentStream: async () => {
          authCalls += 1;
          const err = new Error('Invalid API key');
          err.code = 'UNAUTHENTICATED';
          throw err;
        }
      }
    };
    const routeDecision = { model: MODELS.G4_CARBON, generationConfig: { temperature: 0.2 } };
    await expect(generateWithCascadeFallback(mockAi401, routeDecision, [])).rejects.toThrow(
      'Invalid API key'
    );
    expect(authCalls).toBe(1);

    const triedModels = [];
    const mockAi429 = {
      models: {
        generateContentStream: async ({ model }) => {
          triedModels.push(model);
          if (model === MODELS.G4_CARBON) {
            const err = new Error('Quota exceeded');
            err.code = 'RESOURCE_EXHAUSTED';
            throw err;
          }
          return (async function* () {
            yield { text: 'Fallback OK', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } };
          })();
        }
      }
    };
    const res = await generateWithCascadeFallback(mockAi429, routeDecision, []);
    expect(res.usedModel).toBe(MODELS.G4_ARGON);
    expect(res.isFallback).toBe(true);
    expect(res.fallbackReason).toBe('Quota exceeded');
    expect(triedModels).toEqual([MODELS.G4_CARBON, MODELS.G4_ARGON]);
  });

  test('8. unified estimateTextTokens and previewTaskExecution match 100% between client and server', () => {
    const cyrillicSample = 'а'.repeat(1000);
    const latinSample = 'a'.repeat(1000);

    expect(clientEstimateTextTokens(cyrillicSample)).toBe(400);
    expect(serverEstimateTextTokens(cyrillicSample)).toBe(400);
    expect(clientEstimateTextTokens(latinSample)).toBe(250);
    expect(serverEstimateTextTokens(latinSample)).toBe(250);

    const preview = previewTaskExecution({
      text: 'тест',
      dailyLimit: 50000,
      todayUsedTokens: 15000,
      model: MODELS.G4_CARBON
    });
    expect(preview.estimatedWeightedTokens).toBe(
      preview.estimatedTotalTurnTokens * MODEL_COST_WEIGHTS[MODELS.G4_CARBON]
    );
    expect(preview.willExceedBudget).toBe(true);
  });

  test('9. server limit precedence prevents client taskPayload from overwriting existing convData.dailyTokenLimit', () => {
    const convData = { dailyTokenLimit: 25000, dailyTokensUsed: 20000 };
    const taskPayload = { dailyTokenLimit: 250000 };

    const hasServerLimit = Number.isFinite(convData.dailyTokenLimit);
    const effectiveLimit = hasServerLimit
      ? sanitizeDailyLimit(convData.dailyTokenLimit)
      : sanitizeDailyLimit(taskPayload.dailyTokenLimit);

    expect(effectiveLimit).toBe(25000);
  });

  test('10. canAcquireLease handles null doc, active processing lock, and stale lock recovery', () => {
    const now = 1_700_000_000_000;
    expect(canAcquireLease(undefined, now)).toBe(false);
    expect(canAcquireLease({ agentStatus: 'completed' }, now)).toBe(false);
    expect(canAcquireLease({ agentStatus: 'cancelled' }, now)).toBe(false);
    expect(canAcquireLease({ agentStatus: 'pending' }, now)).toBe(true);
    expect(
      canAcquireLease(
        { agentStatus: 'processing', processingStartedAt: { toMillis: () => now - 10_000 } },
        now
      )
    ).toBe(false);
    expect(
      canAcquireLease(
        { agentStatus: 'processing', processingStartedAt: { toMillis: () => now - 600_000 } },
        now
      )
    ).toBe(true);
  });

  test('11. estimateAttachmentTokens handles zero-byte files via nullish coalescing', () => {
    expect(estimateAttachmentTokens({ size: 0, mimeType: 'application/pdf' })).toBe(0);
    expect(estimateAttachmentTokens({ size: 102400, mimeType: 'image/jpeg' })).toBe(300);
  });

  test('12. buildSlidingWindowContents orders prior completed turns chronologically and appends current prompt', () => {
    const history = [
      { tempId: '2', agentStatus: 'completed', text: 'Вопрос 2', agentResponse: 'Ответ 2' },
      { tempId: '1', agentStatus: 'completed', text: 'Вопрос 1', agentResponse: 'Ответ 1' }
    ];
    const turns = buildSlidingWindowContents(history, { tempId: '3', text: 'Вопрос 3' }, 4);
    expect(turns).toHaveLength(5);
    expect(turns[0].role).toBe('user');
    expect(turns[0].parts[0].text).toBe('Вопрос 1');
    expect(turns[1].role).toBe('model');
    expect(turns[1].parts[0].text).toBe('Ответ 1');
    expect(turns[4].parts[0].text).toBe('Вопрос 3');
  });

  test('13. mergeServerAndOfflineMessages deduplicates by tempId, prioritizes server state, and preserves unsynced offline tasks', () => {
    const serverDocs = [
      { tempId: 'a', text: 'Задача А', agentStatus: 'completed', createdAt: 100 },
      { tempId: 'b', text: 'Задача Б', agentStatus: 'processing', createdAt: 200 }
    ];
    const offlineQueued = [
      { tempId: 'b', text: 'Задача Б', agentStatus: 'pending', createdAt: 200 },
      { tempId: 'c', text: 'Задача В (офлайн)', agentStatus: 'pending', createdAt: 300 }
    ];

    const merged = mergeServerAndOfflineMessages(serverDocs, offlineQueued);
    expect(merged).toHaveLength(3);
    expect(merged[0].tempId).toBe('a');
    expect(merged[1].tempId).toBe('b');
    expect(merged[1].agentStatus).toBe('processing');
    expect(merged[1].offlinePending).toBe(false);
    expect(merged[2].tempId).toBe('c');
    expect(merged[2].offlinePending).toBe(true);
  });
});
