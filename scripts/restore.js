// npm run restore -- <файл> --project <ID>        проверка без записи
// npm run restore -- <файл> --project <ID> --yes  запись (в тестовый проект)
import fs from 'node:fs';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { initAdmin } from './adminInit.js';
import { checkRestore, importDocuments } from './backupCore.js';

const args = process.argv.slice(2);
const stop = (message) => {
  console.error(message);
  process.exit(1);
};
const first = checkRestore({ args });
if (first.error) stop(first.error);

const backup = JSON.parse(fs.readFileSync(first.file, 'utf8'));
const projectId = initAdmin();
const db = getFirestore();
const targetEmpty = (await db.listCollections()).length === 0;
const plan = checkRestore({ args, backup, projectId, targetEmpty });
if (plan.error) stop(plan.error);

console.log('Копия проекта ' + backup.projectId + ' от ' + backup.createdAt + ': документов ' + backup.documents.length);
if (!plan.apply) {
  console.log('Проверка без записи. Для восстановления в ' + projectId + ' добавьте --yes');
  process.exit(0);
}
console.log('Восстановлено документов: ' + (await importDocuments(db, backup.documents, Timestamp)));
process.exit(0);
