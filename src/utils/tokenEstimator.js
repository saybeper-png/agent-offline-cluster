import {
  MODELS,
  THINKING_RESERVE_BY_MODEL,
  MODEL_COST_WEIGHTS,
  estimateTextTokens,
  mergeServerAndOfflineMessages
} from '../../shared/constants.js';

export {
  MODELS,
  THINKING_RESERVE_BY_MODEL,
  MODEL_COST_WEIGHTS,
  estimateTextTokens,
  mergeServerAndOfflineMessages
};

export function estimateAttachmentTokens(attachment = {}) {
  const size = attachment.size ?? 5242880;
  if (size <= 0) return 0;
  return attachment.mimeType?.startsWith('image/') ? 300 : Math.ceil(size / 3.5);
}

export function resolvePreviewModel(preferredTier = 'auto') {
  if (preferredTier === 'g4_deep' || preferredTier === 'deep') return MODELS.G4_ARGON;
  if (preferredTier === 'g3_research' || preferredTier === 'research') return MODELS.G3_PRO_RESEARCH;
  return MODELS.G3_FLASH;
}

export function previewTaskExecution({
  text = '',
  attachments = [],
  dailyLimit = 100000,
  todayUsedTokens = 0,
  model = MODELS.G3_FLASH
} = {}) {
  const reserve = THINKING_RESERVE_BY_MODEL[model] ?? 0;
  const promptTokens =
    estimateTextTokens(text) +
    attachments.reduce((sum, a) => sum + estimateAttachmentTokens(a), 0);

  const estimatedTotalTurnTokens = promptTokens + 400 + reserve;
  const costWeight = MODEL_COST_WEIGHTS[model] ?? 1.0;
  const estimatedWeightedTokens = Math.ceil(estimatedTotalTurnTokens * costWeight);

  return {
    promptTokens,
    estimatedTotalTurnTokens,
    estimatedWeightedTokens,
    weightedTokens: estimatedWeightedTokens,
    willExceedBudget: todayUsedTokens + estimatedWeightedTokens > dailyLimit
  };
}
