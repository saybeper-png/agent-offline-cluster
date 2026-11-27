// Управление --internal сетью Docker (aoc-sandbox-net) и контейнером-шлюзом (aoc-net-proxy)
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_SCRIPT = path.resolve(__dirname, 'sandboxProxyServer.py');

export const INTERNAL_NET_NAME = 'aoc-sandbox-net';
export const PROXY_CONTAINER_NAME = 'aoc-net-proxy';
export const PROXY_PORT = 8888;

function dockerExec(args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile('docker', args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

let activeKey = null;
let activeToken = null;

export async function stopSandboxProxy() {
  activeKey = null;
  activeToken = null;
  await dockerExec(['rm', '-f', PROXY_CONTAINER_NAME], 10000);
}

export async function ensureSandboxProxy({ image, allowedDomains = [] }) {
  const cleanDomains = [...new Set(allowedDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))].sort();
  if (cleanDomains.length === 0) {
    throw new Error('Белый список доменов пуст — добавьте хотя бы один домен в настройках сети Python.');
  }

  const key = image + '|' + cleanDomains.join(',');
  if (activeKey === key && activeToken) {
    const running = await dockerExec(['inspect', '-f', '{{.State.Running}}', PROXY_CONTAINER_NAME], 5000);
    if (running.ok && running.stdout.trim() === 'true') {
      return {
        networkName: INTERNAL_NET_NAME,
        proxyUrl: 'http://aoc:' + activeToken + '@' + PROXY_CONTAINER_NAME + ':' + PROXY_PORT
      };
    }
  }

  // 1. Создаём --internal сеть (в ней нет маршрута в интернет и локальную сеть)
  const netCheck = await dockerExec(['network', 'inspect', INTERNAL_NET_NAME], 8000);
  if (!netCheck.ok) {
    const created = await dockerExec(['network', 'create', '--internal', INTERNAL_NET_NAME], 10000);
    if (!created.ok) {
      throw new Error('Не удалось создать внутреннюю сеть Docker ' + INTERNAL_NET_NAME + ': ' + created.stderr.trim());
    }
  }

  // 2. Перезапускаем лёгкий прокси-шлюз на базе того же локального образа Python
  await dockerExec(['rm', '-f', PROXY_CONTAINER_NAME], 10000);
  const token = crypto.randomBytes(16).toString('hex');

  const runRes = await dockerExec([
    'run', '-d',
    '--name', PROXY_CONTAINER_NAME,
    '--restart', 'no',
    '--memory', '64m',
    '--cpus', '0.5',
    '--pids-limit', '64',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--read-only',
    '--user', '65534:65534',
    '-v', PROXY_SCRIPT + ':/proxy.py:ro',
    '-e', 'PROXY_PORT=' + PROXY_PORT,
    '-e', 'PROXY_TOKEN=' + token,
    '-e', 'ALLOWED_DOMAINS=' + cleanDomains.join(','),
    image,
    'python', '-u', '-X', 'utf8', '/proxy.py'
  ], 15000);

  if (!runRes.ok) {
    throw new Error('Не удалось запустить прокси-шлюз ' + PROXY_CONTAINER_NAME + ': ' + runRes.stderr.trim());
  }

  // 3. Подключаем прокси-шлюз ко второй (внутренней) сети aoc-sandbox-net
  const connectRes = await dockerExec(['network', 'connect', INTERNAL_NET_NAME, PROXY_CONTAINER_NAME], 10000);
  if (!connectRes.ok) {
    await dockerExec(['rm', '-f', PROXY_CONTAINER_NAME], 10000);
    throw new Error('Не удалось подключить прокси-шлюз к ' + INTERNAL_NET_NAME + ': ' + connectRes.stderr.trim());
  }

  // Короткая пауза на старт asyncio-сервера внутри контейнера
  await new Promise((r) => setTimeout(r, 350));

  activeKey = key;
  activeToken = token;
  return {
    networkName: INTERNAL_NET_NAME,
    proxyUrl: 'http://aoc:' + token + '@' + PROXY_CONTAINER_NAME + ':' + PROXY_PORT
  };
}
