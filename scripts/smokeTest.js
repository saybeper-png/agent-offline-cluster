import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import crypto from 'crypto';

const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT;
if (!projectId) {
  throw new Error('FIREBASE_PROJECT_ID or GCLOUD_PROJECT environment variable must be set');
}

initializeApp({ projectId });
const db = getFirestore();

async function runSmokeTest() {
  const tempId = 'smoke_' + crypto.randomUUID();
  const docRef = db.collection('agent_history').doc(tempId);

  console.log('[SmokeTest] Creating test task ' + tempId + ' in project ' + projectId + '...');

  try {
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
      throw new Error('Smoke-тест запускается только на эмуляторе: он создает тестового пользователя');
    }
    await db.collection('allowed_users').doc('smoke_test_user').set({ addedAt: Date.now() });
    await db.collection('agent_conversations').doc('smoke_test_user').set({ dailyTokenLimit: 50000 });
    await docRef.set({
      userId: 'smoke_test_user',
      text: 'Спроектируй отказоустойчивую архитектуру транзакций с защитой от race condition и deadlock.',
      agentStatus: 'pending',
      preferredTier: 'auto',
      createdAt: Date.now()
    });

    const timeoutMs = 60000;
    const startMs = Date.now();

    const finalData = await new Promise((resolve, reject) => {
      const startPolling = Date.now();
      const poll = async () => {
        try {
          const snap = await docRef.get();
          if (snap.exists) {
            const data = snap.data();
            if (data?.agentStatus === 'completed' || data?.agentStatus === 'failed') {
              return resolve(data);
            }
          }
          if (Date.now() - startPolling > timeoutMs) {
            return reject(new Error('Smoke test timed out after ' + timeoutMs + 'ms'));
          }
          setTimeout(poll, 2000);
        } catch (err) {
          reject(err);
        }
      };
      poll();
    });

    if (finalData.agentStatus === 'failed') {
      throw new Error('Smoke task failed on server: ' + finalData.errorReason);
    }

    const telemetry = finalData.telemetry;
    if (!telemetry || typeof telemetry.usedModel !== 'string') {
      throw new Error('Telemetry regression: telemetry.usedModel is missing');
    }
    if (typeof telemetry.tier !== 'string' || typeof telemetry.budgetThrottled !== 'boolean') {
      throw new Error('Telemetry regression: tier or budgetThrottled is missing');
    }
    if (!Number.isFinite(telemetry.tokens?.totalTokens) || telemetry.tokens.totalTokens <= 0) {
      throw new Error('Telemetry regression: invalid totalTokens (' + telemetry.tokens?.totalTokens + ')');
    }
    if (!Number.isFinite(telemetry.weightedTokens) || telemetry.weightedTokens <= 0) {
      throw new Error('Telemetry regression: invalid weightedTokens (' + telemetry.weightedTokens + ')');
    }

    const convSnap = await db.collection('agent_conversations').doc('smoke_test_user').get();
    if (convSnap.exists) {
      const conv = convSnap.data();
      if (conv.dailyTokenLimit !== 50000) {
        throw new Error(
          'Billing regression: convData.dailyTokenLimit=' + conv.dailyTokenLimit + ', expected 50000'
        );
      }
    }

    console.log(
      '[SmokeTest] PASS in ' +
        (Date.now() - startMs) +
        'ms: model=' +
        telemetry.usedModel +
        ', tier=' +
        telemetry.tier +
        ', tokens=' +
        telemetry.tokens.totalTokens +
        ', weighted=' +
        telemetry.weightedTokens
    );
  } finally {
    await docRef.delete().catch(() => {});
  }
}

runSmokeTest().catch((err) => {
  console.error('[SmokeTest] FAIL:', err.message);
  process.exit(1);
});
