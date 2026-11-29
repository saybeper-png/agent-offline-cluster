// Шаг B (см. SECURITY.md): общий read-only volume с заранее загруженными ("горячими") файлами.
// Идея отличается от кэша прокси (Шаг A): там кэшируется то, что задача САМА запросила через
// сеть; здесь админ заранее перечисляет конкретные файлы (team_config/main.pythonSharedFiles),
// воркер один раз скачивает их на хост и кладет в именованный Docker volume, который затем
// монтируется read-only во ВСЕ песочницы по пути /work/shared — независимо от netMode (даже
// при netMode='none' задаче не нужна сеть, чтобы прочитать такой файл).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import dns from 'node:dns';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

export const SHARED_VOLUME_NAME = 'aoc-shared-files';
export const SHARED_MOUNT_PATH = '/work/shared';

const LOCAL_STATE_DIR = path.resolve(ROOT_DIR, '.aoc-shared');
const MANIFEST_PATH = path.join(LOCAL_STATE_DIR, 'manifest.json');

const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 МиБ на файл
const MAX_TOTAL_BYTES = 500 * 1024 * 1024; // 500 МиБ суммарно в volume
const DOWNLOAD_TIMEOUT_MS = 20000;
const HELPER_CONTAINER_NAME = 'aoc-shared-warmup';

export function isSharedFilesEnabled(env = process.env) {
  return String(env.PYTHON_SHARED_FILES || 'true').toLowerCase() !== 'false';
}

function dockerExec(args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile('docker', args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch (_e) {
    return {};
  }
}

function writeManifest(manifest) {
  fs.mkdirSync(LOCAL_STATE_DIR, { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), { mode: 0o600 });
}

// Та же политика, что и у scripts/sandboxProxyServer.py (is_public_ip): резолв хоста
// блокируется, если результат — любой непубличный адрес (loopback, частные сети, link-local,
// metadata-эндпоинты облаков, multicast). Это тот же файл со списком "горячих" URL, что и
// allowlist доменов, но защита от SSRF должна работать одинаково для обоих путей скачивания.
export function isPublicIp(ip) {
  if (net_isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10) return false;
    if (a === 127) return false;
    if (a === 169 && b === 254) return false; // link-local + cloud metadata (169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
    if (a === 0) return false;
    if (a >= 224) return false; // multicast + reserved
    return true;
  }
  const lower = ip.toLowerCase();
  if (lower === '::1') return false;
  if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return false; // link-local, ULA
  if (lower.startsWith('ff')) return false; // multicast
  if (lower.startsWith('::ffff:')) return isPublicIp(lower.slice(7)); // IPv4-mapped IPv6
  return true;
}

function net_isIPv4(ip) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
}

async function resolvePublicIp(hostname) {
  const addrs = await new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true, verbatim: true }, (err, result) => {
      if (err) reject(err);
      else resolve(result);
    });
  });
  if (!addrs.length) throw new Error('DNS не вернул адресов для ' + hostname);
  for (const { address } of addrs) {
    if (!isPublicIp(address)) {
      throw new Error('Хост ' + hostname + ' резолвится в непубличный адрес (' + address + ') — отклонено (SSRF)');
    }
  }
  // Соединяемся именно с уже проверенным адресом (защита от DNS rebinding между проверкой и запросом).
  return addrs[0].address;
}

// Скачивает url в destPath, возвращая { sha256, bytes }. Бросает при https(scheme)/SSRF/размер/таймаут ошибках.
async function downloadFile(url, destPath, remainingTotalBudget) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error('Разрешен только https: ' + url);

  const ip = await resolvePublicIp(parsed.hostname);

  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        host: ip,
        servername: parsed.hostname, // SNI/проверка сертификата всё равно по имени хоста
        headers: { Host: parsed.hostname },
        path: parsed.pathname + parsed.search,
        port: parsed.port || 443,
        timeout: DOWNLOAD_TIMEOUT_MS
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode + ' от ' + url));
          return;
        }
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(destPath, { mode: 0o600 });
        let bytes = 0;
        let aborted = false;
        res.on('data', (chunk) => {
          if (aborted) return;
          bytes += chunk.length;
          if (bytes > MAX_FILE_BYTES || bytes > remainingTotalBudget) {
            aborted = true;
            req.destroy();
            out.destroy();
            reject(new Error('Файл ' + url + ' превышает лимит размера'));
            return;
          }
          hash.update(chunk);
          out.write(chunk);
        });
        res.on('end', () => {
          if (aborted) return;
          out.end(() => resolve({ sha256: hash.digest('hex'), bytes }));
        });
        res.on('error', (err) => {
          if (!aborted) reject(err);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Таймаут скачивания ' + url)));
    req.on('error', reject);
  });
}

// Копирует файлы из tempDir в volume через одноразовый вспомогательный контейнер
// (docker create/cp работает даже без сети и без рабочей команды у образа — тот же прием,
// что и exportCaCert() в sandboxProxyGateway.js, только в обратную сторону).
async function copyIntoVolume(image, tempDir, fileNames, staleNames) {
  await dockerExec(['rm', '-f', HELPER_CONTAINER_NAME], 10000);
  const create = await dockerExec([
    'create', '--name', HELPER_CONTAINER_NAME,
    '-v', SHARED_VOLUME_NAME + ':/data',
    image, 'true'
  ], 10000);
  if (!create.ok) throw new Error('Не удалось создать вспомогательный контейнер: ' + create.stderr);
  try {
    for (const name of fileNames) {
      const cp = await dockerExec(['cp', path.join(tempDir, name), HELPER_CONTAINER_NAME + ':/data/' + name], 10000);
      if (!cp.ok) throw new Error('docker cp не удался для ' + name + ': ' + cp.stderr);
    }
    if (staleNames.length > 0) {
      // Удаление устаревших файлов — отдельный короткий запуск того же образа с rm вместо
      // штатной команды (python:3.12-slim — Debian-слим, coreutils есть).
      await dockerExec([
        'run', '--rm', '--entrypoint', 'rm',
        '-v', SHARED_VOLUME_NAME + ':/data',
        image, '-f', ...staleNames.map((n) => '/data/' + n)
      ], 10000);
    }
  } finally {
    await dockerExec(['rm', '-f', HELPER_CONTAINER_NAME], 10000);
  }
}

// fileList: [{url, name}, ...] — уже прошедший sanitizeSharedFileList() результат.
// image: образ песочницы (python:3.12-slim по умолчанию), который уже гарантированно
// затянут (см. "Запуск Python" в SECURITY.md) — используется только как носитель coreutils
// для docker create/cp/rm, сам процесс скачивания идет из воркера на хосте, не из контейнера.
// Возвращает { volumeName, mountPath } если volume непуст, иначе null (нечего монтировать).
export async function ensureSharedFilesVolume(fileList = [], image, env = process.env) {
  if (!isSharedFilesEnabled(env) || !Array.isArray(fileList) || fileList.length === 0) {
    return null;
  }

  const manifest = readManifest();
  const wantedNames = new Set(fileList.map((f) => f.name));
  const staleNames = Object.keys(manifest).filter((n) => !wantedNames.has(n));

  const toFetch = fileList.filter((f) => !manifest[f.name] || manifest[f.name].url !== f.url);

  await dockerExec(['volume', 'create', SHARED_VOLUME_NAME], 10000);

  if (toFetch.length > 0 || staleNames.length > 0) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aoc_shared_'));
    try {
      const fetched = [];
      let totalExisting = Object.values(manifest)
        .filter((m) => wantedNames.has(m.name || ''))
        .reduce((sum, m) => sum + (m.bytes || 0), 0);
      // Пересчитываем totalExisting по актуальному списку имен манифеста (name лежит внутри значения).
      totalExisting = Object.entries(manifest)
        .filter(([name]) => wantedNames.has(name) && !toFetch.some((f) => f.name === name))
        .reduce((sum, [, m]) => sum + (m.bytes || 0), 0);

      let budget = MAX_TOTAL_BYTES - totalExisting;
      for (const file of toFetch) {
        if (budget <= 0) {
          console.warn('[SharedFiles] Пропущен ' + file.name + ': общий лимит ' + MAX_TOTAL_BYTES + ' байт исчерпан');
          continue;
        }
        const dest = path.join(tempDir, file.name);
        try {
          const { sha256, bytes } = await downloadFile(file.url, dest, budget);
          budget -= bytes;
          fetched.push(file.name);
          manifest[file.name] = { url: file.url, sha256, bytes, fetchedAt: Date.now() };
        } catch (err) {
          console.warn('[SharedFiles] Не удалось скачать ' + file.name + ' (' + file.url + '): ' + err.message);
        }
      }

      for (const name of staleNames) delete manifest[name];

      if (fetched.length > 0 || staleNames.length > 0) {
        await copyIntoVolume(image, tempDir, fetched, staleNames);
      }
      writeManifest(manifest);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  if (Object.keys(manifest).length === 0) return null;
  return { volumeName: SHARED_VOLUME_NAME, mountPath: SHARED_MOUNT_PATH };
}
