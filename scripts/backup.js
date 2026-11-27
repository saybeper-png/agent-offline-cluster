// npm run backup — выгружает всю базу в backups/. Файл содержит личные данные: храните его защищенно.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFirestore } from 'firebase-admin/firestore';
import { initAdmin } from './adminInit.js';
import { exportDatabase } from './backupCore.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectId = initAdmin();
const documents = await exportDatabase(getFirestore());
const createdAt = new Date().toISOString();
const dir = path.resolve(process.env.BACKUP_DIR || path.join(rootDir, 'backups'));
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'firestore-' + projectId + '-' + createdAt.replace(/[:.]/g, '-') + '.json');
// Запись во временный файл: оборванная копия не будет выглядеть как готовая
fs.writeFileSync(file + '.tmp', JSON.stringify({ projectId, createdAt, documents }), { mode: 0o600 });
fs.renameSync(file + '.tmp', file);
console.log('Сохранено документов: ' + documents.length + ' → ' + file);
process.exit(0);
