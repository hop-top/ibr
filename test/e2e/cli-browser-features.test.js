/**
 * E2E tests for browser features:
 *   1. snap current — BROWSER_REUSE_PAGE + url "current"
 *   2. popup preemptive switch — auto-switch context
 *   3. strict mode scoping — disambiguate identical links
 */
import { spawn } from 'child_process';
import {
  existsSync, mkdtempSync, readFileSync, rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { resolve, dirname, join } from 'path';
import { chromium } from 'playwright';
import {
  describe, it, expect, beforeAll, afterAll,
} from 'vitest';
import { startFromCassette } from './helpers/vcr.js';
import { startStaticServer } from '../helpers/staticServer.js';
import { expectExitOk } from '../helpers/expectExitOk.js';

const CWD = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../..',
);

function runIbr(args, env = {}) {
  return new Promise((res) => {
    const proc = spawn(
      'node',
      ['src/index.js', ...args],
      {
        env: { ...process.env, ...env },
        cwd: CWD,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('close', code => {
      res({ code: code ?? 1, stdout, stderr });
    });
    proc.stdin.end();
  });
}

const BASE_ENV = {
  BROWSER_HEADLESS: 'true',
  BROWSER_SLOWMO: '0',
  BROWSER_TIMEOUT: '10000',
  CACHE_ENABLED: 'false',
  INSTRUCTION_EXECUTION_DELAY_MS: '0',
  INSTRUCTION_EXECUTION_JITTER_MS: '0',
  PAGE_LOADING_DELAY_MS: '0',
  LOG_LEVEL: 'error',
  OPENAI_API_KEY: 'test-key',
  XRR_MODE: 'passthrough',
};

// ─── snap current ──────────────────────────────────

/**
 * Launch Playwright's bundled Chromium headless (persistent context in a temp
 * user-data-dir) with a CDP port and `url` loaded in a tab — the "connected
 * browser with an open page" that BROWSER_REUSE_PAGE + "current" is
 * documented for. Playwright owns launch and page-load readiness; port 0
 * lets Chromium pick a free port, read back from DevToolsActivePort. ibr
 * attaches as a second CDP client while this handle stays open.
 */
async function launchCdpChromium(url, { timeoutMs = 20000 } = {}) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'ibr-cdp-'));
  let context;
  const close = async () => {
    await context?.close().catch(() => {});
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: true,
      args: ['--remote-debugging-port=0'],
      timeout: timeoutMs,
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });

    const portFile = join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    let wsEndpoint;
    while (!wsEndpoint) {
      if (Date.now() > deadline) {
        throw new Error(`No DevToolsActivePort in ${userDataDir} after ${timeoutMs} ms`);
      }
      if (existsSync(portFile)) {
        const [port, wsPath] = readFileSync(portFile, 'utf8').trim().split('\n');
        if (port && wsPath) wsEndpoint = `ws://127.0.0.1:${port}${wsPath}`;
      }
      if (!wsEndpoint) await new Promise(r => setTimeout(r, 100));
    }
    return { wsEndpoint, close };
  } catch (err) {
    await close();
    throw err;
  }
}

describe('snap current (BROWSER_REUSE_PAGE)', () => {
  let web;
  let cdp;

  beforeAll(async () => {
    web = await startStaticServer();
    cdp = await launchCdpChromium(`${web.baseUrl}/alias-settings.html`);
  }, 30000);

  afterAll(async () => {
    await cdp?.close();
    await web?.close();
  });

  it(
    'snap with url "current" reuses the CDP-connected page and outputs its DOM',
    async () => {
      const result = await runIbr(
        ['snap', 'current'],
        {
          ...BASE_ENV,
          BROWSER_CDP_URL: cdp.wsEndpoint,
          BROWSER_REUSE_PAGE: 'true',
          OPENAI_API_KEY: '',
        },
      );
      expectExitOk(result);
      expect(result.stdout).toContain('=== DOM Tree ===');
      expect(result.stdout).toContain('Email Aliases');
    },
    30000,
  );

  it(
    'snap with url "current" and no connected browser fails with CONFIG_ERROR',
    async () => {
      const result = await runIbr(
        ['snap', 'current'],
        {
          ...BASE_ENV,
          BROWSER_CDP_URL: '',
          BROWSER_REUSE_PAGE: 'true',
          OPENAI_API_KEY: '',
        },
      );
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain('=== DOM Tree ===');
      expect(result.stderr).toContain('"code":"CONFIG_ERROR"');
      expect(result.stderr).toContain('BROWSER_CDP_URL');
      expect(result.stderr).not.toContain('invalid URL');
    },
    30000,
  );

  it(
    'snap normal URL still navigates and returns content',
    async () => {
      const result = await runIbr(
        ['snap', `${web.baseUrl}/alias-settings.html`],
        {
          ...BASE_ENV,
          OPENAI_API_KEY: '',
        },
      );
      expectExitOk(result);
      expect(result.stdout).toContain('=== DOM Tree ===');
      expect(result.stdout).toContain('Email Aliases');
    },
    30000,
  );
});

// ─── popup preemptive switch ───────────────────────

describe('popup preemptive switch', () => {
  let web, ai;

  beforeAll(async () => {
    web = await startStaticServer();
    ai = await startFromCassette(
      'browser-popup-switch',
      { SERVER_URL: web.baseUrl },
    );
  }, 15000);

  afterAll(async () => {
    await ai.close();
    await web.close();
  });

  it(
    'auto-switches to popup after click opens new window',
    async () => {
      const prompt = [
        `url: ${web.baseUrl}/alias-settings.html`,
        'instructions:',
        '  - click Add another email address',
        '  - fill the Name field with Test',
        '  - fill the Email field with test@example.com',
      ].join('\n');

      const result = await runIbr(
        [prompt],
        {
          ...BASE_ENV,
          LOG_LEVEL: 'info',
          OPENAI_BASE_URL: ai.baseUrl,
        },
      );

      const combined = result.stdout + result.stderr;
      // Should detect and switch to popup
      expect(combined).toMatch(
        /[Ss]witching to popup/,
      );
      expectExitOk(result);
    },
    60000,
  );
});

// ─── strict mode scoping ──────────────────────────

describe('strict mode scoping', () => {
  let web, ai;

  beforeAll(async () => {
    web = await startStaticServer();
    ai = await startFromCassette(
      'browser-strict-scoping',
      { SERVER_URL: web.baseUrl },
    );
  }, 15000);

  afterAll(async () => {
    await ai.close();
    await web.close();
  });

  it(
    'disambiguates identical links using prompt context',
    async () => {
      const prompt = [
        `url: ${web.baseUrl}/alias-settings.html`,
        'instructions:',
        '  - click delete next to test@example.com',
      ].join('\n');

      const result = await runIbr(
        [prompt],
        {
          ...BASE_ENV,
          LOG_LEVEL: 'info',
          OPENAI_BASE_URL: ai.baseUrl,
        },
      );

      const combined = result.stdout + result.stderr;
      // Should log scoping message when multiple
      // matches are found
      expect(combined).toMatch(
        /[Mm]ultiple matches.*scoped to prompt/,
      );
      expectExitOk(result);
    },
    60000,
  );
});
