import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { parseEnv } from 'node:util';

// Из .env берутся только настройки прокси: остальные значения не должны попасть в эмуляторы
if (fs.existsSync('.env')) {
  const fileEnv = parseEnv(fs.readFileSync('.env', 'utf8'));
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
    if (fileEnv[key] && !process.env[key]) process.env[key] = fileEnv[key];
  }
}

function freePort(port) {
  try {
    if (process.platform === 'win32') {
      const stdout = execSync(`netstat -ano | findstr :${port}`).toString();
      const lines = stdout.trim().split('\n');
      lines.forEach((line) => {
        const parts = line.trim().split(/\s+/);
        const pid = parts[parts.length - 1];
        if (pid && !isNaN(pid) && pid !== '0') {
          try {
            execSync(`taskkill /F /PID ${pid}`);
          } catch (_e) {}
        }
      });
    }
  } catch (_err) {}
}

// 1. Освобождаем порт 8080 перед стартом
freePort(8080);

// 2. Выдерживаем паузу для полной очистки сокетов ОС
await new Promise((resolve) => setTimeout(resolve, 3000));

console.log('[setup] Порт 8080 свободен. Запуск эмуляторов и окружения...');

// 3. Запуск эмуляторов Firebase и Vite через concurrently
const child = spawn(
  'npx',
  [
    'concurrently',
    '-k',
    '--kill-others-on-fail',
    '-n',
    'emu,vite',
    '-c',
    'blue,green',
    'firebase emulators:start --import=./emulator-data --export-on-exit',
    'vite'
  ],
  {
    stdio: 'inherit',
    shell: true
  }
);

child.on('exit', (code) => {
  process.exit(code ?? 0);
});