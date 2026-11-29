// Запуск Python только внутри Docker-песочницы. По умолчанию выключен.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { INTERNAL_NET_NAME, ensureSandboxProxy } from './sandboxProxyGateway.js';
import { SHARED_MOUNT_PATH, ensureSharedFilesVolume } from './sharedFilesWarmer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const TIMEOUT_MS = 30000;
const MAX_OUTPUT_CHARS = 60000;
const MAX_IMAGE_BYTES = 320000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_EXPORT_FILES = 10;
const MIN_EXPORT_BYTES = 16;
const NOBODY = 65534;

const ALLOWED_EXPORT_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.svg',
  '.xlsx', '.xls', '.csv', '.tsv',
  '.pdf', '.docx', '.txt', '.json', '.html'
]);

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

export function isPythonNetSwitchAllowed(env = process.env) {
  return String(env.PYTHON_ALLOW_NET_SWITCH || '').toLowerCase() === 'true';
}

// Кэш в прокси требует MITM (см. SECURITY.md) — можно выключить одной переменной,
// тогда шлюз откатывается на прежний прозрачный туннель без кэша.
export function isProxyCacheEnabled(env = process.env) {
  return String(env.PYTHON_PROXY_CACHE || 'true').toLowerCase() !== 'false';
}

// Код в контейнере никогда не выполняется от root: на Windows и при воркере от root берется nobody.
export function sandboxUser(uid, gid) {
  if (Number.isInteger(uid) && uid > 0) return uid + ':' + (gid > 0 ? gid : NOBODY);
  return NOBODY + ':' + NOBODY;
}

export function buildDockerArgs({
  name,
  workDir,
  image,
  uid,
  gid,
  netMode = 'none',
  networkName = INTERNAL_NET_NAME,
  proxyUrl = '',
  caCertPath = null,
  sharedVolumeName = null
}) {
  let networkFlag = 'none';
  if (netMode === 'allowlist') networkFlag = networkName;
  else if (netMode === 'full') networkFlag = 'bridge';

  const envArgs = [
    '-e', 'PYTHONIOENCODING=utf-8',
    '-e', 'MPLBACKEND=Agg',
    '-e', 'MPLCONFIGDIR=/tmp'
  ];

  const volumeArgs = ['-v', workDir + ':/work'];

  // Шаг B: общий volume с заранее прогретыми файлами — монтируется read-only независимо
  // от netMode (даже при 'none' задаче не нужна сеть, чтобы прочитать такой файл по
  // SHARED_MOUNT_PATH, т.к. он уже заполнен воркером заранее, см. sharedFilesWarmer.js).
  if (sharedVolumeName) {
    volumeArgs.push('-v', sharedVolumeName + ':' + SHARED_MOUNT_PATH + ':ro');
  }

  if (netMode === 'allowlist' && proxyUrl) {
    envArgs.push(
      '-e', 'HTTP_PROXY=' + proxyUrl,
      '-e', 'HTTPS_PROXY=' + proxyUrl,
      '-e', 'http_proxy=' + proxyUrl,
      '-e', 'https_proxy=' + proxyUrl,
      '-e', 'NO_PROXY=localhost,127.0.0.1'
    );

    // Прокси терминирует TLS своим локальным CA, чтобы кэшировать ответы (MITM, см. SECURITY.md).
    // Без доверия к этому CA любой HTTPS-запрос из песочницы будет падать с ошибкой проверки
    // сертификата — поэтому публичный ca.crt монтируется read-only и прописывается во все
    // переменные, которые проверяют популярные HTTP-клиенты Python (requests/urllib3, pip,
    // стандартный ssl-модуль) и Node (на случай скриптов, дергающих npm/fetch).
    if (caCertPath) {
      volumeArgs.push('-v', caCertPath + ':/etc/aoc-proxy-ca.crt:ro');
      envArgs.push(
        '-e', 'REQUESTS_CA_BUNDLE=/etc/aoc-proxy-ca.crt',
        '-e', 'SSL_CERT_FILE=/etc/aoc-proxy-ca.crt',
        '-e', 'CURL_CA_BUNDLE=/etc/aoc-proxy-ca.crt',
        '-e', 'PIP_CERT=/etc/aoc-proxy-ca.crt',
        '-e', 'NODE_EXTRA_CA_CERTS=/etc/aoc-proxy-ca.crt'
      );
    }
  }

  return [
    'run', '--rm', '--pull=never', '--name', name,
    '--network', networkFlag,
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
    ...volumeArgs, '-w', '/work',
    ...envArgs,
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

// Безопасное копирование созданных файлов из песочницы в локальную папку Projects/
export function exportArtifactsToProjects(workDir, env = process.env) {
  if (String(env.PYTHON_EXPORT_DIR || '').toLowerCase() === 'off') return [];
  const exportDir = path.resolve(ROOT_DIR, env.PYTHON_EXPORT_DIR || 'Projects');
  const saved = [];

  function walk(dir, depth) {
    if (depth > 4 || saved.length >= MAX_EXPORT_FILES) return;
    for (const entry of fs.readdirSync(dir).sort()) {
      if (saved.length >= MAX_EXPORT_FILES) break;
      if (entry === 'script.py' || entry.startsWith('.')) continue;
      const full = path.join(dir, entry);
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch (_e) {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.size < MIN_EXPORT_BYTES || stat.size > MAX_FILE_BYTES) continue;

      const base = path.basename(entry.replace(/\\/g, '/')).replace(/[<>:"/\\|?*]/g, '_');
      const ext = path.extname(base).toLowerCase();
      if (!base || !ALLOWED_EXPORT_EXTS.has(ext)) continue;

      fs.mkdirSync(exportDir, { recursive: true });
      fs.copyFileSync(full, path.join(exportDir, base));
      saved.push(base);
    }
  }

  try {
    walk(workDir, 0);
  } catch (_err) {
    // Ошибка экспорта не должна ломать ответ воркера
  }
  return saved;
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

export async function runInSandbox(code, env = process.env, netConfig = null) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aoc_py_'));
  const name = 'aoc_py_' + crypto.randomUUID();
  const image = sandboxImage(env);
  const startMs = Date.now();

  const requestedMode = netConfig?.mode || 'none';
  const effectiveMode =
    requestedMode !== 'none' && isPythonNetSwitchAllowed(env) ? requestedMode : 'none';

  try {
    let networkName = INTERNAL_NET_NAME;
    let proxyUrl = '';
    let caCertPath = null;
    let sharedVolumeName = null;

    if (effectiveMode === 'allowlist') {
      const gw = await ensureSandboxProxy({
        allowedDomains: netConfig?.allowedDomains || [],
        cacheEnabled: isProxyCacheEnabled(env)
      });
      networkName = gw.networkName;
      proxyUrl = gw.proxyUrl;
      caCertPath = gw.caCertPath;
    }

    // Шаг B: не критично для безопасности (в отличие от прокси выше) — ошибка прогрева
    // не должна останавливать задачу, песочница просто останется без /work/shared в этом запуске.
    try {
      const shared = await ensureSharedFilesVolume(netConfig?.sharedFiles || [], image, env);
      sharedVolumeName = shared?.volumeName || null;
    } catch (err) {
      console.warn('[PythonRunner] Не удалось подготовить общий volume с файлами:', err.message);
    }

    fs.writeFileSync(path.join(workDir, 'script.py'), code, 'utf8');
    if (process.getuid?.() === 0) {
      fs.chmodSync(workDir, 0o777);
      fs.chmodSync(path.join(workDir, 'script.py'), 0o644);
    }
    const args = buildDockerArgs({
      name,
      workDir,
      image,
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      netMode: effectiveMode,
      networkName,
      proxyUrl,
      caCertPath,
      sharedVolumeName
    });

    const result = await new Promise((resolve) => {
      const child = spawn('docker', args, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(async () => {
        timedOut = true;
        await dockerQuiet(['kill', name]);
        child.kill('SIGKILL');
      }, TIMEOUT_MS);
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
        if (note) stderr = stderr.slice(0, MAX_OUTPUT_CHARS - note.length - 1) + '\n' + note;
        resolve({ exitCode: timedOut ? 124 : (exitCode ?? 1), stdout, stderr });
      });
    });

    const outputImages = collectImages(workDir);
    const savedFiles = result.exitCode === 0 ? exportArtifactsToProjects(workDir, env) : [];
    let finalStdout = result.stdout.slice(0, MAX_OUTPUT_CHARS);
    if (savedFiles.length > 0) {
      const exportNote = '\n[Projects] Сохранено на ПК: ' + savedFiles.map((f) => 'Projects\\' + f).join(', ');
      finalStdout = finalStdout.slice(0, MAX_OUTPUT_CHARS - exportNote.length) + exportNote;
    }

    return {
      exitCode: result.exitCode,
      stdout: finalStdout,
      stderr: result.stderr.slice(0, MAX_OUTPUT_CHARS),
      outputImages,
      netMode: effectiveMode,
      durationMs: Date.now() - startMs
    };
  } finally {
    await dockerQuiet(['rm', '-f', name]);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
