// npm run set-limit -- <email|UID> <токены>   личный дневной лимит участника
// npm run set-limit -- --default <токены>     лимит участников без личного значения
// npm run set-limit -- --team <токены>        общий дневной лимит команды
// npm run set-limit -- --timezone <пояс>      часовой пояс, по которому обнуляются лимиты
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { initAdmin } from './adminInit.js';
import { parseLimitArgs } from './accessReport.js';

const args = parseLimitArgs(process.argv.slice(2));
if (!args) {
  console.error('Использование: npm run set-limit -- <email|UID> <5000..250000> | --default <5000..250000> | --team <5000..10000000> | --timezone <например Europe/Moscow>');
  process.exit(1);
}
const projectId = initAdmin();
const db = getFirestore();

if (args.scope === 'user') {
  let uid = args.target;
  if (uid.includes('@')) {
    try {
      uid = (await getAuth().getUserByEmail(uid)).uid;
    } catch (err) {
      console.error('Не удалось найти учетную запись ' + args.target + ': ' + err.message);
      process.exit(1);
    }
  }
  if (!(await db.collection('allowed_users').doc(uid).get()).exists) {
    console.error('У этого пользователя нет доступа: ' + args.target);
    process.exit(1);
  }
  await db.collection('agent_conversations').doc(uid).set({ dailyTokenLimit: args.value }, { merge: true });
} else {
  const field = { team: 'dailyTokenLimit', default: 'memberDefaultLimit', timezone: 'timeZone' }[args.scope];
  await db.collection('team_config').doc('main').set({ [field]: args.value }, { merge: true });
}
console.log('Проект ' + projectId + ': лимит ' + (args.target || args.scope) + ' = ' + args.value);
process.exit(0);
