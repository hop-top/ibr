/**
 * `ibr browser pull playwright-chromium` for real: downloads Playwright's
 * pinned chromium-headless-shell into a temp PLAYWRIGHT_BROWSERS_PATH, then
 * checks `browser which --json` and that a second pull does nothing.
 *
 * Needs the network, so it only runs with IBR_TEST_NETWORK=1; the default
 * `npm test` stays offline. Launches no browser.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../../src/index.js', import.meta.url));
const enabled = process.env.IBR_TEST_NETWORK === '1';

let scratch;
let browsersPath;

function ibr(args) {
  const res = spawnSync(process.execPath, [ENTRY, ...args], {
    cwd: scratch,
    env: { ...process.env, BROWSER_CHANNEL: 'playwright-chromium', PLAYWRIGHT_BROWSERS_PATH: browsersPath },
    encoding: 'utf8',
    timeout: 600_000,
  });
  return res;
}

// The installer's progress goes to stderr: stdout is the JSON line alone.
function onlyJsonLine(stdout) {
  const lines = stdout.trim().split('\n');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
}

describe.runIf(enabled)('browser pull playwright-chromium (network)', () => {
  beforeAll(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-pull-it-'));
    browsersPath = path.join(scratch, 'ms-playwright');
  });

  afterAll(() => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('installs only the pinned headless-shell, reports it, and is idempotent', () => {
    const first = ibr(['browser', 'pull', 'playwright-chromium', '--json']);
    expect(first.status, first.stderr).toBe(0);
    const pulled = onlyJsonLine(first.stdout);
    expect(pulled).toMatchObject({
      event: 'browser.pull.complete',
      channel: 'playwright-chromium',
      browser: 'chromium-headless-shell',
      browsersPath,
    });
    expect(pulled.executablePath.startsWith(path.join(browsersPath, `chromium_headless_shell-${pulled.revision}`))).toBe(true);
    expect(fs.existsSync(pulled.executablePath)).toBe(true);

    const browserDirs = fs.readdirSync(browsersPath).filter((d) => !d.startsWith('.') && !d.startsWith('__'));
    expect(browserDirs).toEqual([`chromium_headless_shell-${pulled.revision}`]);

    const which = ibr(['browser', 'which', '--json']);
    expect(which.status, which.stderr).toBe(0);
    expect(JSON.parse(which.stdout).record).toMatchObject({
      bundled: true,
      executablePath: pulled.executablePath,
      revision: pulled.revision,
      installed: true,
    });

    const second = ibr(['browser', 'pull', 'playwright-chromium', '--json']);
    expect(second.status, second.stderr).toBe(0);
    expect(onlyJsonLine(second.stdout)).toMatchObject({
      event: 'browser.pull.skipped',
      revision: pulled.revision,
      executablePath: pulled.executablePath,
    });
  }, 600_000);
});
