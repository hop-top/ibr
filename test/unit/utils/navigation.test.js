import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

vi.mock('../../../src/utils/logger.js');

import logger from '../../../src/utils/logger.js';
import { navigateAndSettle } from '../../../src/utils/navigation.js';
import { NAV_SETTLE_MS } from '../../../src/utils/constants.js';

function timeoutError(msg = 'page.waitForLoadState: Timeout 3000ms exceeded.') {
  const err = new Error(msg);
  err.name = 'TimeoutError';
  return err;
}

function makePage() {
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
  };
}

// Import constants.js in a fresh Node process with the given env.
function settleMsWithEnv(env) {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const childEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(childEnv)) if (v === null) delete childEnv[k];
  const out = execFileSync(process.execPath, ['--input-type=module'], {
    input: "import('./src/utils/constants.js').then(m => process.stdout.write(String(m.NAV_SETTLE_MS)));",
    encoding: 'utf-8',
    env: childEnv,
    cwd: root,
  });
  return Number(out);
}

describe('navigateAndSettle', () => {
  let page;

  beforeEach(() => {
    vi.clearAllMocks();
    page = makePage();
  });

  it('navigates with waitUntil load, not networkidle', async () => {
    await navigateAndSettle(page, 'https://example.com');
    expect(page.goto).toHaveBeenCalledWith('https://example.com', { waitUntil: 'load' });
  });

  it('then waits for networkidle bounded by the settle cap', async () => {
    await navigateAndSettle(page, 'https://example.com');
    expect(page.waitForLoadState).toHaveBeenCalledWith('networkidle', { timeout: NAV_SETTLE_MS });
    expect(page.goto.mock.invocationCallOrder[0])
      .toBeLessThan(page.waitForLoadState.mock.invocationCallOrder[0]);
  });

  it('honours an explicit settleMs', async () => {
    await navigateAndSettle(page, 'https://example.com', { settleMs: 250 });
    expect(page.waitForLoadState).toHaveBeenCalledWith('networkidle', { timeout: 250 });
  });

  it('skips the settle wait when settleMs is 0', async () => {
    await navigateAndSettle(page, 'https://example.com', { settleMs: 0 });
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.waitForLoadState).not.toHaveBeenCalled();
  });

  it('swallows a settle timeout and logs it at debug', async () => {
    page.waitForLoadState.mockRejectedValue(timeoutError());
    await expect(navigateAndSettle(page, 'https://example.com')).resolves.toBeUndefined();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringMatching(/settle/i),
      expect.objectContaining({ url: 'https://example.com' }),
    );
  });

  it('propagates a non-timeout settle error', async () => {
    page.waitForLoadState.mockRejectedValue(new Error('Target page, context or browser has been closed'));
    await expect(navigateAndSettle(page, 'https://example.com')).rejects.toThrow(/closed/);
  });

  it('propagates a goto failure and does not settle', async () => {
    page.goto.mockRejectedValue(new Error('net::ERR_NAME_NOT_RESOLVED'));
    await expect(navigateAndSettle(page, 'https://nope.invalid')).rejects.toThrow('ERR_NAME_NOT_RESOLVED');
    expect(page.waitForLoadState).not.toHaveBeenCalled();
  });

  it('propagates a goto timeout (load never fires)', async () => {
    page.goto.mockRejectedValue(timeoutError('page.goto: Timeout 30000ms exceeded.'));
    await expect(navigateAndSettle(page, 'https://example.com')).rejects.toThrow(/Timeout 30000ms/);
  });
});

describe('NAV_SETTLE_MS', () => {
  it('defaults to 3000', () => {
    expect(settleMsWithEnv({ BROWSER_SETTLE_MS: null })).toBe(3000);
  });

  it('is overridden by BROWSER_SETTLE_MS', () => {
    expect(settleMsWithEnv({ BROWSER_SETTLE_MS: '750' })).toBe(750);
  });

  it('accepts 0 (settle disabled)', () => {
    expect(settleMsWithEnv({ BROWSER_SETTLE_MS: '0' })).toBe(0);
  });

  it('falls back to default on garbage', () => {
    expect(settleMsWithEnv({ BROWSER_SETTLE_MS: 'abc' })).toBe(3000);
    expect(settleMsWithEnv({ BROWSER_SETTLE_MS: '-5' })).toBe(3000);
  });
});
