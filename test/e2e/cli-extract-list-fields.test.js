/**
 * Story 075 — list-valued extract fields + map skip reasons.
 * Cold run maps a tags field (array of refs) per row; warm run on a page with
 * different tag counts replays with no extract LLM call. A value that matches
 * no node surfaces map_skipped in stats and a log line on stderr.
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

// x indexes in rows-tags-a.html: HTML0 HEAD1 META2 TITLE3 BODY4 UL5 then per row:
// LI, A, SPAN... => row1 LI6 A7 S8 S9 | row2 LI10 A11 S12 S13 S14 | row3 LI15 A16 S17 S18
const COLD_ROWS = JSON.stringify([
  { name: 'Alpha', tags: ['js', 'css'], _x: { name: 7, tags: [8, 9] } },
  { name: 'Beta', tags: ['go', 'rust', 'zig'], _x: { name: 11, tags: [12, 13, 14] } },
  { name: 'Gamma', tags: ['py', 'sql'], _x: { name: 16, tags: [17, 18] } },
]);

describe.skipIf(process.platform === 'win32')('cli extract list-valued fields (story 075)', () => {
  const routes = { '/items/tags': 'rows-tags-a.html' };
  let web;
  let tmp;

  beforeAll(async () => { web = await startStaticServer({ routes }); }, 15000);
  afterAll(async () => { await web.close(); });

  async function run(label, responses, { statsToStdout = false } = {}) {
    const ai = await startFakeAIServerE2E(responses);
    const statsPath = resolve(tmp, `${label}-stats.json`);
    const outPath = resolve(tmp, `${label}-out.json`);
    try {
      const prompt = `url: ${web.baseUrl}/items/tags\ninstructions:\n  - extract name and tags of every row\n`;
      const r = await runIbr(
        ['--mode', 'dom', '--stats-json', statsToStdout ? '-' : statsPath, '-o', outPath],
        {
          ...BASE_ENV,
          OPENAI_API_KEY: 'test-key',
          OPENAI_BASE_URL: ai.baseUrl,
          CACHE_ENABLED: 'true',
          CACHE_DIR: resolve(tmp, 'cache'),
        },
        prompt,
      );
      expectExitOk(r);
      const stats = statsToStdout
        ? JSON.parse(r.stdout.slice(r.stdout.indexOf('{')))
        : JSON.parse(await readFile(statsPath, 'utf8'));
      return { stats, stderr: r.stderr, output: await readFile(outPath, 'utf8') };
    } finally {
      await ai.close();
    }
  }

  const plan = () => JSON.stringify({
    url: `${web.baseUrl}/items/tags`,
    instructions: [{ name: 'extract', prompt: 'get name and tags of every row' }],
  });

  it('cold maps tag lists; warm replays arrays of different lengths with no LLM call', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-tags-'));
    try {
      routes['/items/tags'] = 'rows-tags-a.html';
      const cold = await run('cold', [plan(), COLD_ROWS]);
      expect(cold.stats.map_created).toBe(1);
      expect(cold.stats.map_skipped).toEqual([]);
      expect(JSON.parse(cold.output)[0][1].tags).toEqual(['go', 'rust', 'zig']);

      routes['/items/tags'] = 'rows-tags-b.html';
      const warm = await run('warm', [plan()]);
      expect(warm.stats.map_reused).toBe(1);
      expect(warm.stats.map_created).toBe(0);
      expect(warm.stats.map_skipped).toEqual([]);
      const rows = JSON.parse(warm.output)[0];
      expect(rows).toEqual([
        { name: 'Delta', tags: ['a', 'b', 'c'] },
        { name: 'Epsilon', tags: ['d', 'e'] },
        { name: 'Zeta', tags: ['f', 'g', 'h', 'i'] },
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);

  it('value matching no node: no map, map_skipped in stats, reason line on stderr', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-skip-'));
    try {
      routes['/items/tags'] = 'rows-tags-a.html';
      const bad = JSON.stringify([
        { name: 'Alpha', tags: ['js', 'NOT-ON-PAGE'], _x: { name: 7, tags: [8, 9] } },
      ]);
      const r = await run('skip', [plan(), bad], { statsToStdout: true });
      expect(r.stats.map_created).toBe(0);
      expect(r.stats.map_skipped).toEqual([{ step: 0, reason: 'value_not_found' }]);
      expect(r.stderr).toMatch(/extract map skipped \(step 0\): value_not_found/);
      expect(r.stderr).toContain('field "tags" element 1 value not found in node text/attributes');
      expect(r.output).toContain('NOT-ON-PAGE');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);
});
