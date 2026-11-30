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

  async function run(label, responses, extraEnv = {}, mode = 'dom') {
    const ai = await startFakeAIServerE2E(responses);
    const statsPath = resolve(tmp, `${label}-stats.json`);
    const outPath = resolve(tmp, `${label}-out.json`);
    try {
      const prompt =
        `url: ${web.baseUrl}/product-page.html\ninstructions:\n  - extract the title and price\n`;
      const r = await runIbr(
        [...(mode ? ['--mode', mode] : []), '--stats-json', statsPath, '-o', outPath],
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

  it('default auto mode (ARIA-quality page): cold builds a map, warm replays with no extract call', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-map-auto-'));
    try {
      const cold = await run('cold', [plan(), COLD_EXTRACT], {}, null);
      expect(cold.stats.map_created).toBeGreaterThanOrEqual(1);
      expect(cold.output).toContain('Widget Pro');
      const warm = await run('warm', [plan()], {}, null);
      expect(warm.stats.map_reused).toBeGreaterThanOrEqual(1);
      expect(warm.stats.map_created).toBe(0);
      expect(warm.output).toBe(cold.output);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);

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

  it('fully warm run: plan + extract map replay, zero LLM calls', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-plan-cache-'));
    try {
      const cold = await run('cold', [plan(), COLD_EXTRACT]);
      expect(cold.stats.plan.cached).toBe(false);
      expect(cold.stats.plan.calls).toBe(1);
      expect(cold.stats.plan.tokens.total).toBeGreaterThan(0);

      // No responses queued at all: any LLM call (plan or extract) fails the run.
      const warm = await run('warm', []);
      expect(warm.stats.plan).toEqual({
        cached: true, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 },
      });
      expect(warm.stats.tokenUsage.total).toBe(0);
      expect(warm.stats.map_reused).toBeGreaterThanOrEqual(1);
      expect(warm.output).toBe(cold.output);

      // Cache off: plan is parsed again (needs a queued plan response).
      const off = await run('off', [plan(), COLD_EXTRACT], { CACHE_ENABLED: 'false' });
      expect(off.stats.plan.cached).toBe(false);
      expect(off.stats.plan.calls).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);
});

// List pages (row-template map). Fixtures rows-list-*.html share one served
// path (/items/list); `routes` is mutated between runs to change the row count.
// x indexes: HTML0 HEAD1 META2 TITLE3 BODY4 UL5, then per row k (0-based):
// LI=6+3k, name=7+3k, price=8+3k.
const rowRefs = (n) => Array.from({ length: n }, (_, k) => ({ name: 7 + 3 * k, price: 8 + 3 * k }));
const rowsExtract = (rows) => JSON.stringify(
  rows.map(([name, price], k) => ({ name, price, _x: rowRefs(rows.length)[k] })),
);

describe.skipIf(process.platform === 'win32')('cli extract page-map cache, list pages (story 075)', () => {
  const routes = { '/items/list': 'rows-list-3.html' };
  let web;
  let tmp;

  beforeAll(async () => {
    web = await startStaticServer({ routes });
  }, 15000);

  afterAll(async () => {
    await web.close();
  });

  async function run(label, responses) {
    const ai = await startFakeAIServerE2E(responses);
    const statsPath = resolve(tmp, `${label}-stats.json`);
    const outPath = resolve(tmp, `${label}-out.json`);
    try {
      const prompt =
        `url: ${web.baseUrl}/items/list\ninstructions:\n  - extract name and price of every row\n`;
      const r = await runIbr(
        ['--mode', 'dom', '--stats-json', statsPath, '-o', outPath],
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
      return {
        stats: JSON.parse(await readFile(statsPath, 'utf8')),
        output: await readFile(outPath, 'utf8'),
      };
    } finally {
      await ai.close();
    }
  }

  const plan = () => JSON.stringify({
    url: `${web.baseUrl}/items/list`,
    instructions: [{ name: 'extract', prompt: 'get name and price of every row' }],
  });

  const COLD_ROWS = [['Alpha', '$1.00'], ['Beta', '$2.00'], ['Gamma', '$3.00']];

  it('row-count change: map built on N rows replays on M rows with no LLM call', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-rows-'));
    try {
      routes['/items/list'] = 'rows-list-3.html';
      const cold = await run('cold', [plan(), rowsExtract(COLD_ROWS)]);
      expect(cold.stats.map_created).toBeGreaterThanOrEqual(1);
      expect(cold.output).toContain('Gamma');
      expect(cold.output).not.toContain('_x');

      // Same path, 5 rows now. Only the plan is queued: any extract LLM call 500s.
      routes['/items/list'] = 'rows-list-5.html';
      const warm = await run('warm', [plan()]);
      expect(warm.stats.map_reused).toBeGreaterThanOrEqual(1);
      expect(warm.stats.map_created).toBe(0);
      expect(warm.output).not.toContain('_x');
      for (const [name, price] of [
        ['Delta', '$4.00'], ['Epsilon', '$5.00'], ['Zeta', '$6.00'],
        ['Eta', '$7.00'], ['Theta', '$8.00'],
      ]) {
        expect(warm.output).toContain(name);
        expect(warm.output).toContain(price);
      }
      expect(warm.output).not.toContain('Alpha');
      expect((warm.output.match(/"name"/g) || []).length).toBe(5);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);

  it('strict replay: an emptied field rejects replay, LLM runs, map is re-created', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-rows-'));
    try {
      routes['/items/list'] = 'rows-list-3.html';
      const cold = await run('cold', [plan(), rowsExtract(COLD_ROWS)]);
      expect(cold.stats.map_created).toBe(1);

      // Kappa's price node is now empty (value only in its title attribute).
      routes['/items/list'] = 'rows-list-empty-attr.html';
      // Plan for this task text is cached from the cold run: extract response only.
      const fallback = await run('fallback', [
        rowsExtract([['Iota', '$9.00'], ['Kappa', '$10.00'], ['Lambda', '$11.00']]),
      ]);
      expect(fallback.stats.map_reused).toBe(0);
      expect(fallback.stats.map_created).toBe(1);
      expect(fallback.output).toContain('$10.00');
      expect(fallback.output).not.toContain('_x');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);

  it('strict replay: a row with an empty field falls back to the LLM; the LLM-invented value is not cacheable', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-rows-'));
    try {
      routes['/items/list'] = 'rows-list-3.html';
      await run('cold', [plan(), rowsExtract(COLD_ROWS)]);

      routes['/items/list'] = 'rows-list-empty-field.html';
      // Plan for this task text is cached from the cold run: extract response only.
      const fallback = await run('fallback', [
        rowsExtract([['Iota', '$9.00'], ['Kappa', 'n/a'], ['Lambda', '$11.00']]),
      ]);
      expect(fallback.stats.map_reused).toBe(0);
      // 'n/a' matches no node text/attribute, so no map is stored
      expect(fallback.stats.map_created).toBe(0);
      expect(fallback.output).toContain('Kappa');
      expect(fallback.output).toContain('n/a');
      expect(fallback.output).not.toContain('_x');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);
});

// Layout families (opt-in): /item/N pages share one layout; /item/4 differs.
// x indexes: HTML0 HEAD1 META2 TITLE3 BODY4 H1=5 SPAN#price=6 SPAN#rating=7
// (item-wide adds DIV=6, so price=7).
const itemExtract = (title, price, px = 6) => JSON.stringify([
  { title, price, _x: { title: 5, price: px } },
]);

describe.skipIf(process.platform === 'win32')('cli extract layout family (story 075)', () => {
  const routes = {
    '/item/1': 'item-a.html',
    '/item/2': 'item-b.html',
    '/item/3': 'item-c.html',
    '/item/4': 'item-wide.html',
  };
  let web;
  let tmp;

  beforeAll(async () => {
    web = await startStaticServer({ routes });
  }, 15000);

  afterAll(async () => {
    await web.close();
  });

  async function run(label, id, responses, { args = [], env = {} } = {}) {
    const ai = await startFakeAIServerE2E(responses);
    const statsPath = resolve(tmp, `${label}-stats.json`);
    const outPath = resolve(tmp, `${label}-out.json`);
    try {
      const prompt =
        `url: ${web.baseUrl}/item/${id}\ninstructions:\n  - extract the title and price\n`;
      const r = await runIbr(
        ['--mode', 'dom', '--stats-json', statsPath, '-o', outPath, ...args],
        {
          ...BASE_ENV,
          OPENAI_API_KEY: 'test-key',
          OPENAI_BASE_URL: ai.baseUrl,
          CACHE_ENABLED: 'true',
          CACHE_DIR: resolve(tmp, 'cache'),
          CACHE_EXTRACT_FAMILY: '',
          ...env,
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

  const plan = (id) => JSON.stringify({
    url: `${web.baseUrl}/item/${id}`,
    instructions: [{ name: 'extract', prompt: 'get the title and price' }],
  });

  it('create, probation, verified reuse; flag off and other layout use the LLM', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-family-'));
    const on = { args: ['--extract-family'] };
    try {
      const one = await run('one', 1, [plan(1), itemExtract('Gadget One', '$1.00')], on);
      expect(one.stats.map_created).toBe(1);
      expect(one.stats.map_family_reused).toBe(0);

      // Probation: replay + LLM, compared; no reuse counted.
      const two = await run('two', 2, [plan(2), itemExtract('Gadget Two', '$2.00')], on);
      expect(two.stats.map_reused).toBe(0);
      expect(two.stats.map_family_reused).toBe(0);
      expect(two.output).toContain('Gadget Two');

      // Verified: only the plan is queued; an extract LLM call would 500.
      const three = await run('three', 3, [plan(3)], on);
      expect(three.stats.map_reused).toBe(1);
      expect(three.stats.map_family_reused).toBe(1);
      expect(three.stats.map_created).toBe(0);
      expect(three.output).toContain('Gadget Three');
      expect(three.output).toContain('$3.00');
      expect(three.output).not.toContain('_x');

      // Flag off (flag overrides env): LLM required, no family reuse.
      const off = await run('off', 3, [itemExtract('Gadget Three', '$3.00')], // plan(3) cached by 'three'
        { args: ['--no-extract-family'], env: { CACHE_EXTRACT_FAMILY: '1' } });
      expect(off.stats.map_family_reused).toBe(0);
      expect(off.stats.map_created).toBe(1);

      // Different layout, same URL pattern: signature differs => LLM.
      const wide = await run('wide', 4, [plan(4), itemExtract('Gadget Wide', '$4.00', 7)], on);
      expect(wide.stats.map_family_reused).toBe(0);
      expect(wide.stats.map_created).toBe(1);
      expect(wide.output).toContain('Gadget Wide');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 180000);

  it('env CACHE_EXTRACT_FAMILY=1 enables families without the flag', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-family-'));
    const env = { env: { CACHE_EXTRACT_FAMILY: '1' } };
    try {
      await run('one', 1, [plan(1), itemExtract('Gadget One', '$1.00')], env);
      await run('two', 2, [plan(2), itemExtract('Gadget Two', '$2.00')], env);
      const three = await run('three', 3, [plan(3)], env);
      expect(three.stats.map_family_reused).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 120000);

  it('default (no flag, no env): /item/2 does not reuse /item/1', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-family-'));
    try {
      await run('one', 1, [plan(1), itemExtract('Gadget One', '$1.00')]);
      const two = await run('two', 2, [plan(2), itemExtract('Gadget Two', '$2.00')]);
      expect(two.stats.map_reused).toBe(0);
      expect(two.stats.map_family_reused).toBe(0);
      expect(two.stats.map_created).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);
});

// Value-bearing attributes (--value-attrs): <time datetime> values map and replay.
// x indexes in timestamps.html: HTML0 HEAD1 META2 TITLE3 BODY4 H1=5 TIME=6.
const TS_EXTRACT = JSON.stringify([
  { title: 'Release notes', posted: '2026-05-01T10:00:00Z', _x: { title: 5, posted: 6 } },
]);

describe.skipIf(process.platform === 'win32')('cli extract page-map cache, value attrs (story 075)', () => {
  let web;
  let tmp;

  beforeAll(async () => { web = await startStaticServer(); }, 15000);
  afterAll(async () => { await web.close(); });

  async function run(label, responses, args) {
    const ai = await startFakeAIServerE2E(responses);
    const statsPath = resolve(tmp, `${label}-stats.json`);
    const outPath = resolve(tmp, `${label}-out.json`);
    try {
      const prompt = `url: ${web.baseUrl}/timestamps.html\ninstructions:\n  - extract the title and posted datetime\n`;
      const r = await runIbr(
        ['--mode', 'dom', ...args, '--stats-json', statsPath, '-o', outPath],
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
      return {
        stats: JSON.parse(await readFile(statsPath, 'utf8')),
        output: await readFile(outPath, 'utf8'),
      };
    } finally {
      await ai.close();
    }
  }

  const plan = () => JSON.stringify({
    url: `${web.baseUrl}/timestamps.html`,
    instructions: [{ name: 'extract', prompt: 'get the title and posted datetime' }],
  });

  it('--value-attrs: ISO datetime extracted, map created, warm run replays attr with no LLM call', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-valattrs-'));
    try {
      const cold = await run('cold', [plan(), TS_EXTRACT], ['--value-attrs']);
      expect(cold.output).toContain('2026-05-01T10:00:00Z');
      expect(cold.stats.map_created).toBeGreaterThanOrEqual(1);

      const warm = await run('warm', [plan()], ['--value-attrs']);
      expect(warm.stats.map_reused).toBeGreaterThanOrEqual(1);
      expect(warm.stats.map_created).toBe(0);
      expect(warm.output).toBe(cold.output);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);

  it('without --value-attrs the live DOM still resolves the datetime source: map created and replayed', async () => {
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-extract-valattrs-off-'));
    try {
      const cold = await run('cold', [plan(), TS_EXTRACT], []);
      expect(cold.stats.map_created).toBeGreaterThanOrEqual(1);
      const warm = await run('warm', [plan()], []);
      expect(warm.stats.map_reused).toBeGreaterThanOrEqual(1);
      expect(warm.output).toBe(cold.output);
      expect(warm.output).toContain('2026-05-01T10:00:00Z');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 90000);
});
