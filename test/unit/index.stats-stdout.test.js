/**
 * `--stats-json -` contract: stdout must be parseable JSON alone. The real
 * winston logger writes info/debug to stdout by default, so index.js reroutes
 * the console transport to stderr when stats target is "-".
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('playwright', () => ({ chromium: { launch: vi.fn() } }));
vi.mock('../../src/ai/provider.js', () => ({ createAIProvider: vi.fn() }));
vi.mock('../../src/Operations.js', () => ({ Operations: vi.fn() }));
vi.mock('../../src/utils/validation.js', () => ({
  validateEnvironmentVariables: vi.fn(),
  validateBrowserConfig: vi.fn(c => c),
}));
vi.mock('../../src/utils/cookieImport.js', () => ({
  importCookies: vi.fn(),
  getSupportedCookieBrowsersHelpText: vi.fn(() => 'chrome'),
}));
vi.mock('../../src/commands/snap.js', () => ({ runDomCommand: vi.fn() }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const { default: logger } = await import('../../src/utils/logger.js');
const { writeRunStats, routeLogsToStderr } = await import('../../src/index.js');

afterEach(() => vi.restoreAllMocks());

describe('--stats-json - : stdout is JSON alone', () => {
  it('logger output goes to stderr, stats to stdout', async () => {
    const out = [];
    const err = [];
    // winston's Console transport writes via console._stdout/_stderr.
    const capture = (arr) => c => { arr.push(String(c)); return true; };
    // Spy each distinct stream object once (console._stdout may or may not be process.stdout).
    for (const st of new Set([process.stdout, console._stdout])) vi.spyOn(st, 'write').mockImplementation(capture(out));
    for (const st of new Set([process.stderr, console._stderr])) vi.spyOn(st, 'write').mockImplementation(capture(err));

    routeLogsToStderr();
    logger.info('Extracted data:\n[]');
    logger.debug('dbg');
    logger.info('Token usage summary', { promptTokens: 1 });
    await new Promise(r => setTimeout(r, 50)); // winston logs asynchronously
    writeRunStats({ path: '-' }, {
      tokenUsage: { prompt: 1, completion: 1, total: 2 },
      cache: { hits: 0, misses: 0, created: 0 },
      map_created: 0,
      map_reused: 0,
    });

    expect(() => JSON.parse(out.join(''))).not.toThrow();
    expect(JSON.parse(out.join('')).schemaVersion).toBe(1);
    expect(err.join('')).toMatch(/Token usage summary/);
  });
});
