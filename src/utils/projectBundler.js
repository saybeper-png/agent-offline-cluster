import { unzipSync, strFromU8 } from 'fflate';

export const MAX_BUNDLE_CHARS = 360000;
const MAX_SINGLE_FILE_BYTES = 180000;

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.firebase',
  'emulator-data',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '.idea',
  '.vscode',
  'coverage',
  'target',
  'bin',
  'obj',
  '.gradle',
  'pods'
]);

const IGNORED_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'composer.lock',
  'cargo.lock',
  'poetry.lock',
  '.ds_store',
  'thumbs.db'
]);

const ALLOWED_EXTENSIONS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx',
  'py', 'dart', 'swift', 'kt', 'kts', 'java', 'go', 'rs', 'c', 'cpp', 'h', 'hpp', 'cs', 'php', 'rb',
  'json', 'md', 'txt', 'csv', 'tsv', 'log', 'html', 'htm', 'css', 'scss', 'less', 'svg', 'xml',
  'sql', 'graphql', 'gql', 'prisma', 'proto',
  'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'example',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
  'rules', 'gitignore', 'dockerignore', 'dockerfile', 'makefile'
]);

const ALLOWED_EXACT_NAMES = new Set([
  'dockerfile',
  'makefile',
  'procfile',
  '.gitignore',
  '.eslintrc',
  '.prettierrc',
  '.firebaserc',
  'firestore.rules',
  'storage.rules'
]);

const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

const SECRET_NAME_PATTERNS = [
  /^\.env(\..*)?$/, /\.env$/, /service[-_]?account.*\.json$/, /-firebase-adminsdk-.*\.json$/,
  /^credentials.*\.json$/, /^client_secret.*\.json$/, /\.(pem|key|p12|pfx|keystore|jks)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/, /^\.(npmrc|pypirc|netrc)$/, /\.secret(\.local)?$/,
  /^mcp_servers\.json$/, /^\.google_oauth_token\.json$/
];

const SECRET_CONTENT_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /AIza[0-9A-Za-z_-]{35}/,
  /gh[pousr]_[A-Za-z0-9]{36}/,
  /github_pat_[A-Za-z0-9_]{40,}/,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{32,}/,
  /AKIA[0-9A-Z]{16}/,
  /xox[baprs]-[0-9A-Za-z-]{20,}/,
  /"private_key_id"\s*:/
];

export function isSecretFileName(relPath) {
  const name = String(relPath || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  if (SAFE_ENV_TEMPLATES.has(name)) return false;
  return SECRET_NAME_PATTERNS.some((re) => re.test(name));
}

export function containsSecret(text) {
  return SECRET_CONTENT_PATTERNS.some((re) => re.test(String(text || '')));
}

export function shouldIncludePath(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.endsWith('/')) return false;

  const parts = normalized.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (IGNORED_DIRS.has(parts[i].toLowerCase())) return false;
  }

  const fileName = parts[parts.length - 1];
  const lowerName = fileName.toLowerCase();
  if (IGNORED_FILES.has(lowerName)) return false;
  if (isSecretFileName(lowerName)) return false;
  if (lowerName.endsWith('.min.js') || lowerName.endsWith('.min.css') || lowerName.endsWith('.map')) {
    return false;
  }
  if (ALLOWED_EXACT_NAMES.has(lowerName)) return true;

  const dotIdx = lowerName.lastIndexOf('.');
  if (dotIdx === -1) return false;
  const ext = lowerName.slice(dotIdx + 1);
  return ALLOWED_EXTENSIONS.has(ext);
}

function isLikelyBinaryText(str) {
  const sample = str.slice(0, 1024);
  for (let i = 0; i < sample.length; i++) {
    if (sample.charCodeAt(i) === 0) return true;
  }
  return false;
}

function formatBundle(sourceName, entries, skippedCount, secretFiles, maxChars = MAX_BUNDLE_CHARS) {
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const included = [];
  let truncatedCount = 0;
  let currentChars = 0;

  const headerBase =
    '=== ПРОЕКТ: ' +
    sourceName +
    ' ===\n' +
    'Файлов в дереве: ' +
    entries.length +
    ' (пропущено служебных/бинарных: ' +
    skippedCount +
    ')\n\n';
  currentChars += headerBase.length;

  const treeLines = entries.map((e) => ' - ' + e.path).join('\n');
  const treeBlock = '--- FILE TREE ---\n' + treeLines + '\n\n';
  currentChars += treeBlock.length;

  const bodyBlocks = [];
  for (const entry of entries) {
    const block = '--- FILE: ' + entry.path + ' ---\n' + entry.content.trimEnd() + '\n\n';
    if (currentChars + block.length > maxChars) {
      truncatedCount += 1;
      continue;
    }
    bodyBlocks.push(block);
    included.push(entry.path);
    currentChars += block.length;
  }

  let footer = '';
  if (truncatedCount > 0) {
    footer =
      '\n[Примечание: ' +
      truncatedCount +
      ' файлов не вошли из-за лимита ' +
      Math.round(maxChars / 1000) +
      ' КБ текста]\n';
  }

  return {
    secretFiles,
    sourceName,
    bundleText: headerBase + treeBlock + bodyBlocks.join('') + footer,
    totalFound: entries.length,
    includedCount: included.length,
    skippedCount,
    truncatedCount,
    charCount: currentChars
  };
}

export async function bundleFromFolderFileList(fileList, maxChars = MAX_BUNDLE_CHARS) {
  const files = Array.from(fileList || []);
  if (files.length === 0) throw new Error('Папка пуста');

  const firstRel = files[0].webkitRelativePath || files[0].name;
  const rootName = firstRel.includes('/') ? firstRel.split('/')[0] : 'folder';

  const entries = [];
  let skippedCount = 0;
  const secretFiles = [];

  for (const file of files) {
    const relPath = file.webkitRelativePath || file.name;
    if (isSecretFileName(relPath)) secretFiles.push(relPath);
    if (!shouldIncludePath(relPath) || file.size > MAX_SINGLE_FILE_BYTES) {
      skippedCount += 1;
      continue;
    }
    try {
      const text = await file.text();
      if (isLikelyBinaryText(text)) {
        skippedCount += 1;
        continue;
      }
      if (containsSecret(text)) {
        secretFiles.push(relPath);
        skippedCount += 1;
        continue;
      }
      entries.push({ path: relPath, content: text });
    } catch (_e) {
      skippedCount += 1;
    }
  }

  if (entries.length === 0) {
    throw new Error('В выбранной папке не найдено поддерживаемых текстовых файлов или исходников.');
  }

  return formatBundle(rootName, entries, skippedCount, secretFiles, maxChars);
}

export async function bundleFromZipFile(zipFile, maxChars = MAX_BUNDLE_CHARS) {
  const buffer = await zipFile.arrayBuffer();
  const unpacked = unzipSync(new Uint8Array(buffer));

  const entries = [];
  let skippedCount = 0;

  const secretFiles = [];

  for (const [relPath, uint8Data] of Object.entries(unpacked)) {
    if (isSecretFileName(relPath)) secretFiles.push(relPath);
    if (!shouldIncludePath(relPath) || uint8Data.byteLength > MAX_SINGLE_FILE_BYTES) {
      skippedCount += 1;
      continue;
    }
    try {
      const text = strFromU8(uint8Data);
      if (isLikelyBinaryText(text)) {
        skippedCount += 1;
        continue;
      }
      if (containsSecret(text)) {
        secretFiles.push(relPath);
        skippedCount += 1;
        continue;
      }
      entries.push({ path: relPath, content: text });
    } catch (_e) {
      skippedCount += 1;
    }
  }

  if (entries.length === 0) {
    throw new Error('В ZIP-архиве не найдено поддерживаемых текстовых файлов или исходников.');
  }

  return formatBundle(zipFile.name, entries, skippedCount, secretFiles, maxChars);
}