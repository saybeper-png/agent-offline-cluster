import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, cert, applicationDefault } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { GoogleGenAI } from '@google/genai';
import {
  routeToGeminiModel,
  generateWithCascadeFallback,
  evaluateBudgetStatus,
  sanitizeDailyLimit,
  canAcquireLease,
  buildSlidingWindowContents,
  isRetryableModelError,
  estimateTextTokens,
  DEFAULT_TIMEZONE,
  CONTEXT_HISTORY_LIMIT,
  MODEL_COST_WEIGHTS
} from '../functions/modelRouterV2.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function resolveCredential() {
  const envCredPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || 'serviceAccountKey.json';
  const fullPath = path.isAbsolute(envCredPath) ? envCredPath : path.resolve(rootDir, envCredPath);

  if (fs.existsSync(fullPath)) {
    const serviceAccount = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    return {
      credential: cert(serviceAccount),
      projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
    };
  }

  return {
    credential: applicationDefault(),
    projectId: process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT
  };
}

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('[Worker] ERROR: GEMINI_API_KEY is missing. Run with: npm run worker');
  process.exit(1);
}

const { credential, projectId } = resolveCredential();
if (!projectId) {
  console.error('[Worker] ERROR: FIREBASE_PROJECT_ID is not set and serviceAccountKey.json was not found.');
  process.exit(1);
}

initializeApp({ credential, projectId });
const db = getFirestore();
const ai = new GoogleGenAI({ apiKey });

const activeTasks = new Set();
const cancelledTasks = new Set();
const HEARTBEAT_INTERVAL_MS = 25000;
const STREAM_FLUSH_INTERVAL_MS = 1200;

async function writeHeartbeat(online = true) {
  try {
    await db.collection('system_status').doc('worker').set(
      {
        online,
        lastSeenMs: Date.now(),
        updatedAt: FieldValue.serverTimestamp(),
        version: '3.3.0'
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
  cancelledTasks.delete(tempId);

  let cancelUnsub = null;

  try {
    let taskPayload = null;

    const shouldProcess = await db.runTransaction(async (tx) => {
      const docSnap = await tx.get(docRef);
      const data = docSnap.data();
      if (!canAcquireLease(data, Date.now())) return false;
      taskPayload = data;
      tx.update(docRef, {
        agentStatus: 'processing',
        partialResponse: '',
        processingStartedAt: FieldValue.serverTimestamp()
      });
      return true;
    });

    if (!shouldProcess || !taskPayload) return;

    console.log('[Worker] Processing task ' + tempId + ' (user: ' + taskPayload.userId + ')...');

    // Listen for user-triggered cancellation ("Stop" button)
    cancelUnsub = docRef.onSnapshot((snap) => {
      if (snap.exists && snap.data()?.agentStatus === 'cancelled') {
        cancelledTasks.add(tempId);
      }
    });

    const convRef = db.collection('agent_conversations').doc(taskPayload.userId);
    const convSnap = await convRef.get();
    const convData = convSnap.exists ? convSnap.data() : {};

    const serverTimeZone = convData.timeZone || DEFAULT_TIMEZONE;
    const hasServerLimit = Number.isFinite(convData.dailyTokenLimit);
    const effectiveLimit = hasServerLimit
      ? sanitizeDailyLimit(convData.dailyTokenLimit)
      : sanitizeDailyLimit(taskPayload.dailyTokenLimit);

    const budgetState = evaluateBudgetStatus(
      { ...convData, dailyTokenLimit: effectiveLimit },
      serverTimeZone
    );
    const routeDecision = routeToGeminiModel(taskPayload, budgetState);

    let recentDocs = [];
    try {
      const historySnap = await db
        .collection('agent_history')
        .where('userId', '==', taskPayload.userId)
        .orderBy('createdAt', 'desc')
        .limit(CONTEXT_HISTORY_LIMIT + 1)
        .get();
      recentDocs = historySnap.docs
        .map((d) => ({ tempId: d.id, ...d.data() }))
        .filter((d) => (d.chatId || 'chat_default') === (taskPayload.chatId || 'chat_default'));
    } catch (_histErr) {
      recentDocs = [];
    }

    const contents = buildSlidingWindowContents(
      recentDocs,
      { tempId, text: taskPayload.text, inlineImage: taskPayload.inlineImage || null, inlineAudio: taskPayload.inlineAudio || null },
      CONTEXT_HISTORY_LIMIT
    );

    const systemInstruction =
      typeof taskPayload.systemInstruction === 'string' ? taskPayload.systemInstruction : '';

    const { stream, usedModel, isFallback, fallbackReason, attemptedModels } =
      await generateWithCascadeFallback(ai, routeDecision, contents, systemInstruction);

    let accumulatedText = '';
    let promptTokens = 0;
    let outputTokens = 0;
    let hasUsageMetadata = false;
    let tokensEstimated = false;
    let lastFlushMs = Date.now();
    let wasCancelled = false;

    for await (const chunk of stream) {
      if (cancelledTasks.has(tempId)) {
        wasCancelled = true;
        console.log('[Worker] Cancelled by user: ' + tempId);
        break;
      }

      if (chunk.text) accumulatedText += chunk.text;
      if (
        chunk.usageMetadata &&
        (chunk.usageMetadata.promptTokenCount > 0 ||
          chunk.usageMetadata.candidatesTokenCount > 0)
      ) {
        hasUsageMetadata = true;
        promptTokens = chunk.usageMetadata.promptTokenCount ?? promptTokens;
        outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens;
      }

      const nowMs = Date.now();
      if (accumulatedText.length > 0 && nowMs - lastFlushMs >= STREAM_FLUSH_INTERVAL_MS) {
        lastFlushMs = nowMs;
        docRef
          .update({
            partialResponse: accumulatedText,
            streamingModel: usedModel
          })
          .catch(() => {});
      }
    }

    if (wasCancelled) {
      const partialOut = accumulatedText.trim();
      await docRef
        .update({
          agentStatus: 'cancelled',
          agentResponse: partialOut ? partialOut + '\n\n_[Генерация остановлена пользователем]_' : '',
          partialResponse: FieldValue.delete(),
          cancelledAt: FieldValue.serverTimestamp()
        })
        .catch(() => {});
      return;
    }

    if (accumulatedText.trim().length === 0) {
      const emptyErr = new Error('empty_model_response');
      emptyErr.retryable = true;
      throw emptyErr;
    }

    if (!hasUsageMetadata || (promptTokens === 0 && outputTokens === 0)) {
      tokensEstimated = true;
      const fullInputText = contents
        .map((c) => (c.parts || []).map((p) => p.text || '').join(' '))
        .join(' ');
      promptTokens = Math.max(1, estimateTextTokens(fullInputText));
      outputTokens = Math.max(1, estimateTextTokens(accumulatedText));
    }

    const totalTokens = promptTokens + outputTokens;
    const costWeight = MODEL_COST_WEIGHTS[usedModel] ?? 1.0;
    const weightedTokens = Math.ceil(totalTokens * costWeight);

    await db.runTransaction(async (tx) => {
      const taskDoc = await tx.get(docRef);
      if (!taskDoc.exists || taskDoc.data()?.agentStatus === 'completed' || taskDoc.data()?.agentStatus === 'cancelled') return;

      const cSnap = await tx.get(convRef);
      const cData = cSnap.exists ? cSnap.data() : {};
      const isSameDay = cData.dailyTokenDate === budgetState.dateStr;

      const convUpdate = {
        dailyTokenDate: budgetState.dateStr,
        dailyTokensUsed: isSameDay ? FieldValue.increment(weightedTokens) : weightedTokens
      };

      if (!Number.isFinite(cData.dailyTokenLimit)) {
        convUpdate.dailyTokenLimit = effectiveLimit;
      }

      tx.set(convRef, convUpdate, { merge: true });

      tx.update(docRef, {
        agentStatus: 'completed',
        agentResponse: accumulatedText,
        partialResponse: FieldValue.delete(),
        completedAt: FieldValue.serverTimestamp(),
        telemetry: {
          usedModel,
          isFallback,
          fallbackReason,
          attemptedModels,
          score: routeDecision.telemetry.score,
          tier: routeDecision.telemetry.tier,
          budgetThrottled: routeDecision.telemetry.budgetThrottled,
          factors: routeDecision.telemetry.factors,
          costWeight,
          weightedTokens,
          tokensEstimated,
          tokens: { promptTokens, outputTokens, totalTokens }
        }
      });
    });

    console.log(
      '[Worker] Completed ' +
        tempId +
        ' -> model=' +
        usedModel +
        ', tokens=' +
        totalTokens +
        ', weighted=' +
        weightedTokens
    );
  } catch (err) {
    console.error('[Worker] Failed for ' + tempId + ':', err.message);
    const retryable =
      err?.retryable !== undefined ? Boolean(err.retryable) : isRetryableModelError(err);
    await docRef
      .update({
        agentStatus: 'failed',
        partialResponse: FieldValue.delete(),
        errorReason: err.message || 'Unknown generation error',
        retryable,
        failedAt: FieldValue.serverTimestamp()
      })
      .catch((e) => console.warn('[Worker] mark-failed update error:', e.message));
  } finally {
    if (cancelUnsub) cancelUnsub();
    cancelledTasks.delete(tempId);
    activeTasks.delete(tempId);
  }
}

async function recoverStaleProcessingTasks() {
  try {
    const staleSnap = await db
      .collection('agent_history')
      .where('agentStatus', '==', 'processing')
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
console.log('[Worker] Agent Offline Cluster Worker v3.3.0 started for: ' + projectId);
console.log('[Worker] Streaming partialResponse + Stop Cancellation + Heartbeat ON');
console.log('====================================================================');

writeHeartbeat(true);
const heartbeatTimer = setInterval(() => writeHeartbeat(true), HEARTBEAT_INTERVAL_MS);
recoverStaleProcessingTasks();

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


// === v3.7.0 Local Python Execution Queue (agent_python_runs) ===
const activePythonRuns = new Set();
const PYTHON_TIMEOUT_MS = 30000;
const PYTHON_MAX_OUTPUT_CHARS = 60000;

function resolvePythonBin() {
  return process.env.PYTHON_BIN || 'python';
}

async function executePythonRun(docRef, runId) {
  if (activePythonRuns.has(runId)) return;
  activePythonRuns.add(runId);

  let tempDir = null;

  try {
    let code = '';
    const acquired = await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const data = snap.data();
      if (!data || data.status !== 'pending') return false;
      code = String(data.code || '');
      tx.update(docRef, {
        status: 'running',
        startedAt: FieldValue.serverTimestamp()
      });
      return true;
    });

    if (!acquired || !code) return;

    console.log('[PythonRunner] Executing run ' + runId + ' (' + code.length + ' chars)...');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aoc_py_'));
    const scriptPath = path.join(tempDir, 'script.py');
    fs.writeFileSync(scriptPath, code, 'utf8');

    const startMs = Date.now();
    const pyBin = resolvePythonBin();

    const result = await new Promise((resolve) => {
      const child = spawn(pyBin, ['-X', 'utf8', scriptPath], {
        cwd: tempDir,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          MPLBACKEND: 'Agg'
        },
        windowsHide: true
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch (_e) {}
      }, PYTHON_TIMEOUT_MS);

      child.stdout.on('data', (chunk) => {
        if (stdout.length < PYTHON_MAX_OUTPUT_CHARS) {
          stdout += chunk.toString('utf8');
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderr.length < PYTHON_MAX_OUTPUT_CHARS) {
          stderr += chunk.toString('utf8');
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: 1,
          stdout,
          stderr: stderr + '\nFailed to start Python (' + pyBin + '): ' + err.message,
          timedOut: false
        });
      });

      child.on('close', (exitCode) => {
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? 124 : (exitCode ?? 0),
          stdout: stdout.slice(0, PYTHON_MAX_OUTPUT_CHARS),
          stderr: (timedOut ? stderr + '\n[Timeout] Скрипт превысил лимит ' + (PYTHON_TIMEOUT_MS / 1000) + ' сек и был остановлен.' : stderr).slice(0, PYTHON_MAX_OUTPUT_CHARS),
          timedOut
        });
      });
    });

    // Capture up to 2 generated PNG images (e.g. matplotlib charts saved in cwd)
    const outputImages = [];
    try {
      const files = fs.readdirSync(tempDir).filter((f) => f.toLowerCase().endsWith('.png')).sort();
      for (const f of files.slice(0, 2)) {
        const buf = fs.readFileSync(path.join(tempDir, f));
        if (buf.length > 0 && buf.length <= 320000) {
          outputImages.push({
            name: f,
            mimeType: 'image/png',
            data: buf.toString('base64')
          });
        }
      }
    } catch (_imgErr) {}

    const durationMs = Date.now() - startMs;
    await docRef.update({
      status: result.exitCode === 0 ? 'completed' : 'failed',
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      outputImages,
      durationMs,
      finishedAt: FieldValue.serverTimestamp()
    });

    console.log(
      '[PythonRunner] Finished ' + runId + ' -> exitCode=' + result.exitCode + ', ' + durationMs + 'ms, images=' + outputImages.length
    );
  } catch (err) {
    console.error('[PythonRunner] Error on ' + runId + ':', err.message);
    await docRef
      .update({
        status: 'failed',
        exitCode: 1,
        stderr: err.message || 'Python runner error',
        finishedAt: FieldValue.serverTimestamp()
      })
      .catch(() => {});
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_e) {}
    }
    activePythonRuns.delete(runId);
  }
}

const unsubscribePython = db
  .collection('agent_python_runs')
  .where('status', '==', 'pending')
  .onSnapshot(
    (snapshot) => {
      for (const change of snapshot.docChanges()) {
        if (change.type === 'added' || change.type === 'modified') {
          executePythonRun(change.doc.ref, change.doc.id);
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
  unsubscribe();
  unsubscribePython();
  await writeHeartbeat(false);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));