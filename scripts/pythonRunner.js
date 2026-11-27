// Запуск Python только внутри Docker-песочницы. По умолчанию выключен.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';

const TIMEOUT_MS = 30000;
const MAX_OUTPUT_CHARS = 60000;
const MAX_IMAGE_BYTES = 320000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const NOBODY = 65534;

// Только асинхронно: пока процесс ждет синхронную команду, он не читает вывод контейнера,
// и Docker не может остановить контейнер, который непрерывно печатает (взаимная блокировка).
function dockerQuiet(args) {
  return new Promise((resolve) => {
    execFile('docker', args, { windowsHide: true, timeout: 10000 }, () => resolve());
  });
}

export function isPythonRunnerEnabled(env = process.env) {
  return env.PYTHON_RUNNER === 'docker';
}

// Код в контейнере никогда не выполняется от root: на Windows и при воркере от root берется nobody.
export function sandboxUser(uid, gid) {
  if (Number.isInteger(uid) && uid > 0) return uid + ':' + (gid > 0 ? gid : NOBODY);
  return NOBODY + ':' + NOBODY;
}

export function buildDockerArgs({ name, workDir, image, uid, gid }) {
  return [
    'run', '--rm', '--pull=never', '--name', name,
    '--network', 'none',
    '--memory', '256m', '--memory-swap', '256m',
    '--cpus', '1',
    '--pids-limit', '64',
    '--ulimit', 'fsize=' + MAX_FILE_BYTES + ':' + MAX_FILE_BYTES,
    // Вывод не сохраняется в журнале Docker, иначе бесконечный print заполняет диск
    '--log-driver', 'none',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--read-only', '--tmpfs', '/tmp:rw,size=64m',
    '--user', sandboxUser(uid, gid),
    '-v', workDir + ':/work', '-w', '/work',
    '-e', 'PYTHONIOENCODING=utf-8', '-e', 'MPLBACKEND=Agg', '-e', 'MPLCONFIGDIR=/tmp',
    image,
    'python', '-X', 'utf8', 'script.py'
  ];
}

// Читаются только обычные файлы: символическая ссылка из песочницы не должна открыть файл хоста.
export function collectImages(dir) {
  const images = [];
  const names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.png')).sort();
  for (const name of names) {
    if (images.length >= 2) break;
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_IMAGE_BYTES) continue;
    images.push({ name, mimeType: 'image/png', data: fs.readFileSync(full).toString('base64') });
  }
  return images;
}

export const sandboxImage = (env = process.env) => env.PYTHON_SANDBOX_IMAGE || 'python:3.12-slim';

// null — всё готово, иначе описание проблемы
export function checkSandboxReady(env = process.env) {
  const image = sandboxImage(env);
  const exec = (args) =>
    new Promise((resolve) => execFile('docker', args, { windowsHide: true, timeout: 15000 }, (err) => resolve(!err)));
  return exec(['version']).then(async (daemon) => {
    if (!daemon) return 'Docker не установлен или не запущен';
    if (!(await exec(['image', 'inspect', image]))) return 'нет образа ' + image + '. Выполните: docker pull ' + image;
    return null;
  });
}

export async function runInSandbox(code, env = process.env) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aoc_py_'));
  const name = 'aoc_py_' + crypto.randomUUID();
  const image = sandboxImage(env);
  const startMs = Date.now();

  try {
    fs.writeFileSync(path.join(workDir, 'script.py'), code, 'utf8');
    if (process.getuid?.() === 0) {
      // nobody должен читать скрипт и сохранять графики в рабочую папку
      fs.chmodSync(workDir, 0o777);
      fs.chmodSync(path.join(workDir, 'script.py'), 0o644);
    }
    const args = buildDockerArgs({
      name, workDir, image,
      uid: process.getuid?.(), gid: process.getgid?.()
    });

    const result = await new Promise((resolve) => {
      const child = spawn('docker', args, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(async () => {
        timedOut = true;
        // Останавливаем весь контейнер вместе с дочерними процессами
        await dockerQuiet(['kill', name]);
        child.kill('SIGKILL');
      }, TIMEOUT_MS);
      // setEncoding не разрывает многобайтовые символы на границах фрагментов
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c) => {
        if (stdout.length < MAX_OUTPUT_CHARS) stdout += c;
      });
      child.stderr.on('data', (c) => {
        if (stderr.length < MAX_OUTPUT_CHARS) stderr += c;
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ exitCode: 1, stdout, stderr: 'Не удалось запустить Docker: ' + err.message });
      });
      child.on('close', (exitCode) => {
        clearTimeout(timer);
        let note = '';
        if (timedOut) note = '[Timeout] Скрипт превысил лимит ' + TIMEOUT_MS / 1000 + ' сек.';
        else if (/No such image|Unable to find image/i.test(stderr)) {
          note = 'Образ ' + image + ' не найден. Выполните: docker pull ' + image;
        }
        // Пометка добавляется после обрезки, чтобы не пропасть при длинном выводе
        if (note) stderr = stderr.slice(0, MAX_OUTPUT_CHARS - note.length - 1) + '\n' + note;
        resolve({ exitCode: timedOut ? 124 : (exitCode ?? 1), stdout, stderr });
      });
    });

    return {
      exitCode: result.exitCode,
      stdout: result.stdout.slice(0, MAX_OUTPUT_CHARS),
      stderr: result.stderr.slice(0, MAX_OUTPUT_CHARS),
      outputImages: collectImages(workDir),
      durationMs: Date.now() - startMs
    };
  } finally {
    // Страховка: docker kill мог сработать раньше, чем контейнер успел стартовать
    await dockerQuiet(['rm', '-f', name]);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
