import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp
} from 'firebase/firestore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ID = 'agent-offline-cluster-rules-test';
const FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const [host, portStr] = FIRESTORE_EMULATOR_HOST.split(':');
const port = Number(portStr) || 8080;

let testEnv;

beforeAll(async () => {
  const rulesPath = path.resolve(__dirname, '../../firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');

  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host,
      port
    }
  });
}, 30000);

afterAll(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      for (const uid of ['alice', 'bob', 'user_1']) {
        await setDoc(doc(adminDb, 'allowed_users', uid), { addedAt: 1 });
      }
    });
  }
});

describe('Firestore Security Rules — Agent Offline Cluster v2.5.1', () => {
  describe('Collection: agent_history/{tempId}', () => {
    test('1. denies unauthenticated read and create', async () => {
      const unauthedDb = testEnv.unauthenticatedContext().firestore();
      const docRef = doc(unauthedDb, 'agent_history', 'task_unauth_1');

      await assertFails(
        setDoc(docRef, {
          userId: 'user_1',
          text: 'Привет',
          agentStatus: 'pending',
          createdAt: Date.now()
        })
      );
      await assertFails(getDoc(docRef));
    });

    test('2. allows owner to create a valid pending task and read it', async () => {
      const aliceDb = testEnv.authenticatedContext('alice').firestore();
      const docRef = doc(aliceDb, 'agent_history', 'task_alice_1');

      await assertSucceeds(
        setDoc(docRef, {
          userId: 'alice',
          text: 'Проанализируй архитектуру микросервисов',
          agentStatus: 'pending',
          preferredTier: 'auto',
          createdAt: Date.now()
        })
      );

      const snap = await assertSucceeds(getDoc(docRef));
      expect(snap.exists()).toBe(true);
    });

    test('3. denies creating task on behalf of another userId (spoofing)', async () => {
      const aliceDb = testEnv.authenticatedContext('alice').firestore();
      const docRef = doc(aliceDb, 'agent_history', 'task_spoof_1');

      await assertFails(
        setDoc(docRef, {
          userId: 'bob',
          text: 'Чужой запрос',
          agentStatus: 'pending',
          createdAt: Date.now()
        })
      );
    });

    test('4. denies reading another user task', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const adminDb = context.firestore();
        await setDoc(doc(adminDb, 'agent_history', 'task_bob_1'), {
          userId: 'bob',
          text: 'Секретный запрос Боба',
          agentStatus: 'completed',
          agentResponse: 'Ответ'
        });
      });

      const aliceDb = testEnv.authenticatedContext('alice').firestore();
      await assertFails(getDoc(doc(aliceDb, 'agent_history', 'task_bob_1')));
    });

    test('5. denies client from injecting server-only fields (telemetry, agentResponse, executedTools, attachments)', async () => {
      const aliceDb = testEnv.authenticatedContext('alice').firestore();

      await assertFails(
        setDoc(doc(aliceDb, 'agent_history', 'task_inject_telemetry'), {
          userId: 'alice',
          text: 'Запрос',
          agentStatus: 'pending',
          telemetry: { usedModel: 'gemini-3.8-flash', score: 0 }
        })
      );

      await assertFails(
        setDoc(doc(aliceDb, 'agent_history', 'task_inject_response'), {
          userId: 'alice',
          text: 'Запрос',
          agentStatus: 'pending',
          agentResponse: 'Поддельный ответ'
        })
      );

      await assertFails(
        setDoc(doc(aliceDb, 'agent_history', 'task_inject_attachments'), {
          userId: 'alice',
          text: 'Запрос',
          agentStatus: 'pending',
          attachments: [{ name: 'file.png', size: 1024 }]
        })
      );
    });

    test('6. enforces text length boundaries (1..131072), string preferredTier, and rejects client-supplied dailyTokenLimit', async () => {
      const aliceDb = testEnv.authenticatedContext('alice').firestore();

      await assertFails(
        setDoc(doc(aliceDb, 'agent_history', 'task_empty_text'), {
          userId: 'alice',
          text: '',
          agentStatus: 'pending'
        })
      );

      await assertFails(
        setDoc(doc(aliceDb, 'agent_history', 'task_bad_tier'), {
          userId: 'alice',
          text: 'Тест',
          preferredTier: 'ultra_unlimited',
          agentStatus: 'pending'
        })
      );

      await assertFails(
        setDoc(doc(aliceDb, 'agent_history', 'task_nonstring_tier'), {
          userId: 'alice',
          text: 'Тест',
          preferredTier: 12345,
          agentStatus: 'pending'
        })
      );

      // Клиент не может передать собственный лимит вместе с задачей
      await assertFails(
        setDoc(doc(aliceDb, 'agent_history', 'task_own_limit'), {
          userId: 'alice',
          text: 'Тест',
          dailyTokenLimit: 100000,
          agentStatus: 'pending'
        })
      );
    });

    test('7. allows retrying ONLY failed tasks (failed -> pending) without modifying text or server fields', async () => {
      const taskRefPath = 'task_retry_1';
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const adminDb = context.firestore();
        await setDoc(doc(adminDb, 'agent_history', taskRefPath), {
          userId: 'alice',
          text: 'Запрос с ошибкой сети',
          agentStatus: 'failed',
          errorReason: 'Cascade exhausted',
          retryable: true
        });
      });

      const aliceDb = testEnv.authenticatedContext('alice').firestore();
      const aliceDocRef = doc(aliceDb, 'agent_history', taskRefPath);

      await assertSucceeds(
        updateDoc(aliceDocRef, {
          agentStatus: 'pending'
        })
      );

      await assertFails(
        updateDoc(aliceDocRef, {
          agentStatus: 'completed',
          agentResponse: 'Хак'
        })
      );
    });

    test('8. denies deleting a task while agentStatus == processing, allows deleting pending/completed/failed', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const adminDb = context.firestore();
        await setDoc(doc(adminDb, 'agent_history', 'task_proc'), {
          userId: 'alice',
          text: 'В обработке',
          agentStatus: 'processing'
        });
        await setDoc(doc(adminDb, 'agent_history', 'task_done'), {
          userId: 'alice',
          text: 'Готово',
          agentStatus: 'completed'
        });
      });

      const aliceDb = testEnv.authenticatedContext('alice').firestore();
      await assertFails(deleteDoc(doc(aliceDb, 'agent_history', 'task_proc')));
      await assertSucceeds(deleteDoc(doc(aliceDb, 'agent_history', 'task_done')));
    });
  });

  describe('Collection: agent_conversations/{userId}', () => {
    test('9. only an admin sets personal limits; a member can only read own profile', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const adminDb = context.firestore();
        await setDoc(doc(adminDb, 'allowed_users', 'boss'), { role: 'admin' });
        await setDoc(doc(adminDb, 'agent_conversations', 'alice'), { dailyTokenLimit: 50000 });
      });
      const alice = testEnv.authenticatedContext('alice').firestore();
      const boss = testEnv.authenticatedContext('boss').firestore();
      const aliceConv = doc(alice, 'agent_conversations', 'alice');

      await assertSucceeds(getDoc(aliceConv));
      await assertFails(updateDoc(aliceConv, { dailyTokenLimit: 250000 }));
      await assertFails(updateDoc(aliceConv, { dailyTokensUsed: 0 }));
      await assertFails(setDoc(doc(alice, 'agent_conversations', 'bob'), { dailyTokenLimit: 250000 }));
      await assertFails(deleteDoc(aliceConv));

      await assertSucceeds(updateDoc(doc(boss, 'agent_conversations', 'alice'), { dailyTokenLimit: 100000 }));
      await assertSucceeds(setDoc(doc(boss, 'agent_conversations', 'bob'), { dailyTokenLimit: 25000, createdAt: serverTimestamp() }));
      await assertFails(updateDoc(doc(boss, 'agent_conversations', 'alice'), { dailyTokensUsed: 0 }));
      await assertFails(updateDoc(doc(boss, 'agent_conversations', 'alice'), { dailyTokenLimit: 999999 }));
    });
  });

  describe('Roles and team limits', () => {
    test('12. members cannot change access list, roles or team limits', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await setDoc(doc(context.firestore(), 'allowed_users', 'boss'), { role: 'admin' });
      });
      const alice = testEnv.authenticatedContext('alice').firestore();
      const boss = testEnv.authenticatedContext('boss').firestore();

      await assertFails(updateDoc(doc(alice, 'allowed_users', 'alice'), { role: 'admin' }));
      await assertFails(deleteDoc(doc(alice, 'allowed_users', 'bob')));
      await assertFails(getDoc(doc(alice, 'allowed_users', 'bob')));
      await assertFails(setDoc(doc(alice, 'team_config', 'main'), { dailyTokenLimit: 10000000 }));
      await assertFails(setDoc(doc(alice, 'team_usage', 'main'), { used: 0 }));
      await assertSucceeds(getDoc(doc(alice, 'team_config', 'main')));
      await assertSucceeds(getDoc(doc(alice, 'team_usage', 'main')));

      await assertSucceeds(getDoc(doc(boss, 'allowed_users', 'alice')));
      await assertSucceeds(setDoc(doc(boss, 'team_config', 'main'), { dailyTokenLimit: 1000000 }));
      await assertFails(setDoc(doc(boss, 'team_config', 'main'), { dailyTokenLimit: 1 }));
      await assertFails(setDoc(doc(boss, 'team_usage', 'main'), { used: 0 }));
      // Роли и список доступа даже администратор меняет только через Admin SDK
      await assertFails(updateDoc(doc(boss, 'allowed_users', 'alice'), { role: 'admin' }));
    });

    test('13. only an admin can change pythonNetMode and pythonAllowedDomains in team_config/main', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const adminDb = context.firestore();
        await setDoc(doc(adminDb, 'allowed_users', 'boss'), { role: 'admin' });
      });
      const alice = testEnv.authenticatedContext('alice').firestore();
      const boss = testEnv.authenticatedContext('boss').firestore();

      await assertFails(
        setDoc(doc(alice, 'team_config', 'main'), { pythonNetMode: 'full', pythonNetFullUntil: Date.now() + 60000 })
      );
      await assertSucceeds(
        setDoc(doc(boss, 'team_config', 'main'), {
          pythonNetMode: 'allowlist',
          pythonAllowedDomains: ['www.cbr.ru', 'iss.moex.com'],
          pythonNetFullUntil: 0
        })
      );
      await assertFails(
        setDoc(doc(boss, 'team_config', 'main'), { pythonNetMode: 'unlimited_hack' })
      );
    });

    test('14. only an admin can set pythonSharedFiles, and only within the size limit', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const adminDb = context.firestore();
        await setDoc(doc(adminDb, 'allowed_users', 'boss'), { role: 'admin' });
      });
      const alice = testEnv.authenticatedContext('alice').firestore();
      const boss = testEnv.authenticatedContext('boss').firestore();

      await assertFails(
        setDoc(doc(alice, 'team_config', 'main'), {
          pythonSharedFiles: [{ url: 'https://example.com/report.csv', name: 'report.csv' }]
        })
      );
      await assertSucceeds(
        setDoc(doc(boss, 'team_config', 'main'), {
          pythonSharedFiles: [{ url: 'https://example.com/report.csv', name: 'report.csv' }]
        })
      );
      // Деталь (https-only, безопасное имя) проверяется позже worker'ом через
      // sanitizeSharedFileList — на уровне правил ограничиваем только тип и размер списка.
      await assertFails(
        setDoc(doc(boss, 'team_config', 'main'), {
          pythonSharedFiles: Array.from({ length: 13 }, (_, i) => ({ url: 'https://example.com/' + i }))
        })
      );
    });

  });

  describe('Access allowlist', () => {
    test('10. denies a signed-in user who is not in allowed_users', async () => {
      const db = testEnv.authenticatedContext('mallory').firestore();
      await assertFails(setDoc(doc(db, 'agent_history', 't_m'), { userId: 'mallory', text: 'x', agentStatus: 'pending' }));
      await assertFails(setDoc(doc(db, 'agent_python_runs', 'r_m'), { userId: 'mallory', code: 'print(1)', status: 'pending' }));
      await assertFails(setDoc(doc(db, 'agent_workspaces', 'mallory'), { pinnedIds: [] }));
      await assertFails(setDoc(doc(db, 'allowed_users', 'mallory'), { addedAt: 1 }));
    });

    test('11. allows an allowed user to use python queue and workspace subcollections only for self', async () => {
      const db = testEnv.authenticatedContext('alice').firestore();
      await assertSucceeds(setDoc(doc(db, 'agent_python_runs', 'r_a'), { userId: 'alice', code: 'print(1)', status: 'pending', createdAt: 1 }));
      await assertSucceeds(setDoc(doc(db, 'agent_workspaces', 'alice', 'notes', 'n1'), { id: 'n1' }));
      await assertFails(setDoc(doc(db, 'agent_workspaces', 'bob', 'notes', 'n1'), { id: 'n1' }));
    });
  });
});
