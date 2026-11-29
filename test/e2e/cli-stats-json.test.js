/**
 * Story 013 — Token usage reporting: --stats-json
 * Tests: `--stats-json <file>` writes a schemaVersion 1 doc;
 *        `--stats-json -` leaves stdout parseable as a single JSON document.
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

describe.skipIf(process.platform === 'win32')('cli --stats-json (story 013)', () => {
  let web;
  let cacheDir;
  let ai;
  let env;
  let prompt;

  beforeAll(async () => {
    web = await startStaticServer();
    cacheDir = await mkdtemp(resolve(tmpdir(), 'ibr-stats-'));
    const plan = JSON.stringify({
      url: `${web.baseUrl}/product-page.html`,
      instructions: [{ name: 'extract', prompt: 'get the title' }],
    });
    ai = await startFakeAIServerE2E([plan, JSON.stringify([{ text: 'Widget Pro' }])]);
    prompt = `url: ${web.baseUrl}/product-page.html\ninstructions:\n  - extract the title\n`;
    env = {
      ...BASE_ENV,
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: ai.baseUrl,
      CACHE_DIR: cacheDir,
    };
  }, 15000);

  afterAll(async () => {
    await ai?.close();
    await web?.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  it('--stats-json <file> writes a schemaVersion 1 document', async () => {
    const out = resolve(cacheDir, 'stats.json');
    const r = await runIbr(['--mode', 'dom', '--stats-json', out], env, prompt);
    expectExitOk(r);
    const doc = JSON.parse(await readFile(out, 'utf8'));
    expect(doc.schemaVersion).toBe(1);
    expect(Number.isInteger(doc.tokenUsage.total)).toBe(true);
    expect(doc.tokenUsage.total).toBeGreaterThan(0);
    expect(doc.tokenUsage.prompt).toBeGreaterThan(0);
    expect(doc.tokenUsage.completion).toBeGreaterThan(0);
    expect(doc.cache).toEqual(
      expect.objectContaining({
        hits: expect.any(Number),
        misses: expect.any(Number),
        created: expect.any(Number),
      }),
    );
    expect(doc).toHaveProperty('map_created');
    expect(doc).toHaveProperty('map_reused');
  }, 60000);

  it('--stats-json - leaves stdout as a single parseable JSON document', async () => {
    const plan = JSON.stringify({
      url: `${web.baseUrl}/product-page.html`,
      instructions: [{ name: 'extract', prompt: 'get the title' }],
    });
    const localAi = await startFakeAIServerE2E([plan, JSON.stringify([{ text: 'Widget Pro' }])]);
    try {
      const r = await runIbr(
        ['--mode', 'dom', '--stats-json', '-'],
        { ...env, OPENAI_BASE_URL: localAi.baseUrl, CACHE_ENABLED: 'false' },
        prompt,
      );
      expectExitOk(r);
      const doc = JSON.parse(r.stdout);
      expect(doc.schemaVersion).toBe(1);
      expect(Number.isInteger(doc.tokenUsage.total)).toBe(true);
    } finally {
      await localAi.close();
    }
  }, 60000);
});
