import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { GoogleGenAI } from '@google/genai';
import { processTask } from '../functions/taskProcessor.js';
import { canAcquireLease, readTeamConfig, resolveEffectivePythonNetConfig } from '../functions/modelRouterV2.js';
import { initAdmin } from './adminInit.js';
import {
  isPythonRunnerEnabled,
  isPythonNetSwitchAllowed,
  runInSandbox,
  checkSandboxReady
} from './pythonRunner.js';
import { stopSandboxProxy } from './sandboxProxyGateway.js';
import { createPythonQueue } from './pythonQueue.js';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('[Worker] ERROR: GEMINI_API_KEY is missing. Run with: npm run worker');
  process.exit(1);
}

const projectId = initAdmin();
const db = getFirestore();
const ai = new GoogleGenAI({ apiKey });

const activeTasks = new Set();
const HEARTBEAT_INTERVAL_MS = 25000;
const RECOVERY_INTERVAL_MS = 30000;

let currentTeamConfig = readTeamConfig();

async function writeHeartbeat(online = true) {
  try {
    const netState = resolveEffectivePythonNetConfig(currentTeamConfig, Date.now());
    const activeNetMode = isPythonNetSwitchAllowed() ? netState.mode : 'none';
    await db.collection('system_status').doc('worker').set(
      {
        online,
        lastSeenMs: Date.now(),
        updatedAt: FieldValue.serverTimestamp(),
        version: '3.9.0',
        pythonNetMode: activeNetMode
      },
      { merge: true }
    );
  } catch (_e) {
    // Non-fatal heartbeat warning
  }
}

async function processTaskDocument(docRef, tempId) {
  if (activeTasks.has(tempId)) return;
  activeTasks.add(tempId);
  try {
    await processTask({ db, getAI: () => ai, docRef, tempId, FieldValue });
  } catch (err) {
    console.error('[Worker] Failed for ' + tempId + ':', err.message);
  } finally {
    activeTasks.delete(tempId);
  }
}

async function recoverStaleProcessingTasks() {
  try {
    const staleSnap = await db
      .collection('agent_history')
      .where('agentStatus', 'in', ['pending', 'processing'])
      .get();
    for (const docSnap of staleSnap.docs) {
      if (canAcquireLease(docSnap.data(), Date.now())) {
        processTaskDocument(docSnap.ref, docSnap.id);
      }
    }
  } catch (err) {
    console.warn('[Worker] Stale recovery check skipped:', err.message);
  }
}

console.log('====================================================================');
console.log('[Worker] Agent Offline Cluster Worker v3.9.0 started for: ' + projectId);
console.log('[Worker] Streaming partialResponse + Stop Cancellation + Heartbeat ON');
console.log(
  '[Worker] Python Net Switch: ' +
    (isPythonNetSwitchAllowed() ? 'ENABLED (none / allowlist --internal / full TTL)' : 'LOCKED to none (set PYTHON_ALLOW_NET_SWITCH=true in .env to allow)')
);
console.log('====================================================================');

// Подписка на настройки сети песочницы в team_config/main
const unsubscribeTeamConfig = db
  .collection('team_config')
  .doc('main')
  .onSnapshot(
    (snap) => {
      currentTeamConfig = readTeamConfig(snap.exists ? snap.data() : {});
      const netState = resolveEffectivePythonNetConfig(currentTeamConfig, Date.now());
      if (netState.mode !== 'allowlist') {
        stopSandboxProxy().catch(() => {});
      }
    },
    (err) => {
      console.warn('[Worker] team_config listener error:', err.message);
    }
  );

writeHeartbeat(true);
const heartbeatTimer = setInterval(() => writeHeartbeat(true), HEARTBEAT_INTERVAL_MS);
recoverStaleProcessingTasks();
const recoveryTimer = setInterval(recoverStaleProcessingTasks, RECOVERY_INTERVAL_MS);

const unsubscribe = db
  .collection('agent_history')
  .where('agentStatus', '==', 'pending')
  .onSnapshot(
    (snapshot) => {
      for (const change of snapshot.docChanges()) {
        if (change.type === 'added' || change.type === 'modified') {
          processTaskDocument(change.doc.ref, change.doc.id);
        }
      }
    },
    (err) => {
      console.error('[Worker] Firestore listener error:', err.message);
    }
  );

// === Python Execution Queue (agent_python_runs): только Docker-песочница ===
const pythonQueue = createPythonQueue({
  db,
  FieldValue,
  run: async (code) => {
    const netState = resolveEffectivePythonNetConfig(currentTeamConfig, Date.now());
    if (netState.expired) {
      db.collection('team_config')
        .doc('main')
        .set({ pythonNetMode: 'none', pythonNetFullUntil: 0 }, { merge: true })
        .catch(() => {});
    }
    return runInSandbox(code, process.env, {
      mode: netState.mode,
      allowedDomains: netState.allowedDomains,
      sharedFiles: netState.sharedFiles
    });
  },
  isEnabled: () => isPythonRunnerEnabled()
});

if (!isPythonRunnerEnabled()) {
  console.log('[PythonRunner] Выключен (PYTHON_RUNNER не равен docker)');
} else {
  checkSandboxReady().then((problem) => {
    console.log(problem ? '[PythonRunner] ВНИМАНИЕ: ' + problem : '[PythonRunner] Docker и образ готовы');
  });
}

const recoverPython = () =>
  pythonQueue.recoverStale().catch((err) => console.warn('[PythonRunner] Recovery skipped:', err.message));
recoverPython();
const pythonRecoveryTimer = setInterval(recoverPython, RECOVERY_INTERVAL_MS);

const unsubscribePython = db
  .collection('agent_python_runs')
  .where('status', '==', 'pending')
  .onSnapshot(
    (snapshot) => {
      for (const change of snapshot.docChanges()) {
        if (change.type === 'added' || change.type === 'modified') {
          pythonQueue.enqueue(change.doc.ref, change.doc.id);
        }
      }
    },
    (err) => {
      console.error('[PythonRunner] Listener error:', err.message);
    }
  );

async function shutdown(signal) {
  console.log('\n[Worker] Received ' + signal + ', shutting down...');
  clearInterval(heartbeatTimer);
  clearInterval(recoveryTimer);
  clearInterval(pythonRecoveryTimer);
  unsubscribe();
  unsubscribePython();
  unsubscribeTeamConfig();
  await stopSandboxProxy();
  await writeHeartbeat(false);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
