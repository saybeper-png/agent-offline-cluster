import { describe, test, expect } from 'vitest';
import {
  sanitizeDomainList,
  resolveEffectivePythonNetConfig,
  PYTHON_FULL_NET_TTL_MS
} from '../../shared/constants.js';
import { buildDockerArgs } from '../../scripts/pythonRunner.js';

describe('Python Sandbox Network Modes (--internal allowlist + full TTL)', () => {
  test('sanitizeDomainList normalizes URLs, strips invalid hosts and deduplicates', () => {
    const list = sanitizeDomainList('https://WWW.CBR.RU/scripts/XML.asp\niss.moex.com:443\n127.0.0.1\nlocalhost\nwww.cbr.ru');
    expect(list).toEqual(['www.cbr.ru', 'iss.moex.com']);
  });

  test('resolveEffectivePythonNetConfig auto-expires full mode after TTL', () => {
    const now = 1_700_000_000_000;
    const active = resolveEffectivePythonNetConfig(
      { pythonNetMode: 'full', pythonNetFullUntil: now + PYTHON_FULL_NET_TTL_MS },
      now
    );
    expect(active.mode).toBe('full');
    expect(active.expired).toBe(false);

    const expired = resolveEffectivePythonNetConfig(
      { pythonNetMode: 'full', pythonNetFullUntil: now - 1 },
      now
    );
    expect(expired.mode).toBe('none');
    expect(expired.expired).toBe(true);
  });

  test('buildDockerArgs configures none, --internal allowlist with proxy, and bridge full modes', () => {
    const noneArgs = buildDockerArgs({ name: 'n', workDir: '/w', image: 'i', netMode: 'none' }).join(' ');
    expect(noneArgs).toContain('--network none');

    const allowArgs = buildDockerArgs({
      name: 'n',
      workDir: '/w',
      image: 'i',
      netMode: 'allowlist',
      networkName: 'aoc-sandbox-net',
      proxyUrl: 'http://aoc:tok@aoc-net-proxy:8888'
    }).join(' ');
    expect(allowArgs).toContain('--network aoc-sandbox-net');
    expect(allowArgs).toContain('HTTPS_PROXY=http://aoc:tok@aoc-net-proxy:8888');

    const fullArgs = buildDockerArgs({ name: 'n', workDir: '/w', image: 'i', netMode: 'full' }).join(' ');
    expect(fullArgs).toContain('--network bridge');
  });
});
