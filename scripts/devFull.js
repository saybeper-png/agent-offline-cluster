import { execSync, spawn } from 'node:child_process';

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