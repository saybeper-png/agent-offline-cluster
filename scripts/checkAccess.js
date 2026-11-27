// npm run check:access — только чтение: анонимный вход, список доступа, посторонние учетные записи.
import { getApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { initAdmin } from './adminInit.js';
import { analyzeAccess } from './accessReport.js';

const projectId = initAdmin();

async function readAnonymousEnabled() {
  try {
    const { access_token: token } = await getApp().options.credential.getAccessToken();
    const res = await fetch('https://identitytoolkit.googleapis.com/admin/v2/projects/' + projectId + '/config', {
      headers: { Authorization: 'Bearer ' + token, 'x-goog-user-project': projectId },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) return null;
    const config = await res.json();
    return Boolean(config.signIn?.anonymous?.enabled);
  } catch (_e) {
    return null;
  }
}

async function listAllUsers() {
  const users = [];
  let pageToken;
  do {
    const page = await getAuth().listUsers(1000, pageToken);
    users.push(...page.users);
    pageToken = page.pageToken;
  } while (pageToken);
  return users;
}

const [users, allowedSnap, anonymousEnabled] = await Promise.all([
  listAllUsers(),
  getFirestore().collection('allowed_users').get(),
  readAnonymousEnabled()
]);
const { problems, warnings } = analyzeAccess({
  users,
  allowed: allowedSnap.docs.map((d) => d.id),
  admins: allowedSnap.docs.filter((d) => d.data().role === 'admin').map((d) => d.id),
  anonymousEnabled
});

console.log('Проект ' + projectId + ': учетных записей ' + users.length + ', с доступом ' + allowedSnap.size);
for (const p of problems) console.log('ПРОБЛЕМА: ' + p);
for (const w of warnings) console.log('Внимание: ' + w);
if (problems.length === 0) console.log('Проблем с доступом не найдено. Деплой правил этой командой не проверяется.');
process.exit(problems.length ? 1 : 0);
