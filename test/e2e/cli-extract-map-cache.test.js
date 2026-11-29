/**
 * Story 075 — Extract page-map cache
 * Tests: cold run builds an extract map from LLM `_x` refs; warm run replays
 * xpaths from the live DOM with no extract LLM call and identical output.
 * The warm run's fake AI only has the plan response queued, so any extract
 * LLM call fails the run (500).
 */
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';
import { tmpdir } from 'os';
import { mkdtemp, rm, readFile } from 'fs/promises';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startFakeAIServerE2E } from '../helpers/fakeAIServerE2E.js';
import { startStaticServer } from '../helpers/staticServer.js';
import { expectExitOk } from '../helpers/expectExitOk.js';

const CWD = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function runIbr(args, env, stdinData) {
  return new Promise((done) => {
    const proc = spawn('node', ['src/index.js', ...args], {
      env: { ...process.env, ...env },
      cwd: CWD,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('close', code => done({ code, stdout, stderr }));
    proc.stdin.write(stdinData);
    proc.stdin.end();
  });
}

const BASE_ENV = {
  BROWSER_HEADLESS: 'true',
  BROWSER_SLOWMO: '0',
  BROWSER_TIMEOUT: '5000',
  INSTRUCTION_EXECUTION_DELAY_MS: '0',
  INSTRUCTION_EXECUTION_JITTER_MS: '0',
  PAGE_LOADING_DELAY_MS: '0',
  LOG_LEVEL: 'error',
};

// x indexes in test/fixtures/html/product-page.html (DomSimplifier order):
// HTML0 HEAD1 META2 TITLE3 BODY4 H1=5 SPAN#price=6 SPAN#rating=7
const COLD_EXTRACT = JSON.stringify([
  { title: 'Widget Pro', price: '$9.99', _x: { title: 5, price: 6 } },
]);

describe.skipIf(process.platform === 'win32')('cli extract page-map cache (story 075)', () => {
  let web;
  let tmp;

  beforeAll(async () => {
    web = await startStaticServer();
  }, 15000);

  afterAll(async () => {
    await web.close();
  });

  async function run(label, responses, extraEnv = {}) {
    const ai = await startFakeAIServerE2E(responses);
    const statsPath = resolve(tmp, `${label}-stats.json`);
    const outPath = resolve(tmp, `${label}-out.json`);
    try {
      const prompt =
        `url: ${web.baseUrl}/product-page.html\ninstructions:\n  - extract the title and price\n`;
      const r = await runIbr(
        ['--mode', 'dom', '--stats-json', statsPath, '-o', outPath],
        {
          ...BASE_ENV,
          OPENAI_API_KEY: 'test-key',
          OPENAI_BASE_URL: ai.baseUrl,
          CACHE_ENABLED: 'true',
          CACHE_DIR: resolve(tmp, 'cache'),
          ...extraEnv,
        },
        prompt,
      );
      expectExitOk(r);
      return {
        stats: JSON.parse(await readFile(statsPath, 'utf8')),
        output: await readFile(outPath, 'utf8'),
      };
    } finally {
      await ai.close();
    }
  }

  const plan = () => JSON.stringify({
    url: `${web.baseUrl}/product-page.html`,
    instructions: [{ name: 'extract', prompt: 'get the title and price' }],
  });

  it('cold run creates a map; warm run replays it with 0 extract tokens', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-map-'));
    try {
      const cold = await run('cold', [plan(), COLD_EXTRACT]);
      expect(cold.stats.map_created).toBeGreaterThanOrEqual(1);
      expect(cold.stats.map_reused).toBe(0);
      expect(cold.output).toContain('Widget Pro');
      expect(cold.output).not.toContain('_x');

      // Only the plan response is queued: an extract LLM call would 500.
      const warm = await run('warm', [plan()]);
      expect(warm.stats.map_reused).toBeGreaterThanOrEqual(1);
      expect(warm.stats.map_created).toBe(0);
      expect(warm.stats.cache.hits).toBeGreaterThanOrEqual(1);
      expect(warm.output).toBe(cold.output);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);
});
