import {
  MODELS,
  MODEL_COST_WEIGHTS,
  FALLBACK_CHAIN,
  DEFAULT_TIMEZONE,
  DEFAULT_DAILY_TOKEN_LIMIT,
  MIN_DAILY_TOKEN_LIMIT,
  MAX_DAILY_TOKEN_LIMIT,
  LEASE_TIMEOUT_MS,
  CONTEXT_HISTORY_LIMIT,
  estimateTextTokens,
  mergeServerAndOfflineMessages
} from './shared/constants.js';

export * from './shared/constants.js';

// Zero-Backtick & Zero-Backslash Regex Architecture:
// Uses String.fromCharCode(96) for code fences and explicit character classes
// so chat/markdown paste parsers can never strip backticks or escape slashes.
const FENCE = String.fromCharCode(96).repeat(3);

export const CODE_KEYWORD_REGEX = new RegExp(
  '(?<![a-zA-Z0-9_])(function|const|class|import|export|def|interface|struct)(?![a-zA-Z0-9_])|[ ]=>[ ]',
  'i'
);

export function hasCodeFenceOrKeyword(text = '') {
  if (typeof text !== 'string' || !text) return false;
  const firstFence = text.indexOf(FENCE);
  if (firstFence !== -1 && text.indexOf(FENCE, firstFence + 3) !== -1) {
    return true;
  }
  return CODE_KEYWORD_REGEX.test(text);
}

// Backward-compatible RegExp-like object for unit/integration suites inspecting .test()
export const CODE_FENCE_OR_KEYWORD_REGEX = {
  test: (text) => hasCodeFenceOrKeyword(text)
};

export const STACKTRACE_REGEX = new RegExp(
  '(Error:|Exception:|at[ ]+[a-zA-Z0-9_.$]+[ ]*[(]|Traceback [(]most recent call last[)])',
  'i'
);

export const COMPLEX_DOMAIN_REGEX = new RegExp(
  '(?<![a-zA-Zа-яА-ЯёЁ0-9_])(архитектур|оптимиз|рефакторинг|транзакц|инвариант|deadlock|race condition|idempoten|architecture|refactor|concurrency)',
  'i'
);

const STATUS_MAP = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  RESOURCE_EXHAUSTED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504
};

export function getLocalDateString(timeZone = DEFAULT_TIMEZONE) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
  } catch (_e) {
    return new Date().toISOString().slice(0, 10);
  }
}

export function sanitizeDailyLimit(rawLimit) {
  if (!Number.isFinite(rawLimit)) return DEFAULT_DAILY_TOKEN_LIMIT;
  return Math.min(MAX_DAILY_TOKEN_LIMIT, Math.max(MIN_DAILY_TOKEN_LIMIT, Math.trunc(rawLimit)));
}

export function canAcquireLease(data, nowMs = Date.now(), leaseMs = LEASE_TIMEOUT_MS) {
  if (!data || ['completed', 'failed', 'cancelled'].includes(data.agentStatus)) return false;
  if (data.agentStatus === 'processing') {
    const startedMs = data.processingStartedAt?.toMillis?.() ?? 0;
    if (nowMs - startedMs <= leaseMs) return false;
  }
  return true;
}

export function buildSlidingWindowContents(recentDocs = [], currentTask = {}, maxHistory = CONTEXT_HISTORY_LIMIT) {
  const historyTurns = [];
  const validPrior = Array.isArray(recentDocs)
    ? recentDocs
        .filter(
          (d) =>
            d &&
            d.tempId !== currentTask.tempId &&
            d.agentStatus === 'completed' &&
            typeof d.text === 'string' &&
            typeof d.agentResponse === 'string' &&
            d.agentResponse.trim().length > 0
        )
        .slice(0, maxHistory)
        .reverse()
    : [];

  for (const item of validPrior) {
    historyTurns.push({ role: 'user', parts: [{ text: item.text }] });
    historyTurns.push({ role: 'model', parts: [{ text: item.agentResponse }] });
  }

  const currentParts = [{ text: String(currentTask.text || '') }];
  if (currentTask.inlineImage && currentTask.inlineImage.data && currentTask.inlineImage.mimeType) {
    currentParts.push({ inlineData: { mimeType: currentTask.inlineImage.mimeType, data: currentTask.inlineImage.data } });
  }
  if (currentTask.inlineAudio && currentTask.inlineAudio.data && currentTask.inlineAudio.mimeType) {
    const cleanMime = String(currentTask.inlineAudio.mimeType).split(';')[0].trim();
    currentParts.push({ inlineData: { mimeType: cleanMime, data: currentTask.inlineAudio.data } });
  }
  historyTurns.push({ role: 'user', parts: currentParts });
  return historyTurns;
}

export function evaluateBudgetStatus(convData = {}, serverTimeZone = DEFAULT_TIMEZONE) {
  const localDateStr = getLocalDateString(serverTimeZone);
  const limit = sanitizeDailyLimit(convData?.dailyTokenLimit);
  const isSameDay = convData?.dailyTokenDate === localDateStr;
  const used = isSameDay && Number.isFinite(convData?.dailyTokensUsed) ? convData.dailyTokensUsed : 0;
  return {
    dateStr: localDateStr,
    usedTokens: used,
    dailyLimit: limit,
    remainingTokens: Math.max(0, limit - used),
    isExceeded: used >= limit
  };
}

export function evaluateTaskComplexity(taskPayload = {}) {
  let score = 0;
  const factors = [];
  const text = typeof taskPayload.text === 'string' ? taskPayload.text : '';

  if (text.length > 500) {
    score += 10;
    factors.push('medium_prompt');
  }
  if (text.length > 3000) {
    score += 15;
    factors.push('long_prompt');
  }
  if (text.length > 6000) {
    score += 10;
    factors.push('xl_prompt');
  }
  if (text.length > 12000) {
    score += 15;
    factors.push('very_long_prompt');
  }
  if (hasCodeFenceOrKeyword(text)) {
    score += 25;
    factors.push('code_or_stacktrace');
  }
  if (STACKTRACE_REGEX.test(text)) {
    score += 15;
    factors.push('stacktrace');
  }
  const questionCount = text.split('?').length - 1;
  if (questionCount >= 3 || COMPLEX_DOMAIN_REGEX.test(text)) {
    score += 15;
    factors.push('complex_domain');
  }
  if ((Array.isArray(taskPayload.attachments) && taskPayload.attachments.length > 0) || Boolean(taskPayload.inlineImage?.data) || Boolean(taskPayload.inlineAudio?.data)) {
    score += 20;
    factors.push('multimodal');
  }
  if (Array.isArray(taskPayload.tools) && taskPayload.tools.length > 0) {
    score += 15;
    factors.push('tool_use');
  }

  return { score: Math.min(score, 100), factors };
}

export function getModelGenerationConfig(model) {
  switch (model) {
    case MODELS.G4_CARBON:
      return { temperature: 0.2, maxOutputTokens: 32768 };
    case MODELS.G4_ARGON:
      return { temperature: 0.2, maxOutputTokens: 32768 };
    case MODELS.G3_PRO_RESEARCH:
      return { temperature: 0.1, maxOutputTokens: 32768 };
    case MODELS.G4_HYDROGEN:
      return { temperature: 0.3, maxOutputTokens: 16384 };
    case MODELS.DIGEST_LITE:
      return { temperature: 0.4, maxOutputTokens: 4096 };
    case MODELS.G3_FLASH:
    default:
      return { temperature: 0.5, maxOutputTokens: 8192 };
  }
}

export function routeToGeminiModel(taskPayload = {}, budgetState = null) {
  const { score, factors } = evaluateTaskComplexity(taskPayload);

  if (budgetState?.isExceeded) {
    return {
      model: MODELS.DIGEST_LITE,
      generationConfig: getModelGenerationConfig(MODELS.DIGEST_LITE),
      telemetry: { score, tier: 'BUDGET_SAVER', budgetThrottled: true, factors }
    };
  }

  const preferredTier = taskPayload?.preferredTier || 'auto';

  if (['g4_deep', 'deep'].includes(preferredTier)) {
    return {
      model: MODELS.G4_ARGON,
      generationConfig: getModelGenerationConfig(MODELS.G4_ARGON),
      telemetry: { score, tier: 'MANUAL_G4', budgetThrottled: false, factors: [...factors, 'user_override'] }
    };
  }
  if (['g3_research', 'research'].includes(preferredTier)) {
    return {
      model: MODELS.G3_PRO_RESEARCH,
      generationConfig: getModelGenerationConfig(MODELS.G3_PRO_RESEARCH),
      telemetry: { score, tier: 'MANUAL_G3_RESEARCH', budgetThrottled: false, factors: [...factors, 'user_override'] }
    };
  }
  if (['g3_fast', 'fast'].includes(preferredTier)) {
    return {
      model: MODELS.G3_FLASH,
      generationConfig: getModelGenerationConfig(MODELS.G3_FLASH),
      telemetry: { score, tier: 'MANUAL_G3_FAST', budgetThrottled: false, factors: [...factors, 'user_override'] }
    };
  }

  if (score >= 70) {
    return {
      model: MODELS.G4_CARBON,
      generationConfig: getModelGenerationConfig(MODELS.G4_CARBON),
      telemetry: { score, tier: 'G4_MAX', budgetThrottled: false, factors }
    };
  }
  if (score >= 40) {
    return {
      model: MODELS.G3_PRO_RESEARCH,
      generationConfig: getModelGenerationConfig(MODELS.G3_PRO_RESEARCH),
      telemetry: { score, tier: 'G3_PRO_ANALYTICS', budgetThrottled: false, factors }
    };
  }
  return {
    model: MODELS.G3_FLASH,
    generationConfig: getModelGenerationConfig(MODELS.G3_FLASH),
    telemetry: { score, tier: 'G3_BASE', budgetThrottled: false, factors }
  };
}

export function isRetryableModelError(err) {
  const raw = err?.status ?? err?.code ?? err?.response?.status;
  const status = typeof raw === 'number' ? raw : STATUS_MAP[raw];
  return status == null || status >= 500 || status === 429;
}

export async function generateWithCascadeFallback(ai, routeDecision, contents, systemInstruction = '', maxOutputCap = Infinity) {
  const attemptedModels = [];
  let lastError = null;

  const startIndex = FALLBACK_CHAIN.indexOf(routeDecision.model);
  const chainToTry =
    startIndex >= 0 ? FALLBACK_CHAIN.slice(startIndex) : [routeDecision.model, ...FALLBACK_CHAIN];

  for (const model of chainToTry) {
    attemptedModels.push(model);
    try {
      const modelConfig = getModelGenerationConfig(model);
      const baseConfig = { ...modelConfig, maxOutputTokens: Math.min(modelConfig.maxOutputTokens, maxOutputCap) };
      const config = systemInstruction && systemInstruction.trim() ? { ...baseConfig, systemInstruction: systemInstruction.trim() } : baseConfig;
      const searchEnabled = String(process.env.ENABLE_GOOGLE_SEARCH || 'true').toLowerCase() !== 'false';
      const lastTurn = Array.isArray(contents) ? contents[contents.length - 1] : null;
      const promptText = (lastTurn?.parts || []).map((pt) => pt.text || '').join(' ');
      const needsLiveWeb = /(курс|доллар|евро|рубл|новост|погод|сегодня|сейчас|актуальн|цена|котировк|найди|поищ|2026|2027|cbr|moex|bitcoin|btc|usd|eur)/i.test(promptText);
      const useSearch = searchEnabled && needsLiveWeb;
      const reqConfig = useSearch ? { ...config, tools: [{ googleSearch: {} }] } : config;
      let stream;
      try {
        stream = await ai.models.generateContentStream({ model, config: reqConfig, contents });
      } catch (toolErr) {
        const msg = String(toolErr?.message || '');
        if (useSearch && (toolErr?.status === 429 || /tool|search|grounding|429|RESOURCE_EXHAUSTED|quota/i.test(msg))) {
          console.warn('[Search] Fallback without googleSearch on ' + model + ': ' + msg.slice(0, 120));
          stream = await ai.models.generateContentStream({ model, config, contents });
        } else {
          throw toolErr;
        }
      }
      return {
        stream,
        usedModel: model,
        isFallback: model !== routeDecision.model,
        fallbackReason: lastError ? lastError.message : null,
        attemptedModels
      };
    } catch (err) {
      const retryable = isRetryableModelError(err);
      if (!retryable) {
        err.retryable = false;
        console.error('[Cascade] Non-retryable error on ' + model + ': ' + err.message);
        throw err;
      }
      console.warn('[Cascade] Retryable error on ' + model + ': ' + err.message);
      err.retryable = true;
      lastError = err;
    }
  }
  const finalErr = new Error('Cascade exhausted. Last error: ' + (lastError ? lastError.message : 'unknown'));
  finalErr.retryable = true;
  throw finalErr;
}
export { PYTHON_NET_MODES, PYTHON_FULL_NET_TTL_MS, DEFAULT_PYTHON_ALLOWED_DOMAINS, sanitizeDomainList, resolveEffectivePythonNetConfig, MAX_SHARED_FILES, sanitizeSharedFileList } from './shared/constants.js';
