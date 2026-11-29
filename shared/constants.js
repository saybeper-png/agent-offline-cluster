export const MODELS = {
  DIGEST_LITE: 'gemini-3.5-flash-lite',
  G3_FLASH: 'gemini-3.8-flash',
  G3_PRO_RESEARCH: 'gemini-3.1-pro-preview',
  G4_HYDROGEN: 'gemini-4-hydrogen',
  G4_ARGON: 'gemini-4-argon',
  G4_CARBON: 'gemini-4-carbon'
};

export const MODEL_COST_WEIGHTS = {
  [MODELS.DIGEST_LITE]: 0.3,
  [MODELS.G3_FLASH]: 1.0,
  [MODELS.G4_HYDROGEN]: 2.2,
  [MODELS.G3_PRO_RESEARCH]: 3.5,
  [MODELS.G4_ARGON]: 5.0,
  [MODELS.G4_CARBON]: 10.0
};

export const THINKING_RESERVE_BY_MODEL = {
  [MODELS.DIGEST_LITE]: 0,
  [MODELS.G3_FLASH]: 0,
  [MODELS.G3_PRO_RESEARCH]: 0,
  [MODELS.G4_HYDROGEN]: 600,
  [MODELS.G4_ARGON]: 1800,
  [MODELS.G4_CARBON]: 3500
};

export const ALLOWED_PREFERRED_TIERS = [
  'auto',
  'g3_fast',
  'g3_research',
  'g4_deep',
  'fast',
  'research',
  'deep'
];

export const DEFAULT_TIMEZONE = 'Europe/Moscow';
export const DEFAULT_DAILY_TOKEN_LIMIT = 100000;
export const MIN_DAILY_TOKEN_LIMIT = 5000;
export const MAX_DAILY_TOKEN_LIMIT = 250000;
export const DEFAULT_TEAM_DAILY_LIMIT = 500000;
export const MAX_TEAM_DAILY_LIMIT = 10000000;
export const LEASE_TIMEOUT_MS = 550000;
export const CONTEXT_HISTORY_LIMIT = 6;
// Сколько задач одного пользователя могут одновременно ждать/обрабатываться, прежде чем
// новые будут отклонены как burst — до того, как они успеют захватить lease у воркера.
export const MAX_OPEN_TASKS_PER_USER = 8;

export const FALLBACK_CHAIN = [
  MODELS.G4_CARBON,
  MODELS.G4_ARGON,
  MODELS.G4_HYDROGEN,
  MODELS.G3_PRO_RESEARCH,
  MODELS.G3_FLASH,
  MODELS.DIGEST_LITE
];

const CYRILLIC_PATTERN = /[\u0410-\u044F\u0401\u0451]/;

export function estimateTextTokens(text = '') {
  if (!text || typeof text !== 'string') return 0;
  const isCyrillic = CYRILLIC_PATTERN.test(text);
  return Math.max(1, Math.ceil(text.length / (isCyrillic ? 2.5 : 4.0)));
}

export function mergeServerAndOfflineMessages(serverDocs = [], offlineQueued = []) {
  const byId = new Map();
  if (Array.isArray(serverDocs)) {
    for (const docItem of serverDocs) {
      if (docItem && docItem.tempId) {
        byId.set(docItem.tempId, { ...docItem, offlinePending: false });
      }
    }
  }
  if (Array.isArray(offlineQueued)) {
    for (const queuedItem of offlineQueued) {
      if (queuedItem && queuedItem.tempId && !byId.has(queuedItem.tempId)) {
        byId.set(queuedItem.tempId, { ...queuedItem, offlinePending: true });
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function sanitizeTeamLimit(value) {
  if (!Number.isFinite(value)) return DEFAULT_TEAM_DAILY_LIMIT;
  return Math.min(MAX_TEAM_DAILY_LIMIT, Math.max(MIN_DAILY_TOKEN_LIMIT, Math.round(value)));
}

// Настройки команды (team_config/main). Сутки для всех лимитов считаются в часовом поясе команды.
export function readTeamConfig(data = {}) {
  let timeZone = DEFAULT_TIMEZONE;
  try {
    if (data?.timeZone) {
      new Intl.DateTimeFormat('en-US', { timeZone: data.timeZone });
      timeZone = data.timeZone;
    }
  } catch (_e) {}
  return {
    timeZone,
    teamLimit: sanitizeTeamLimit(data?.dailyTokenLimit),
    memberDefaultLimit: Number.isFinite(data?.memberDefaultLimit)
      ? Math.min(MAX_DAILY_TOKEN_LIMIT, Math.max(MIN_DAILY_TOKEN_LIMIT, Math.round(data.memberDefaultLimit)))
      : DEFAULT_DAILY_TOKEN_LIMIT,
    pythonNetMode: PYTHON_NET_MODES.includes(data?.pythonNetMode) ? data.pythonNetMode : 'none',
    pythonAllowedDomains: Array.isArray(data?.pythonAllowedDomains) ? sanitizeDomainList(data.pythonAllowedDomains) : DEFAULT_PYTHON_ALLOWED_DOMAINS,
    pythonNetFullUntil: Number.isFinite(data?.pythonNetFullUntil) ? Math.round(data.pythonNetFullUntil) : 0
  };
}

export const PYTHON_NET_MODES = ['none', 'allowlist', 'full'];
export const PYTHON_FULL_NET_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_PYTHON_ALLOWED_DOMAINS = [
  'www.cbr.ru',
  'iss.moex.com',
  'query1.finance.yahoo.com',
  'query2.finance.yahoo.com',
  'api.exchangerate-api.com'
];

export function sanitizeDomainList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,;]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let d = String(item || '').trim().toLowerCase();
    d = d.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/^\.+|\.+$/g, '');
    if (!d || d.length > 253) continue;
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(d)) continue;
    if (seen.has(d)) continue;
    seen.add(d);
    out.push(d);
    if (out.length >= 30) break;
  }
  return out;
}

export function resolveEffectivePythonNetConfig(teamConfig = {}, nowMs = Date.now()) {
  const rawMode = PYTHON_NET_MODES.includes(teamConfig?.pythonNetMode) ? teamConfig.pythonNetMode : 'none';
  const allowedDomains = Array.isArray(teamConfig?.pythonAllowedDomains) && teamConfig.pythonAllowedDomains.length > 0
    ? sanitizeDomainList(teamConfig.pythonAllowedDomains)
    : DEFAULT_PYTHON_ALLOWED_DOMAINS;
  const fullUntil = Number.isFinite(teamConfig?.pythonNetFullUntil) ? teamConfig.pythonNetFullUntil : 0;

  if (rawMode === 'full') {
    if (fullUntil > nowMs) {
      return { mode: 'full', allowedDomains, fullUntil, expired: false };
    }
    return { mode: 'none', allowedDomains, fullUntil: 0, expired: true };
  }
  return { mode: rawMode, allowedDomains, fullUntil: 0, expired: false };
}
