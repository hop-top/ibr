/**
 * --extract-family / --no-extract-family flag surface in src/index.js:
 * parseCliFlags tri-state (true / false / undefined) and getOperationOptions.
 * Flag overrides CACHE_EXTRACT_FAMILY (env resolved inside Operations).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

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

const { parseCliFlags, getOperationOptions } = await import('../../src/index.js');

const saved = process.argv;
afterEach(() => { process.argv = saved; });
const parse = (...a) => { process.argv = ['node', 'src/index.js', ...a]; return parseCliFlags(); };

describe('--extract-family flag', () => {
  it('absent => undefined (env decides)', () => {
    expect(parse('prompt').extractFamily).toBeUndefined();
  });
  it('--extract-family => true, not left in positionals', () => {
    const r = parse('--extract-family', 'prompt');
    expect(r.extractFamily).toBe(true);
    expect(r.args).toEqual(['prompt']);
  });
  it('--no-extract-family => false', () => {
    const r = parse('--no-extract-family', 'prompt');
    expect(r.extractFamily).toBe(false);
    expect(r.args).toEqual(['prompt']);
  });
  it('last one wins', () => {
    expect(parse('--extract-family', '--no-extract-family', 'p').extractFamily).toBe(false);
    expect(parse('--no-extract-family', '--extract-family', 'p').extractFamily).toBe(true);
  });
});

describe('getOperationOptions extractFamily', () => {
  it('omitted when undefined', () => {
    expect('extractFamily' in getOperationOptions('auto')).toBe(false);
  });
  it('passes through true/false', () => {
    expect(getOperationOptions('auto', false, false, false, true).extractFamily).toBe(true);
    expect(getOperationOptions('auto', false, false, false, false).extractFamily).toBe(false);
  });
});

describe('--value-attrs flag', () => {
  it('absent => undefined (env decides)', () => {
    expect(parse('prompt').valueAttrs).toBeUndefined();
  });
  it('--value-attrs / --no-value-attrs, not left in positionals, last wins', () => {
    const r = parse('--value-attrs', 'prompt');
    expect(r.valueAttrs).toBe(true);
    expect(r.args).toEqual(['prompt']);
    expect(parse('--no-value-attrs', 'p').valueAttrs).toBe(false);
    expect(parse('--value-attrs', '--no-value-attrs', 'p').valueAttrs).toBe(false);
  });
  it('getOperationOptions passes through only when set', () => {
    expect('valueAttrs' in getOperationOptions('auto')).toBe(false);
    expect(getOperationOptions('auto', false, false, false, undefined, true).valueAttrs).toBe(true);
  });
});
