// npm run check:python — проверяет на этом компьютере, что песочница действительно изолирована.
import { checkSandboxReady, runInSandbox, sandboxImage } from './pythonRunner.js';

const problem = await checkSandboxReady();
if (problem) {
  console.error('Не готово: ' + problem);
  process.exit(1);
}
console.log('Образ: ' + sandboxImage());

const checks = [
  ['Скрипт выполняется', "print('Привет')", (r) => r.exitCode === 0 && r.stdout.trim() === 'Привет'],
  ['Сеть недоступна', "import socket\nsocket.create_connection(('1.1.1.1', 80), 3)", (r) => r.exitCode !== 0 && /OSError|Errno/.test(r.stderr)],
  ['Не root и без прав', "import os\ns = open('/proc/self/status').read()\nprint(os.getuid() != 0 and 'CapEff:\\t0000000000000000' in s)", (r) => r.stdout.trim() === 'True'],
  ['Система только для чтения', "open('/usr/aoc_test', 'w')", (r) => r.exitCode !== 0 && /Read-only|Permission/.test(r.stderr)],
  ['Секреты воркера не видны', "import os\nprint('GEMINI_API_KEY' in os.environ)", (r) => r.stdout.trim() === 'False'],
  ['Графики сохраняются', "open('plot.png', 'wb').write(b'png')", (r) => r.outputImages?.length === 1],
  ['Большой файл запрещен', "f = open('big', 'wb')\nfor i in range(20): f.write(bytes(1024 * 1024))\nf.flush()", (r) => r.exitCode !== 0],
  ['Бесконечный вывод останавливается (30 сек.)', "while True: print('x' * 1000)", (r) => r.exitCode === 124]
];

let failed = 0;
for (const [title, code, isOk] of checks) {
  const result = await runInSandbox(code);
  const ok = isOk(result);
  if (!ok) failed += 1;
  console.log((ok ? 'OK      ' : 'ОШИБКА  ') + title);
  if (!ok) console.log('  код ' + result.exitCode + ': ' + String(result.stderr).slice(-300));
}
console.log(failed ? 'Не пройдено проверок: ' + failed + '. Не включайте PYTHON_RUNNER.' : 'Все проверки пройдены.');
process.exit(failed ? 1 : 0);
