/**
 * Story 018 — browser launch timeout (BROWSER_LAUNCH_TIMEOUT_MS).
 *
 * A fake browser executable that never opens its debugging endpoint must not
 * hang ibr: it exits 1 with BROWSER_LAUNCH_TIMEOUT, names the step, includes
 * the browser's stderr tail, and leaves no orphaned browser process.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function runIbr(args, env = {}) {
  return new Promise((resolve) => {
    const proc = spawn('node', ['src/index.js', ...args], {
      env: { ...process.env, ...env },
      cwd: CWD,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const BASE_ENV = {
  OPENAI_API_KEY: 'test-key',
  BROWSER_HEADLESS: 'true',
  BROWSER_SLOWMO: '0',
  CACHE_ENABLED: 'false',
  LOG_LEVEL: 'error',
  AI_PROVIDER: 'openai',
};
const PROMPT = 'go to http://127.0.0.1:9/ and extract the title';

describe('browser launch timeout', () => {
  let dir;
  let fake;
  let pidFile;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-fake-browser-'));
    pidFile = path.join(dir, 'pid');
    // Node script = never-ready browser (portable body); thin sh shim execs it.
    const body = path.join(dir, 'fake-browser.cjs');
    fs.writeFileSync(
      body,
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
      "process.stderr.write('fake-browser: waiting for display\\n');\n" +
      'setInterval(() => {}, 60000);\n',
    );
    fake = path.join(dir, 'fake-browser.sh');
    fs.writeFileSync(
      fake,
      `#!/bin/sh\nexec "${process.execPath}" "${body}"\n`,
      { mode: 0o755 },
    );
  });

  afterAll(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    } catch { /* none */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Windows: Playwright spawns executablePath with shell:false, so a script
  // shim (.sh/.cmd/.bat) cannot be the browser (EINVAL/ENOENT before any hang)
  // and node.exe rejects Chromium's flags. No portable never-ready fake
  // executable exists there; the win32 cleanup logic is unit-tested instead
  // (killChildProcesses in test/unit/browser/launchTimeout.test.js).
  it.skipIf(process.platform === 'win32')('fails fast with BROWSER_LAUNCH_TIMEOUT, stderr tail, and no orphan', async () => {
    const started = Date.now();
    const result = await runIbr([PROMPT], {
      ...BASE_ENV,
      BROWSER_EXECUTABLE_PATH: fake,
      BROWSER_CHANNEL: '',
      BROWSER_TIMEOUT: '120000', // Playwright's own bound must not be what fires
      BROWSER_LAUNCH_TIMEOUT_MS: '3000',
    });
    expect(Date.now() - started).toBeLessThan(30000);
    expect(result.code).toBe(1);
    const m = result.stderr.match(/\{"error":\{.*"code":"BROWSER_LAUNCH_TIMEOUT".*\}\}/s);
    expect(m).toBeTruthy();
    const err = JSON.parse(m[0].split('\n').find((l) => l.startsWith('{"error"')));
    expect(err.error.code).toBe('BROWSER_LAUNCH_TIMEOUT');
    expect(err.error.message).toMatch(/during step "resolve-browser\/launch:chromium-launch"/);
    expect(err.error.message).toContain(fake);
    expect(err.error.message).toContain('fake-browser: waiting for display');
    expect(err.error.message).not.toContain('test-key');

    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 500));
    expect(alive(pid)).toBe(false);
  }, 60000);

  it('invalid BROWSER_LAUNCH_TIMEOUT_MS fails with CONFIG_ERROR', async () => {
    const result = await runIbr([PROMPT], {
      ...BASE_ENV,
      BROWSER_LAUNCH_TIMEOUT_MS: 'soon',
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/"code":"CONFIG_ERROR"/);
    expect(result.stderr).toMatch(/BROWSER_LAUNCH_TIMEOUT_MS/);
  }, 30000);
});
