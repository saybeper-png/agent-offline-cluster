import { spawnSync } from 'node:child_process';

const res = spawnSync(
  'npx firebase emulators:exec --only firestore,auth,storage "node scripts/smokeTest.js"',
  { stdio: 'inherit', shell: true }
);

process.exit(res.status ?? 1);
