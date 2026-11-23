import { spawnSync } from 'node:child_process';

const res = spawnSync(
  'npx firebase emulators:exec --only firestore "npx vitest run src/tests/securityRules.test.js"',
  { stdio: 'inherit', shell: true }
);

process.exit(res.status ?? 1);
