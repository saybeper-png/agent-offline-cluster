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

// Токен прокси персистится на диск, а не только в памяти процесса. Это ключевая часть шага D:
// in-memory activeKey/activeToken обнуляются при каждом перезапуске воркера, и без персистентного
// токена ensureSandboxProxy был бы вынужден безусловно сносить и поднимать контейнер-шлюз заново
// при любом рестарте процесса — даже если список доменов team_config/main не менялся ни разу.
const LOCAL_TOKEN_PATH = path.join(LOCAL_CA_DIR, 'proxy-token.txt');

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
  try {
    fs.unlinkSync(LOCAL_TOKEN_PATH);
  } catch {
    // файла могло и не быть — не ошибка
  }
}

function readPersistedToken() {
  try {
    const token = fs.readFileSync(LOCAL_TOKEN_PATH, 'utf8').trim();
    return token || null;
  } catch {
    return null;
  }
}

function writePersistedToken(token) {
  fs.mkdirSync(LOCAL_CA_DIR, { recursive: true });
  fs.writeFileSync(LOCAL_TOKEN_PATH, token, { mode: 0o600 });
}

// Читает реальные переменные окружения УЖЕ ЗАПУЩЕННОГО контейнера-шлюза (а не то, что мы
// ожидаем) — источник истины для идемпотентной проверки ниже, а не только наше предположение.
async function inspectRunningProxyEnv() {
  const res = await dockerExec(['inspect', '-f', '{{json .Config.Env}}', PROXY_CONTAINER_NAME], 5000);
  if (!res.ok) return null;
  let envList;
  try {
    envList = JSON.parse(res.stdout.trim());
  } catch {
    return null;
  }
  const map = {};
  for (const kv of envList) {
    const idx = kv.indexOf('=');
    if (idx === -1) continue;
    map[kv.slice(0, idx)] = kv.slice(idx + 1);
  }
  return map;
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

  // Единственный источник allowedDomains в этом проекте — team_config/main (одна команда,
  // не мульти-тенант, см. scripts/worker.js), поэтому список реально меняется только когда
  // администратор правит его в Firestore. Ключ ниже существует именно для ТАКОГО случая —
  // это законная причина пересоздать шлюз (новый ALLOWED_DOMAINS должен применяться).
  const key = cleanDomains.join(',') + '|cache=' + cacheEnabled;

  // Быстрый путь: токен уже в памяти этого процесса и совпадает с текущим запросом.
  if (activeKey === key && activeToken) {
    const running = await dockerExec(['inspect', '-f', '{{.State.Running}}', PROXY_CONTAINER_NAME], 5000);
    if (running.ok && running.stdout.trim() === 'true') {
      return {
        networkName: INTERNAL_NET_NAME,
        proxyUrl: 'http://aoc:' + activeToken + '@' + PROXY_CONTAINER_NAME + ':' + PROXY_PORT,
        caCertPath: cacheEnabled ? LOCAL_CA_CERT_PATH : null
      };
    }
  }

  // Устойчивый путь (шаг D): activeKey/activeToken обнуляются при каждом перезапуске
  // воркера, но сам контейнер-шлюз в Docker при этом продолжает работать. Без этой проверки
  // любой рестарт воркера безусловно сносил бы и поднимал шлюз заново — даже когда домены
  // не менялись ни разу. Сверяем РЕАЛЬНЫЕ env переменные уже запущенного контейнера (а не
  // предположения) с тем, что нужно сейчас, и переиспользуем его вместе с токеном,
  // сохранённым на диск при прошлом запуске.
  const runningEnv = await inspectRunningProxyEnv();
  if (
    runningEnv &&
    runningEnv.ALLOWED_DOMAINS === cleanDomains.join(',') &&
    (runningEnv.MITM_ENABLED === 'true') === Boolean(cacheEnabled)
  ) {
    const persistedToken = readPersistedToken();
    if (persistedToken) {
      activeKey = key;
      activeToken = persistedToken;
      return {
        networkName: INTERNAL_NET_NAME,
        proxyUrl: 'http://aoc:' + persistedToken + '@' + PROXY_CONTAINER_NAME + ':' + PROXY_PORT,
        caCertPath: cacheEnabled && fs.existsSync(LOCAL_CA_CERT_PATH) ? LOCAL_CA_CERT_PATH : null
      };
    }
    // Контейнер запущен с нужными доменами, но токен потерян (например, .aoc-ca/ удалили
    // вручную) — без него мы не можем аутентифицироваться перед уже работающим прокси.
    // В этом редком случае всё же пересоздаём шлюз ниже, с новым токеном.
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

  // Сохраняем токен сразу после успешного запуска — именно это переживает рестарт воркера
  // и позволяет устойчивому пути выше распознать уже работающий шлюз в следующий раз.
  writePersistedToken(token);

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
