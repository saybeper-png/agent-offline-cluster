import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { GoogleGenAI } from '@google/genai';
import { processTask } from './taskProcessor.js';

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
