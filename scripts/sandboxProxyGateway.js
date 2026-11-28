// Управление --internal сетью Docker (aoc-sandbox-net) и контейнером-шлюзом (aoc-net-proxy)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PROXY_SCRIPT_DIR = __dirname; // монтируем всю папку scripts/, т.к. прокси импортирует mitmCa.py и mitmCache.py

export const INTERNAL_NET_NAME = 'aoc-sandbox-net';
export const PROXY_CONTAINER_NAME = 'aoc-net-proxy';
export const PROXY_PORT = 8888;
export const PROXY_IMAGE = 'aoc-proxy:latest';
export const CA_VOLUME_NAME = 'aoc-proxy-ca-data';
export const CACHE_VOLUME_NAME = 'aoc-proxy-cache';

// Публичный сертификат CA выгружается на хост сюда — именно этот файл (не весь /ca с приватным
// ключом) монтируется read-only в песочницы, чтобы они могли доверять MITM-кэшу прокси.
const LOCAL_CA_DIR = path.resolve(ROOT_DIR, '.aoc-ca');
const LOCAL_CA_CERT_PATH = path.join(LOCAL_CA_DIR, 'ca.crt');

function dockerExec(args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile('docker', args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

let activeKey = null;
let activeToken = null;
let proxyImageReady = false;

export async function stopSandboxProxy() {
  activeKey = null;
  activeToken = null;
  await dockerExec(['rm', '-f', PROXY_CONTAINER_NAME], 10000);
}

// Собирает отдельный образ прокси (Dockerfile.proxy, requirements.proxy.txt) один раз за процесс.
// Отдельный от образа песочницы: прокси нужна cryptography, песочнице — незачем.
async function ensureProxyImage() {
  if (proxyImageReady) return;
  const inspect = await dockerExec(['image', 'inspect', PROXY_IMAGE], 8000);
  if (inspect.ok) {
    proxyImageReady = true;
    return;
  }
  const build = await dockerExec(
    ['build', '-f', path.join(ROOT_DIR, 'Dockerfile.proxy'), '-t', PROXY_IMAGE, ROOT_DIR],
    180000
  );
  if (!build.ok) {
    throw new Error('Не удалось собрать образ прокси ' + PROXY_IMAGE + ': ' + build.stderr.trim());
  }
  proxyImageReady = true;
}

// Ждём, пока прокси сгенерирует CA в volume (RSA-4096 может занять заметное время на 0.5 CPU),
// и выгружаем публичный сертификат на хост через `docker cp`.
async function exportCaCert() {
  fs.mkdirSync(LOCAL_CA_DIR, { recursive: true });
  const deadline = Date.now() + 15000;
  let lastErr = '';
  while (Date.now() < deadline) {
    const res = await dockerExec(['cp', PROXY_CONTAINER_NAME + ':/ca/ca.crt', LOCAL_CA_CERT_PATH], 5000);
    if (res.ok && fs.existsSync(LOCAL_CA_CERT_PATH) && fs.statSync(LOCAL_CA_CERT_PATH).size > 0) {
      return LOCAL_CA_CERT_PATH;
    }
    lastErr = res.stderr.trim();
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Не удалось получить CA-сертификат прокси-шлюза (ca.crt): ' + lastErr);
}

export async function ensureSandboxProxy({ allowedDomains = [], cacheEnabled = true }) {
  const cleanDomains = [...new Set(allowedDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))].sort();
  if (cleanDomains.length === 0) {
    throw new Error('Белый список доменов пуст — добавьте хотя бы один домен в настройках сети Python.');
  }

  // Ключ больше не зависит от image: прокси теперь всегда свой отдельный образ (PROXY_IMAGE),
  // а домены читаются из общего файла (см. loadMasterDomainAllowlist) — задачи больше не
  // пересоздают шлюз друг под друга при разных запросах (см. SECURITY.md, пункт D).
  const key = cleanDomains.join(',') + '|cache=' + cacheEnabled;
  if (activeKey === key && activeToken) {
    const running = await dockerExec(['inspect', '-f', '{{.State.Running}}', PROXY_CONTAINER_NAME], 5000);
    if (running.ok && running.stdout.trim() === 'true') {
      return {
        networkName: INTERNAL_NET_NAME,
        proxyUrl: 'http://aoc:' + activeToken + '@' + PROXY_CONTAINER_NAME + ':' + PROXY_PORT,
        caCertPath: LOCAL_CA_CERT_PATH
      };
    }
  }

  await ensureProxyImage();

  // 1. Создаём --internal сеть (в ней нет маршрута в интернет и локальную сеть)
  const netCheck = await dockerExec(['network', 'inspect', INTERNAL_NET_NAME], 8000);
  if (!netCheck.ok) {
    const created = await dockerExec(['network', 'create', '--internal', INTERNAL_NET_NAME], 10000);
    if (!created.ok) {
      throw new Error('Не удалось создать внутреннюю сеть Docker ' + INTERNAL_NET_NAME + ': ' + created.stderr.trim());
    }
  }

  // 2. Именованные volume переживают пересоздание контейнера-шлюза: CA не перегенерируется
  // заново на каждый рестарт (иначе у всех ранее доверившихся песочниц сертификат протухнет),
  // а кэш не теряется впустую.
  await dockerExec(['volume', 'create', CA_VOLUME_NAME], 10000);
  if (cacheEnabled) {
    await dockerExec(['volume', 'create', CACHE_VOLUME_NAME], 10000);
  }

  // 3. Перезапускаем прокси-шлюз на отдельном образе (PROXY_IMAGE), код монтируем read-only
  await dockerExec(['rm', '-f', PROXY_CONTAINER_NAME], 10000);
  const token = crypto.randomBytes(16).toString('hex');

  const volumeArgs = [
    '-v', PROXY_SCRIPT_DIR + ':/app:ro',
    '-v', CA_VOLUME_NAME + ':/ca'
  ];
  if (cacheEnabled) {
    volumeArgs.push('-v', CACHE_VOLUME_NAME + ':/cache');
  }

  const runRes = await dockerExec([
    'run', '-d',
    '--name', PROXY_CONTAINER_NAME,
    '--restart', 'no',
    '--memory', '256m',
    '--cpus', '1',
    '--pids-limit', '128',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--read-only',
    '--tmpfs', '/tmp:rw,size=64m',
    ...volumeArgs,
    '-e', 'PROXY_PORT=' + PROXY_PORT,
    '-e', 'PROXY_TOKEN=' + token,
    '-e', 'ALLOWED_DOMAINS=' + cleanDomains.join(','),
    '-e', 'CA_DIR=/ca',
    '-e', 'CACHE_DIR=/cache',
    '-e', 'MITM_ENABLED=' + (cacheEnabled ? 'true' : 'false'),
    PROXY_IMAGE,
    'python', '-u', '-X', 'utf8', '/app/sandboxProxyServer.py'
  ], 15000);

  if (!runRes.ok) {
    throw new Error('Не удалось запустить прокси-шлюз ' + PROXY_CONTAINER_NAME + ': ' + runRes.stderr.trim());
  }

  // 4. Подключаем прокси-шлюз ко второй (внутренней) сети aoc-sandbox-net
  const connectRes = await dockerExec(['network', 'connect', INTERNAL_NET_NAME, PROXY_CONTAINER_NAME], 10000);
  if (!connectRes.ok) {
    await dockerExec(['rm', '-f', PROXY_CONTAINER_NAME], 10000);
    throw new Error('Не удалось подключить прокси-шлюз к ' + INTERNAL_NET_NAME + ': ' + connectRes.stderr.trim());
  }

  // Короткая пауза на старт asyncio-сервера внутри контейнера
  await new Promise((r) => setTimeout(r, 350));

  let caCertPath = null;
  if (cacheEnabled) {
    // Генерация RSA-4096 для CA (только при первом запуске на volume) может занять время —
    // exportCaCert ждёт появления файла до 15 секунд.
    caCertPath = await exportCaCert();
  }

  activeKey = key;
  activeToken = token;
  return {
    networkName: INTERNAL_NET_NAME,
    proxyUrl: 'http://aoc:' + token + '@' + PROXY_CONTAINER_NAME + ':' + PROXY_PORT,
    caCertPath
  };
}
