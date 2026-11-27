// Общая инициализация Firebase Admin SDK для локальных скриптов
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, cert, applicationDefault } from 'firebase-admin/app';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function initAdmin() {
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'demo-agent-offline-cluster';
    initializeApp({ projectId });
    return projectId;
  }
  const envPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || 'serviceAccountKey.json';
  const fullPath = path.resolve(rootDir, envPath);
  let credential;
  let projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT;
  if (fs.existsSync(fullPath)) {
    const serviceAccount = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    credential = cert(serviceAccount);
    projectId = process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id;
  } else {
    credential = applicationDefault();
  }
  if (!projectId) {
    throw new Error('FIREBASE_PROJECT_ID не задан и serviceAccountKey.json не найден');
  }
  initializeApp({ credential, projectId });
  return projectId;
}
