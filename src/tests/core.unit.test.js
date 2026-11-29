import { describe, test, expect } from 'vitest';
import { buildDockerArgs, sandboxUser } from '../../scripts/pythonRunner.js';
import { createPythonQueue, fitResult } from '../../scripts/pythonQueue.js';
import { parseAllowArgs, parseLimitArgs, analyzeAccess } from '../../scripts/accessReport.js';
import { reserveBudget, settleInTransaction, teamRefs } from '../../functions/budget.js';
import { readTeamConfig, getLocalDateString } from '../../functions/modelRouterV2.js';
import { evaluateWorker, decideAlert } from '../../scripts/workerAlert.js';
import { exportDatabase, importDocuments, neutralize, checkRestore } from '../../scripts/backupCore.js';
import { planReservation, MIN_OUTPUT_TOKENS, estimateInputTokensPrecise, estimateInputTokens } from '../../functions/budget.js';
import { recordDailyOutcome, evaluateTelemetryHealth, telemetryDocId } from '../../functions/telemetry.js';
import { exceedsBurstLimit } from '../../functions/taskProcessor.js';
import { MODELS, MAX_OPEN_TASKS_PER_USER } from '../../functions/modelRouterV2.js';
import { shouldIncludePath, containsSecret } from '../utils/projectBundler.js';
import { toMap, fromMap, mergeMaps, hashMap } from '../utils/workspaceModel.js';

describe('core fixes', () => {
  test('reservation never exceeds the remaining budget', () => {
    expect(planReservation(500, 100, MODELS.G3_FLASH)).toBeNull();
    const plan = planReservation(5000, 100, MODELS.G3_FLASH);
    expect(plan.weighted).toBeLessThanOrEqual(5000);
    expect(plan.maxOutputTokens).toBeGreaterThanOrEqual(MIN_OUTPUT_TOKENS);
  });

  test('secret files and secret content are rejected', () => {
    for (const p of ['p/.env', 'p/.env.local', 'p/prod.env', 'p/serviceAccountKey.json', 'p/id_rsa']) {
      expect(shouldIncludePath(p)).toBe(false);
    }
    expect(shouldIncludePath('p/.env.example')).toBe(true);
    expect(shouldIncludePath('p/src/app.js')).toBe(true);
    expect(containsSecret('key=AIza' + 'a'.repeat(35))).toBe(true);
    expect(containsSecret('const a = 1;')).toBe(false);
  });

  test('workspace round trip and three-way merge', () => {
    const state = {
      notebooks: [{ id: 'a', title: 'A', chats: [], contextNotes: [{ id: 'n1', title: 'N', content: 'c', enabled: true }] }],
      pinnedIds: ['x'],
      notebookTasks: []
    };
    const map = toMap(state);
    expect(fromMap(map)).toEqual(state);
    const base = hashMap(map);
    const local = { ...map, 'root:pinnedIds': ['y'] };
    const remote = { ...map };
    delete remote['notes/n1'];
    const merged = mergeMaps(base, local, remote);
    expect(merged['root:pinnedIds']).toEqual(['y']);
    expect(merged['notes/n1']).toBeUndefined();
  });
});

// Минимальная замена Firestore для очереди запусков
function fakeRunsDb(allowed, runs) {
  const ref = (id) => ({ id, update: async (patch) => Object.assign(runs[id], patch) });
  return {
    ref,
    collection: (name) => ({
      doc: (id) => ({ get: async () => ({ exists: name === 'allowed_users' && allowed.includes(id) }) }),
      where: (field, _op, value) => ({
        get: async () => ({
          docs: Object.keys(runs).filter((id) => runs[id][field] === value).map((id) => ({ id, ref: ref(id) }))
        })
      })
    }),
    runTransaction: (fn) =>
      fn({
        get: async (r) => ({ data: () => runs[r.id] && { ...runs[r.id] } }),
        update: (r, patch) => Object.assign(runs[r.id], patch)
      })
  };
}
const silent = { log() {}, error() {} };
const FieldValue = { serverTimestamp: () => 'now' };
const waitFor = async (cond) => {
  for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 5));
};

describe('python runs', () => {
  test('container never runs as root and has isolation flags', () => {
    expect(sandboxUser(0, 0)).toBe('65534:65534');
    expect(sandboxUser(undefined, undefined)).toBe('65534:65534');
    expect(sandboxUser(1000, 1000)).toBe('1000:1000');
    const args = buildDockerArgs({ name: 'n', workDir: '/w', image: 'i', uid: 0, gid: 0 }).join(' ');
    for (const flag of ['--network none', '--cap-drop ALL', '--read-only', '--log-driver none', '--ulimit fsize=']) {
      expect(args.includes(flag)).toBe(true);
    }
  });

  test('result is trimmed to fit a Firestore document', () => {
    const img = { name: 'a.png', data: 'a'.repeat(430000) };
    const out = fitResult('п'.repeat(100000), { stdout: 'ж'.repeat(60000), stderr: '', outputImages: [img, img] });
    expect(out.outputImages.length).toBe(1);
    expect(out.stderr.includes('Графики не сохранены')).toBe(true);
  });

  test('queue limits parallel runs and rejects strangers', async () => {
    const runs = {};
    for (const id of ['r1', 'r2', 'r3', 'r4']) runs[id] = { userId: 'alice', code: id, status: 'pending' };
    runs.bad = { userId: 'mallory', code: 'bad', status: 'pending' };
    const db = fakeRunsDb(['alice'], runs);
    let active = 0;
    let peak = 0;
    const executed = [];
    const queue = createPythonQueue({
      db, FieldValue, logger: silent, isEnabled: () => true,
      run: async (code) => {
        executed.push(code);
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return { exitCode: 0, stdout: code, stderr: '', outputImages: [] };
      }
    });
    for (const id of Object.keys(runs)) {
      queue.enqueue(db.ref(id), id);
      queue.enqueue(db.ref(id), id);
    }
    await waitFor(() => Object.values(runs).every((r) => r.status === 'completed' || r.status === 'failed'));
    expect(peak).toBe(2);
    expect(executed.length).toBe(4);
    expect(runs.bad.status).toBe('failed');
    expect(runs.r4.status).toBe('completed');
  });

  test('stale running runs are closed, fresh ones are kept', async () => {
    const at = (ms) => ({ toMillis: () => ms });
    const runs = {
      old: { status: 'running', startedAt: at(0) },
      fresh: { status: 'running', startedAt: at(990000) }
    };
    const queue = createPythonQueue({ db: fakeRunsDb([], runs), FieldValue, isEnabled: () => true, logger: silent });
    expect(await queue.recoverStale(1000000)).toBe(1);
    expect(runs.old.status).toBe('failed');
    expect(runs.fresh.status).toBe('running');
  });
});

describe('access control', () => {
  test('allow-user arguments', () => {
    expect(parseAllowArgs(['a@b.com'])).toEqual({ action: 'add', target: 'a@b.com' });
    expect(parseAllowArgs(['--remove', 'u1'])).toEqual({ action: 'remove', target: 'u1' });
    expect(parseAllowArgs(['--list'])).toEqual({ action: 'list' });
    for (const bad of [[], ['a/b'], ['--force', 'u1'], ['--list', 'u1'], ['u1', 'u2']]) {
      expect(parseAllowArgs(bad)).toBe(null);
    }
  });

  test('access report finds anonymous access and orphan entries', () => {
    const users = [
      { uid: 'me', providerData: [{ providerId: 'google.com' }] },
      { uid: 'anon', providerData: [] }
    ];
    const clean = analyzeAccess({ users, allowed: ['me'], anonymousEnabled: false });
    expect(clean.problems.length).toBe(0);
    expect(clean.warnings.length).toBe(1);
    expect(analyzeAccess({ users, allowed: ['anon', 'ghost'], anonymousEnabled: true }).problems.length).toBe(3);
    expect(analyzeAccess({ users, allowed: [], anonymousEnabled: null }).problems.length).toBe(1);
  });
});

// Замена Firestore с последовательными транзакциями
function fakeStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  const ref = (path) => ({
    path,
    get: async () => ({ exists: data.has(path), data: () => data.get(path) && { ...data.get(path) } }),
    listCollections: async () => children(path)
  });
  const children = (prefix) => {
    const depth = prefix ? prefix.split('/').length + 1 : 1;
    const names = new Set(
      [...data.keys()].filter((k) => !prefix || k.startsWith(prefix + '/'))
        .filter((k) => k.split('/').length > depth).map((k) => k.split('/').slice(0, depth).join('/'))
    );
    return [...names].map(collectionRef);
  };
  const collectionRef = (path) => ({
    doc: (id) => ref(path + '/' + id),
    listDocuments: async () => {
      const len = path.split('/').length + 1;
      return [...new Set([...data.keys()].filter((k) => k.startsWith(path + '/'))
        .map((k) => k.split('/').slice(0, len).join('/')))].map(ref);
    }
  });
  const apply = (r, value, options) => data.set(r.path, options?.merge ? { ...data.get(r.path), ...value } : value);
  let queue = Promise.resolve();
  return {
    data,
    doc: ref,
    collection: collectionRef,
    listCollections: async () => children(''),
    batch: () => {
      const ops = [];
      return { set: (r, v) => ops.push(() => apply(r, v)), commit: async () => ops.forEach((op) => op()) };
    },
    runTransaction: (fn) => {
      const run = queue.then(() => fn({ get: (r) => r.get(), set: apply }));
      queue = run.catch(() => {});
      return run;
    }
  };
}

describe('team limits', () => {
  const today = getLocalDateString('Europe/Moscow');
  const reserve = (db, uid) =>
    reserveBudget({ db, convRef: db.collection('agent_conversations').doc(uid), inputTokens: 100, model: 'gemini-3.8-flash' });

  test('team limit holds under parallel reservations of different members', async () => {
    const db = fakeStore({
      'team_config/main': { dailyTokenLimit: 20000 },
      'agent_conversations/a': { dailyTokenLimit: 250000 },
      'agent_conversations/b': { dailyTokenLimit: 250000 }
    });
    const results = await Promise.all(['a', 'b', 'a', 'b', 'a', 'b'].map((uid) => reserve(db, uid)));
    expect(db.data.get('team_usage/main').used <= 20000).toBe(true);
    expect(results.some((r) => r.exceeded === 'team_limit_exceeded')).toBe(true);
  });

  test('personal limit is reported separately and member default applies', async () => {
    const db = fakeStore({
      'team_config/main': { memberDefaultLimit: 5000 },
      'agent_conversations/a': { dailyTokenDate: today, dailyTokensUsed: 5000 }
    });
    expect((await reserve(db, 'a')).exceeded).toBe('daily_limit_exceeded');
    expect((await reserve(db, 'new')).maxOutputTokens <= 5000).toBe(true);
  });

  test('settlement corrects both counters', async () => {
    const db = fakeStore();
    const reservation = await reserve(db, 'a');
    const convRef = db.collection('agent_conversations').doc('a');
    const usageRef = teamRefs(db).usage;
    await db.runTransaction(async (tx) => {
      const convData = (await tx.get(convRef)).data();
      const usageData = (await tx.get(usageRef)).data();
      settleInTransaction(tx, { convRef, convData, usageRef, usageData }, reservation, 700);
    });
    expect(db.data.get('agent_conversations/a').dailyTokensUsed).toBe(700);
    expect(db.data.get('team_usage/main').used).toBe(700);
  });

  test('config is sanitized', () => {
    const c = readTeamConfig({ dailyTokenLimit: 1, memberDefaultLimit: 9e9, timeZone: 'Нет/Такого' });
    expect(c.teamLimit).toBe(5000);
    expect(c.memberDefaultLimit).toBe(250000);
    expect(c.timeZone).toBe('Europe/Moscow');
  });

  test('role and limit commands', () => {
    expect(parseAllowArgs(['--admin', 'a@b.com'])).toEqual({ action: 'add', target: 'a@b.com', role: 'admin' });
    expect(parseLimitArgs(['--team', '1000000'])).toEqual({ scope: 'team', value: 1000000 });
    expect(parseLimitArgs(['a@b.com', '50000'])).toEqual({ scope: 'user', target: 'a@b.com', value: 50000 });
    expect(parseLimitArgs(['--timezone', 'America/New_York'])).toEqual({ scope: 'timezone', value: 'America/New_York' });
    expect(parseLimitArgs(['--timezone', 'Mars/Base'])).toBe(null);
    for (const bad of [['u', '1'], ['u', '999999'], ['--team'], ['--x', '6000'], ['u', 'abc']]) {
      expect(parseLimitArgs(bad)).toBe(null);
    }
    const users = [{ uid: 'me', providerData: [{}] }];
    expect(analyzeAccess({ users, allowed: ['me'], admins: [], anonymousEnabled: false }).problems.length).toBe(1);
  });
});

describe('operations', () => {
  test('worker alerts only on change and repeats later', () => {
    const now = 1e9;
    const down = evaluateWorker({ online: true, lastSeenMs: now - 600000 }, now);
    const up = evaluateWorker({ online: true, lastSeenMs: now - 1000 }, now);
    expect(down.ok).toBe(false);
    expect(up.ok).toBe(true);
    expect(decideAlert(null, down, now) !== null).toBe(true);
    expect(decideAlert({ ok: false, alertedAt: now - 60000 }, down, now)).toBe(null);
    expect(decideAlert({ ok: false, alertedAt: now - 7 * 3600000 }, down, now) !== null).toBe(true);
    expect(decideAlert({ ok: false, alertedAt: now }, up, now) !== null).toBe(true);
    expect(decideAlert({ ok: true }, up, now)).toBe(null);
  });

  test('backup round trip keeps subcollections and timestamps, stops unfinished tasks', async () => {
    class Stamp {
      constructor(seconds, nanoseconds) { Object.assign(this, { seconds, nanoseconds }); }
      toDate() { return new Date(this.seconds * 1000); }
    }
    const source = fakeStore({
      'agent_history/t': { agentStatus: 'pending', completedAt: new Stamp(5, 6) },
      'agent_workspaces/u/notebooks/n': { title: 'x' }
    });
    const documents = JSON.parse(JSON.stringify(await exportDatabase(source)));
    expect(documents.length).toBe(2);
    const target = fakeStore();
    expect(await importDocuments(target, documents, Stamp)).toBe(2);
    expect(target.data.get('agent_workspaces/u/notebooks/n').title).toBe('x');
    expect(target.data.get('agent_history/t').agentStatus).toBe('cancelled');
    expect(target.data.get('agent_history/t').completedAt instanceof Stamp).toBe(true);
    expect(neutralize('agent_python_runs/r', { status: 'running' }).status).toBe('failed');
  });

  test('restore refuses wrong or non-empty project', () => {
    const backup = { projectId: 'prod', documents: [] };
    const check = (args, projectId, targetEmpty = true) => checkRestore({ args, backup, projectId, targetEmpty });
    expect(check(['f', '--project', 'test'], 'test').apply).toBe(false);
    expect(check(['f', '--project', 'test', '--yes'], 'test').apply).toBe(true);
    expect(Boolean(check(['f', '--project', 'test'], 'prod').error)).toBe(true);
    expect(Boolean(check(['f', '--project', 'prod', '--yes'], 'prod').error)).toBe(true);
    expect(Boolean(check(['f', '--project', 'test', '--yes'], 'test', false).error)).toBe(true);
    expect(Boolean(check(['f', '--yes'], 'test').error)).toBe(true);
  });
});

describe('quick-win improvements', () => {
  test('burst limit rejects a user with too many open tasks', () => {
    expect(exceedsBurstLimit(MAX_OPEN_TASKS_PER_USER)).toBe(false);
    expect(exceedsBurstLimit(MAX_OPEN_TASKS_PER_USER + 1)).toBe(true);
    expect(exceedsBurstLimit(0)).toBe(false);
  });

  test('precise token estimate uses countTokens when available, falls back on error', async () => {
    const okAi = { models: { countTokens: async () => ({ totalTokens: 42 }) } };
    const okResult = await estimateInputTokensPrecise(okAi, MODELS.G3_FLASH, [{ parts: [{ text: 'hi' }] }], '');
    expect(okResult).toEqual({ tokens: 42, estimated: false });

    const contents = [{ parts: [{ text: 'привет мир' }] }];
    const brokenAi = { models: { countTokens: async () => { throw new Error('offline'); } } };
    const fallback = await estimateInputTokensPrecise(brokenAi, MODELS.G3_FLASH, contents, '');
    expect(fallback).toEqual({ tokens: estimateInputTokens(contents, ''), estimated: true });

    const noSdk = { models: {} };
    expect((await estimateInputTokensPrecise(noSdk, MODELS.G3_FLASH, contents, '')).estimated).toBe(true);
  });

  test('telemetry health alerts only once enough samples show a high failure rate', () => {
    expect(evaluateTelemetryHealth({ completed: 2, failed: 1 }).ok).toBe(true); // мало данных
    expect(evaluateTelemetryHealth({ completed: 3, failed: 7 }).ok).toBe(false); // 70% ошибок
    expect(evaluateTelemetryHealth({ completed: 8, failed: 2 }).ok).toBe(true); // 20% ошибок
    expect(evaluateTelemetryHealth({}).ok).toBe(true);
  });

  test('daily outcome counters accumulate per status and ignore unknown statuses', async () => {
    const data = new Map();
    const db = {
      collection: (name) => ({
        doc: (id) => ({
          set: async (patch) => {
            const path = name + '/' + id;
            const prev = data.get(path) || {};
            const next = { ...prev };
            for (const [k, v] of Object.entries(patch)) {
              next[k] = v && typeof v === 'object' && '__inc' in v ? (prev[k] || 0) + v.__inc : v;
            }
            data.set(path, next);
          }
        })
      })
    };
    const FieldValueInc = { increment: (n) => ({ __inc: n }) };
    const dateStr = '2026-11-29';
    await recordDailyOutcome(db, FieldValueInc, dateStr, { status: 'completed' });
    await recordDailyOutcome(db, FieldValueInc, dateStr, { status: 'failed', budgetThrottled: true });
    await recordDailyOutcome(db, FieldValueInc, dateStr, { status: 'ignored' });
    const stored = data.get('system_status/' + telemetryDocId(dateStr));
    expect(stored.completed).toBe(1);
    expect(stored.failed).toBe(1);
    expect(stored.budgetThrottled).toBe(1);
  });
});
