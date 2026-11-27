// Только чтение: показывает все запуски Python и их авторов, чтобы найти чужой код.
import { getFirestore } from 'firebase-admin/firestore';
import { initAdmin } from './adminInit.js';

const projectId = initAdmin();
const db = getFirestore();
const [runs, allowed] = await Promise.all([
  db.collection('agent_python_runs').get(),
  db.collection('allowed_users').get()
]);
const known = new Set(allowed.docs.map((d) => d.id));
console.log('Проект ' + projectId + ': запусков ' + runs.size);
for (const d of runs.docs) {
  const r = d.data();
  console.log('\n=== ' + d.id + ' | uid=' + r.userId + (known.has(r.userId) ? '' : ' [НЕ В СПИСКЕ]') +
    ' | ' + (r.createdAt ? new Date(r.createdAt).toISOString() : '?') + ' | ' + r.status);
  console.log(JSON.stringify(String(r.code || '').slice(0, 500)));
}
