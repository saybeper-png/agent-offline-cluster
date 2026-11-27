import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { GoogleGenAI } from '@google/genai';
import { processTask, isUserAllowed } from './taskProcessor.js';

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
  if (!(await isUserAllowed(db, request.auth.uid))) {
    throw new HttpsError('permission-denied', 'Access is not granted');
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
    // Реагируем только на новые и повторно поставленные в очередь задачи
    if (!snapshot?.exists || snapshot.data().agentStatus !== 'pending') return null;
    await processTask({
      db,
      getAI: getGenAIClient,
      docRef: snapshot.ref,
      tempId: event.params.tempId,
      FieldValue
    });
    return null;
  }
);
