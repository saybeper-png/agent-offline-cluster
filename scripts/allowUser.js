// npm run allow-user -- <UID или email>          выдать доступ (роль сохраняется, новым — участник)
// npm run allow-user -- --admin <UID или email>  назначить администратором (--member — участником)
// npm run allow-user -- --remove <UID или email> отозвать доступ
// npm run allow-user -- --list                   показать список
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { initAdmin } from './adminInit.js';
import { parseAllowArgs, isAnonymousUser } from './accessReport.js';

const args = parseAllowArgs(process.argv.slice(2));
if (!args) {
  console.error('Использование: npm run allow-user -- [--admin|--member] <UID|email> | --remove <UID|email> | --list');
  process.exit(1);
}
const projectId = initAdmin();
const collection = getFirestore().collection('allowed_users');
const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

function stop(message) {
  console.error(message);
  process.exit(1);
}

if (args.action === 'list') {
  const snap = await collection.get();
  console.log('Проект ' + projectId + ': с доступом ' + snap.size);
  for (const d of snap.docs) {
    console.log('  ' + (d.data().role === 'admin' ? 'админ    ' : 'участник ') + d.id + (d.data().email ? '  ' + d.data().email : ''));
  }
  process.exit(0);
}

const byEmail = args.target.includes('@');
let user = null;
// В эмуляторе только Firestore учетные записи не проверяются
if (byEmail || !emulator) {
  try {
    user = byEmail ? await getAuth().getUserByEmail(args.target) : await getAuth().getUser(args.target);
  } catch (err) {
    if (err.code !== 'auth/user-not-found') stop('Не удалось проверить учетную запись: ' + err.message);
    // Отозвать доступ можно и у удаленной учетной записи
    if (args.action === 'add' || byEmail) {
      stop('Учетная запись не найдена в проекте ' + projectId + ': ' + args.target);
    }
  }
}
const uid = user?.uid || args.target;

if (args.action === 'remove') {
  if (!(await collection.doc(uid).get()).exists) stop('Этого UID нет в списке: ' + uid);
  await collection.doc(uid).delete();
  console.log('Доступ отозван: ' + uid);
} else {
  if (user && isAnonymousUser(user)) stop('Это анонимная учетная запись. Войдите через Google и используйте ее UID.');
  const current = (await collection.doc(uid).get()).data() || {};
  const role = args.role || current.role || 'member';
  const data = { role };
  if (!current.addedAt) data.addedAt = FieldValue.serverTimestamp();
  if (user?.email) data.email = user.email;
  await collection.doc(uid).set(data, { merge: true });
  console.log('Проект ' + projectId + ': ' + uid + (user?.email ? ' (' + user.email + ')' : '') + ', роль ' + role);
}
process.exit(0);
