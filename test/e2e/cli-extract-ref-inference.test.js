/**
 * Story 075 — deterministic source-ref inference.
 * The fake LLM returns extract values without `_x` refs; ibr resolves them by
 * exact value search over the live DOM, builds the map, and the warm run
 * replays with no extract LLM call. Generic or duplicated values are never
 * guessed: map_skipped carries ref_ambiguous.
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

describe.skipIf(process.platform === 'win32')('cli extract ref inference (story 075)', () => {
  const routes = { '/items/tags': 'rows-tags-a.html' };
  let web;
  let tmp;

  beforeAll(async () => { web = await startStaticServer({ routes }); }, 15000);
  afterAll(async () => { await web.close(); });

  async function run(label, responses, path, { statsToStdout = false } = {}) {
    const ai = await startFakeAIServerE2E(responses);
    const statsPath = resolve(tmp, `${label}-stats.json`);
    const outPath = resolve(tmp, `${label}-out.json`);
    try {
      const prompt = `url: ${web.baseUrl}${path}\ninstructions:\n  - extract the data\n`;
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

  const plan = (path) => JSON.stringify({
    url: `${web.baseUrl}${path}`,
    instructions: [{ name: 'extract', prompt: 'get the data' }],
  });

  it('values without _x: cold run infers refs and builds the map; warm run replays with no LLM call', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-infer-'));
    try {
      routes['/items/tags'] = 'rows-tags-a.html';
      const cold = await run('cold', [plan('/items/tags'), JSON.stringify([
        { name: 'Alpha' }, { name: 'Beta' }, { name: 'Gamma' },
      ])], '/items/tags');
      expect(cold.stats.map_created).toBe(1);
      expect(cold.stats.map_refs_inferred).toBe(3);
      expect(cold.stats.map_skipped).toEqual([]);

      routes['/items/tags'] = 'rows-tags-b.html';
      const warm = await run('warm', [plan('/items/tags')], '/items/tags');
      expect(warm.stats.map_reused).toBe(1);
      expect(warm.stats.map_created).toBe(0);
      expect(warm.stats.map_refs_inferred).toBe(0);
      expect(JSON.parse(warm.output)[0].map(r => r.name)).toEqual(['Delta', 'Epsilon', 'Zeta']);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);

  it('generic short value: no map, ref_ambiguous in stats', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-generic-'));
    try {
      routes['/items/tags'] = 'rows-tags-a.html';
      const r = await run('generic', [plan('/items/tags'), JSON.stringify([{ name: 'Alpha', tags: ['js', 'css'] }])],
        '/items/tags', { statsToStdout: true });
      expect(r.stats.map_created).toBe(0);
      expect(r.stats.map_skipped).toEqual([{ step: 0, reason: 'ref_ambiguous' }]);
      expect(r.stderr).toMatch(/extract map skipped \(step 0\): ref_ambiguous/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);

  it('same text in two nodes: no map, ref_ambiguous; output still returned', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-dup-'));
    try {
      routes['/dup'] = 'dup-text.html';
      const r = await run('dup', [plan('/dup'), JSON.stringify([{ title: 'Widget Pro', offer: 'Limited offer' }])],
        '/dup', { statsToStdout: true });
      expect(r.stats.map_created).toBe(0);
      expect(r.stats.map_skipped).toEqual([{ step: 0, reason: 'ref_ambiguous' }]);
      expect(r.output).toContain('Limited offer');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);
});
