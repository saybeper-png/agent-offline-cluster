import { describe, test, expect } from 'vitest';
import { buildDockerArgs, sandboxUser } from '../../scripts/pythonRunner.js';
import { createPythonQueue, fitResult } from '../../scripts/pythonQueue.js';
import { parseAllowArgs, analyzeAccess } from '../../scripts/accessReport.js';
import { planReservation, MIN_OUTPUT_TOKENS } from '../../functions/budget.js';
import { MODELS } from '../../functions/modelRouterV2.js';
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
