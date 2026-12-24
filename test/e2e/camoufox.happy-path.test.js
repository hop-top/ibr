/**
 * E2E happy path for the Camoufox backend (firefox-launch).
 *
 * GATED: runs only when BROWSER_E2E=camoufox. Needs a user-installed camoufox
 * package (Node >= 22.15) with a fetched browser build; point
 * CAMOUFOX_MODULE_PATH at the package dir when it is not resolvable from the
 * repo (e.g. a global install). Nothing here downloads Camoufox.
 *
 * Run with:
 *   BROWSER_E2E=camoufox node node_modules/vitest/vitest.mjs run \
 *     --config test/vitest.config.js \
 *     test/e2e/camoufox.happy-path.test.js
 *
 * Pages come from test/helpers/staticServer.js; AI from the fake
 * OpenAI-compatible server. See docs/testing-camoufox.md.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

import { startStaticServer } from '../helpers/staticServer.js';
import { startFakeAIServerE2E } from '../helpers/fakeAIServerE2E.js';
import { expectExitOk } from '../helpers/expectExitOk.js';

const E2E_ENABLED = process.env.BROWSER_E2E === 'camoufox' && process.platform !== 'win32';
const CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

if (!E2E_ENABLED) {
  // eslint-disable-next-line no-console
  console.info('Camoufox e2e tests skipped. Enable with: BROWSER_E2E=camoufox pnpm run test:e2e');
}

// Cold Camoufox launch runs a host GPU probe first (8-14 s measured).
const LAUNCH_TIMEOUT_MS = '30000';

/** Env without the suite's playwright-chromium pin. */
function envWithoutChannel(extra = {}) {
  const env = { ...process.env, BROWSER_TIMEOUT: LAUNCH_TIMEOUT_MS, ...extra };
  if (!('BROWSER_CHANNEL' in extra)) delete env.BROWSER_CHANNEL;
  return env;
}

function runIbr(args, env) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [path.join(CWD, 'src/index.js'), ...args], {
      env,
      cwd: CWD,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function ndjson(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function resolvedEvent(stderr) {
  return ndjson(stderr).find((e) => e.event === 'browser.resolved') ?? null;
}

(E2E_ENABLED ? describe : describe.skip)('e2e: camoufox happy path', () => {
  let web;
  let handle = null;

  beforeAll(async () => {
    web = await startStaticServer();
    const { probeInstalled } = await import('../../src/browser/launchers/camoufox-launch.js');
    if (!(await probeInstalled(process.env))) {
      throw new Error(
        'BROWSER_E2E=camoufox but Camoufox is not installed (npm i -g camoufox && camoufox fetch; ' +
          'set CAMOUFOX_MODULE_PATH if the package is not resolvable from the repo).',
      );
    }
  }, 30_000);

  afterAll(async () => {
    await web?.close();
  });

  afterEach(async () => {
    if (handle) {
      try { await handle.close(); } catch { /* noop */ }
      handle = null;
    }
  });

  it('1. BROWSER_CHANNEL=camoufox → resolve, launch, goto, read, close; browser.resolved says camoufox', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write');
    let events;
    try {
      const { resolveBrowser } = await import('../../src/browser/index.js');
      handle = await resolveBrowser(envWithoutChannel({ BROWSER_CHANNEL: 'camoufox' }), {
        headless: true,
        timeout: Number(LAUNCH_TIMEOUT_MS),
      });
    } finally {
      events = stderrSpy.mock.calls.flatMap((c) => ndjson(String(c[0])));
      stderrSpy.mockRestore();
    }
    expect(events.find((e) => e.event === 'browser.resolved')).toMatchObject({
      channel: 'camoufox',
      kind: 'firefox-launch',
    });
    expect(handle.kind).toBe('firefox-launch');
    expect(handle.ownership).toBe('launch');

    const context = handle.context ?? (await handle.browser.newContext());
    const page = await context.newPage();
    await page.goto(`${web.baseUrl}/product-page.html`);
    expect(await page.title()).toBe('Product Page');
    expect(await page.locator('#price').textContent()).toBe('$9.99');
    expect(await page.evaluate(() => navigator.userAgent)).toMatch(/Firefox\//);

    await handle.close();
    handle = null;
  }, 90_000);

  it('2. implicit default (no BROWSER_CHANNEL) → ibr CLI extracts on Camoufox; nothing from Camoufox on stdout', async () => {
    const pageUrl = `${web.baseUrl}/product-page.html`;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-camoufox-e2e-'));
    const outFile = path.join(outDir, 'result.json');
    const ai = await startFakeAIServerE2E([
      JSON.stringify({ url: pageUrl, instructions: [{ name: 'extract', prompt: 'get the price' }] }),
      JSON.stringify([{ price: '$9.99' }]),
    ]);
    try {
      const result = await runIbr(
        [`url: ${pageUrl}\ninstructions:\n  - extract the price`, '--output', outFile],
        envWithoutChannel({
          OPENAI_API_KEY: 'test-key',
          OPENAI_BASE_URL: ai.baseUrl,
          AI_PROVIDER: 'openai',
          LOG_LEVEL: 'error',
          CACHE_ENABLED: 'false',
          BROWSER_HEADLESS: 'true',
        }),
      );
      expectExitOk(result);
      expect(resolvedEvent(result.stderr)).toMatchObject({
        event: 'browser.resolved',
        channel: 'camoufox',
        source: 'default',
        kind: 'firefox-launch',
      });
      expect(fs.readFileSync(outFile, 'utf8')).toContain('$9.99');
      expect(result.stdout).not.toMatch(/Skipping unknown patch|Cleaning old data|Fetching Camoufox|Downloading package/);
    } finally {
      await ai.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});
