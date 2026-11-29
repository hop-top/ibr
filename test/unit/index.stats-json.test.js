/**
 * Unit tests for the --stats-json surface in src/index.js:
 *   parseStatsFlag(argv), writeRunStats(cfg, stats), parseCliFlags consumption.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('playwright', () => ({ chromium: { launch: vi.fn() } }));
vi.mock('../../src/ai/provider.js', () => ({ createAIProvider: vi.fn() }));
vi.mock('../../src/Operations.js', () => ({ Operations: vi.fn() }));
vi.mock('../../src/utils/validation.js', () => ({
  validateEnvironmentVariables: vi.fn(),
  validateBrowserConfig: vi.fn(c => c),
}));
vi.mock('../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/utils/cookieImport.js', () => ({
  importCookies: vi.fn(),
  getSupportedCookieBrowsersHelpText: vi.fn(() => 'chrome, brave'),
}));
vi.mock('../../src/commands/snap.js', () => ({ runDomCommand: vi.fn() }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const { parseStatsFlag, writeRunStats, parseCliFlags } = await import('../../src/index.js');

const STATS = {
  tokenUsage: { prompt: 1, completion: 2, total: 3 },
  cache: { hits: 1, misses: 2, created: 3 },
  map_created: 0,
  map_reused: 0,
  map_family_reused: 0,
};

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('parseStatsFlag', () => {
  it('null when absent', () => {
    expect(parseStatsFlag(['prompt'])).toBeNull();
  });
  it('--stats-json <path>', () => {
    expect(parseStatsFlag(['--stats-json', '/tmp/s.json', 'p'])).toEqual({ path: '/tmp/s.json' });
  });
  it('--stats-json=<path>', () => {
    expect(parseStatsFlag(['--stats-json=/tmp/s.json'])).toEqual({ path: '/tmp/s.json' });
  });
  it('"-" means stdout', () => {
    expect(parseStatsFlag(['--stats-json', '-'])).toEqual({ path: '-' });
  });
  it('missing value throws CONFIG_ERROR', () => {
    let err;
    try { parseStatsFlag(['--stats-json']); } catch (e) { err = e; }
    expect(err?.code).toBe('CONFIG_ERROR');
    try { parseStatsFlag(['--stats-json', '--quiet']); } catch (e) { err = e; }
    expect(err?.code).toBe('CONFIG_ERROR');
  });
});

describe('parseCliFlags + --stats-json', () => {
  it('consumes flag + value so they never land in positionals; coexists with -o', () => {
    const saved = process.argv;
    process.argv = ['node', 'ibr', '--stats-json', '/tmp/s.json', '-o', '/tmp/o.json', 'the prompt'];
    try {
      const r = parseCliFlags();
      expect(r.args).toEqual(['the prompt']);
      expect(r.stats).toEqual({ path: '/tmp/s.json' });
      expect(r.output).toEqual({ path: '/tmp/o.json', format: 'json' });
    } finally {
      process.argv = saved;
    }
  });
});

describe('writeRunStats', () => {
  it('writes versioned JSON, creating parent dirs', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-stats-'));
    dirs.push(d);
    const p = path.join(d, 'a', 'b', 's.json');
    writeRunStats({ path: p }, STATS);
    expect(JSON.parse(fs.readFileSync(p, 'utf8'))).toEqual({ schemaVersion: 1, ...STATS });
  });
  it('"-" writes one JSON line to stdout', () => {
    const spy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    writeRunStats({ path: '-' }, STATS);
    const out = spy.mock.calls.map(c => c[0]).join('');
    expect(JSON.parse(out)).toEqual({ schemaVersion: 1, ...STATS });
    expect(out.endsWith('\n')).toBe(true);
  });
});
