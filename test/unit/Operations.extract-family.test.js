/**
 * Extract page-map cache, layout families: /item/123 and /item/456 share a map
 * when the URL pattern AND the structural signature match. First reuse on a
 * second URL is a probation run (LLM + compare); verified families replay
 * without the LLM. Uses the real CacheManager on a tmp dir.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'fs/promises';
import path from 'path';

// Static imports hoist: set the cache env before CacheManager is evaluated.
const TMP = vi.hoisted(() => {
  const dir = `/tmp/ibr-family-${process.pid}-${Date.now()}`;
  process.env.CACHE_DIR = dir;
  process.env.CACHE_ENABLED = 'true';
  return dir;
});

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { Operations } from '../../src/Operations.js';

const aiResp = (content) => ({ content, usage: { promptTokens: 5, completionTokens: 3 } });
const page = (html) => `<html><head></head><body><h1>${html.t}</h1><p>${html.p}</p></body></html>`;
// xpath idx: HTML0 HEAD1 BODY2 H1=3 P=4
const llmItems = (t, p) => JSON.stringify([{ title: t, price: p, _x: { title: 3, price: 4 } }]);

function makePage(html, replay = () => [], aria = null) {
  const loc = { ariaSnapshot: vi.fn().mockResolvedValue(aria) };
  return {
    content: vi.fn().mockResolvedValue(html),
    goto: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockImplementation(async (fn, arg) => {
      if (arg?.extractMapItems) return replay(arg.extractMapItems);
      if (arg?.extractMapList) return replay(arg.extractMapList);
      return 0;
    }),
    locator: vi.fn().mockReturnValue(loc),
    getByRole: vi.fn().mockReturnValue(loc),
    getByLabel: vi.fn().mockReturnValue(loc),
    getByText: vi.fn().mockReturnValue(loc),
    getByPlaceholder: vi.fn().mockReturnValue(loc),
  };
}

const ctx = (p) => ({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' }, page: p });
const PROMPT = 'get title and price';

/** Run one extract. llm: raw LLM reply (omit => LLM call fails the test). */
async function run(url, { t = 'T', p = 'P', llm, replay, opts = { extractFamily: true }, prompt = PROMPT, html, aria = null } = {}) {
  generateAIResponse.mockReset();
  if (llm === undefined) generateAIResponse.mockRejectedValue(new Error('unexpected LLM call'));
  else generateAIResponse.mockResolvedValue(aiResp(llm));
  const ops = new Operations(ctx(makePage(html ?? page({ t, p }), replay, aria)), opts);
  await ops.executeTask({ url, instructions: [{ name: 'extract', prompt }] });
  return ops;
}
const same = (t, p) => () => [{ title: t, price: p }];

async function entries() {
  const dir = path.join(TMP, 'extract');
  let names = [];
  try { names = await fs.readdir(dir); } catch { return []; }
  const out = [];
  for (const n of names) out.push({ file: n, ...JSON.parse(await fs.readFile(path.join(dir, n), 'utf8')) });
  return out;
}
const familyEntries = async () => (await entries()).filter(e => e.metadata?.family);
const exactEntries = async () => (await entries()).filter(e => !e.metadata?.family);

beforeEach(async () => { await fs.rm(TMP, { recursive: true, force: true }); delete process.env.CACHE_EXTRACT_FAMILY; delete process.env.CACHE_EXTRACT_TTL_DAYS; });
afterAll(async () => { await fs.rm(TMP, { recursive: true, force: true }); });

/** creator /item/1, probation+verify /item/2. */
async function verifiedFamily() {
  await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
  await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B', '2'), replay: same('B', '2') });
}

describe('extract layout family', () => {
  it('auto mode on an ARIA-quality page: family verifies + replays without LLM', async () => {
    const aria = '- heading "T"';
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1'), aria });
    await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B', '2'), replay: same('B', '2'), aria });
    const ops = await run('https://ex.com/item/3', { t: 'C', p: '3', replay: same('C', '3'), aria });
    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(ops.getRunStats()).toMatchObject({ map_family_reused: 1 });
  });

  it('flag off (default): no family entries, other id calls LLM', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1'), opts: {} });
    const ops = await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B', '2'), opts: {}, replay: same('B', '2') });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(await familyEntries()).toHaveLength(0);
    expect((await exactEntries())).toHaveLength(2);
    expect(ops.getRunStats()).toMatchObject({ map_family_reused: 0, map_reused: 0 });
  });

  it('env CACHE_EXTRACT_FAMILY=1 enables; option false overrides env', async () => {
    process.env.CACHE_EXTRACT_FAMILY = '1';
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1'), opts: {} });
    expect(await familyEntries()).toHaveLength(1);
    await fs.rm(TMP, { recursive: true, force: true });
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1'), opts: { extractFamily: false } });
    expect(await familyEntries()).toHaveLength(0);
  });

  it('creator run writes exact + unverified family entry', async () => {
    const ops = await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const fam = await familyEntries();
    expect(fam).toHaveLength(1);
    expect(fam[0].metadata.family).toMatchObject({ pattern: 'https://ex.com/item/<num>', createdFor: 'https://ex.com/item/1', verified: false });
    expect(fam[0].schema.kind).toBe('items');
    expect(await exactEntries()).toHaveLength(1);
    expect(ops.getRunStats()).toMatchObject({ map_created: 1, map_family_reused: 0 });
  });

  it('no wildcard in URL: no family entry', async () => {
    await run('https://ex.com/about', { llm: llmItems('T', 'P') });
    expect(await familyEntries()).toHaveLength(0);
  });

  it('probation: second URL replays, ALSO runs LLM, match => verified, no reuse counted', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const ops = await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B', '2'), replay: same('B', '2') });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(ops.extracts[0]).toEqual([{ title: 'B', price: '2' }]);
    expect((await familyEntries())[0].metadata.family.verified).toBe(true);
    const s = ops.getRunStats();
    expect(s.map_reused).toBe(0);
    expect(s.map_family_reused).toBe(0);
    expect(s.cache.hits).toBe(0);
    expect(s.cache.misses).toBe(1);
    expect(s.tokenUsage.total).toBe(8);
  });

  it('probation match with renamed LLM keys: output + exact map use stored names', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const renamed = JSON.stringify([{ name: 'B', cost: '2', _x: { name: 3, cost: 4 } }]);
    const ops = await run('https://ex.com/item/2', { t: 'B', p: '2', llm: renamed, replay: same('B', '2') });
    expect(ops.extracts[0]).toEqual([{ title: 'B', price: '2' }]);
    expect((await familyEntries())[0].metadata.family.verified).toBe(true);
    // exact map for this URL keyed by stored names: warm replay returns them
    const again = await run('https://ex.com/item/2', { t: 'B', p: '2', replay: same('B', '2') });
    expect(again.getRunStats()).toMatchObject({ map_reused: 1 });
    expect(again.extracts[0]).toEqual([{ title: 'B', price: '2' }]);
    const ex = (await exactEntries()).find(e => JSON.stringify(e.schema).includes('title') && !JSON.stringify(e.schema).includes('cost'));
    expect(ex).toBeTruthy();
    expect(JSON.stringify((await exactEntries()).map(e => e.schema))).not.toContain('cost');
  });

  it('probation match with duplicate values (ambiguous names): stored names output, no exact map written', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const before = (await exactEntries()).length;
    const renamed = JSON.stringify([{ n: 'B', c: 'B', _x: { n: 3, c: 4 } }]);
    const ops = await run('https://ex.com/item/2', { t: 'B', p: 'B', llm: renamed, replay: same('B', 'B') });
    expect(ops.extracts[0]).toEqual([{ title: 'B', price: 'B' }]);
    expect((await familyEntries())[0].metadata.family.verified).toBe(true);
    expect((await exactEntries()).length).toBe(before);
  });

  it('probation mismatch: LLM key names kept', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const renamed = JSON.stringify([{ name: 'B', cost: '2', _x: { name: 3, cost: 4 } }]);
    const ops = await run('https://ex.com/item/2', { t: 'B', p: '2', llm: renamed, replay: same('B', 'WRONG') });
    expect(ops.extracts[0]).toEqual([{ name: 'B', cost: '2' }]);
  });

  it('verified family: third URL replays with no LLM; counts map_reused + map_family_reused + hit', async () => {
    await verifiedFamily();
    const ops = await run('https://ex.com/item/3', { t: 'C', p: '3', replay: same('C', '3') });
    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(ops.extracts[0]).toEqual([{ title: 'C', price: '3' }]);
    expect(ops.getRunStats()).toMatchObject({ map_reused: 1, map_family_reused: 1, map_created: 0 });
    expect(ops.getRunStats().cache).toMatchObject({ hits: 1, misses: 0, created: 0 });
    expect(ops.tokenUsage.total).toBe(0);
  });

  it('exact-first: revisiting a URL with an exact map hits exact, not family', async () => {
    await verifiedFamily();
    const ops = await run('https://ex.com/item/2', { t: 'B', p: '2', replay: same('B', '2') });
    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(ops.getRunStats()).toMatchObject({ map_reused: 1, map_family_reused: 0 });
  });

  it('no promotion: family hit writes no exact entry', async () => {
    await verifiedFamily();
    const before = (await exactEntries()).length;
    await run('https://ex.com/item/3', { t: 'C', p: '3', replay: same('C', '3') });
    expect((await exactEntries()).length).toBe(before);
  });

  it('probation mismatch: family deleted, LLM output returned, counted as miss; family re-created by current URL', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const ops = await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B', '2'), replay: same('B', 'WRONG') });
    expect(ops.extracts[0]).toEqual([{ title: 'B', price: '2' }]);
    expect(ops.getRunStats()).toMatchObject({ map_reused: 0, map_family_reused: 0 });
    expect(ops.getRunStats().cache.misses).toBe(1);
    const fam = await familyEntries();
    expect(fam).toHaveLength(1);
    expect(fam[0].metadata.family).toMatchObject({ createdFor: 'https://ex.com/item/2', verified: false });
    // still unverified => next URL is another probation, LLM runs
    await run('https://ex.com/item/3', { t: 'C', p: '3', llm: llmItems('C', '3'), replay: same('C', '3') });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
  });

  it('probation mismatch on item count', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const two = JSON.stringify([
      { title: 'B', price: '2', _x: { title: 3, price: 4 } },
      { title: 'B', price: '2', _x: { title: 3, price: 4 } },
    ]);
    await run('https://ex.com/item/2', { t: 'B', p: '2', llm: two, replay: same('B', '2') });
    const fam = (await familyEntries())[0].metadata.family;
    expect(fam.verified).toBe(false);
    expect(fam.createdFor).toBe('https://ex.com/item/2');
  });

  it('probation compare normalizes whitespace', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B b', '2'), replay: same('  B   b ', '2') });
    expect((await familyEntries())[0].metadata.family.verified).toBe(true);
  });

  it('probation skipped on the creator URL (no evidence): family not used, exact map recreated', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    // drop exact entry only
    for (const e of await exactEntries()) await fs.rm(path.join(TMP, 'extract', e.file));
    const ops = await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1'), replay: same('A', '1') });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect((await familyEntries())[0].metadata.family.verified).toBe(false);
    expect(ops.getRunStats().map_family_reused).toBe(0);
  });

  it('structural signature differs: family not used; new layout gets its own family entry', async () => {
    await verifiedFamily();
    const other = '<html><head></head><body><h1>X</h1><div>d</div><p>Y</p></body></html>';
    const ops = await run('https://ex.com/item/3', { llm: JSON.stringify([{ title: 'X', price: 'Y', _x: { title: 3, price: 5 } }]), html: other, replay: () => { throw new Error('must not replay'); } });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(ops.getRunStats().map_family_reused).toBe(0);
    expect(await familyEntries()).toHaveLength(2);
    // original family untouched + still verified
    const verified = (await familyEntries()).filter(e => e.metadata.family.verified);
    expect(verified).toHaveLength(1);
  });

  it('different prompt / origin do not share a family', async () => {
    await verifiedFamily();
    await run('https://ex.com/item/3', { t: 'C', p: '3', llm: llmItems('C', '3'), prompt: 'other prompt', replay: same('C', '3') });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    await run('https://other.com/item/3', { t: 'C', p: '3', llm: llmItems('C', '3'), replay: same('C', '3') });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(await familyEntries()).toHaveLength(3);
  });

  it('family replay failure: strike on family only; 3 strikes delete; LLM fallback each time', async () => {
    await verifiedFamily();
    const exactBefore = (await exactEntries()).map(e => [e.file, e.metadata.failureCount]);
    const bad = () => [{ title: '', price: null }];
    for (let i = 3; i <= 4; i++) {
      const ops = await run(`https://ex.com/item/${i}`, { t: 'Z', p: '9', llm: llmItems('Z', '9'), replay: bad });
      expect(generateAIResponse).toHaveBeenCalledTimes(1);
      expect(ops.getRunStats().map_family_reused).toBe(0);
      expect((await familyEntries())[0].metadata.failureCount).toBe(i - 2);
    }
    const exactNow = (await exactEntries()).filter(e => exactBefore.some(([f]) => f === e.file)).map(e => [e.file, e.metadata.failureCount]);
    expect(exactNow).toEqual(exactBefore);
    await run('https://ex.com/item/5', { t: 'Z', p: '9', llm: llmItems('Z', '9'), replay: bad });
    // 3rd strike deleted the family; the LLM run of item/5 re-created an unverified one
    const fam = await familyEntries();
    expect(fam).toHaveLength(1);
    expect(fam[0].metadata.failureCount).toBe(0);
    expect(fam[0].metadata.family).toMatchObject({ verified: false, createdFor: 'https://ex.com/item/5' });
  });

  it('family failure does not strike an exact entry of the failing URL', async () => {
    await verifiedFamily();
    // item/3 gets an exact entry for a different layout (sig differs from the family's)
    const other = '<html><head></head><body><h1>X</h1><div>d</div><p>Y</p></body></html>';
    await run('https://ex.com/item/3', { llm: JSON.stringify([{ title: 'X', price: 'Y', _x: { title: 3, price: 5 } }]), html: other });
    // layout flips back to the family's: exact sig mismatch -> family replay -> fails
    // no refs in the fallback reply => exact entry is not rewritten (a rewrite would reset strikes)
    await run('https://ex.com/item/3', { llm: JSON.stringify([{ title: 'Z', price: '9' }]), replay: () => [{ title: '', price: '' }] });
    const fam = (await familyEntries()).filter(e => e.metadata.family.verified)[0];
    expect(fam.metadata.failureCount).toBe(1);
    for (const e of await exactEntries()) expect(e.metadata.failureCount).toBe(0);
  });

  it('list pages: family via row-tolerant signature, row count may differ', async () => {
    const list = (n) => `<html><head></head><body><ul>${Array.from({ length: n }, (_, i) => `<li><a>N${i}</a><span>P${i}</span></li>`).join('')}</ul></body></html>`;
    const refs = (n) => JSON.stringify(Array.from({ length: n }, (_, k) => ({ name: `N${k}`, price: `P${k}`, _x: { name: 5 + k * 3, price: 6 + k * 3 } })));
    const rowsOut = (n) => () => Array.from({ length: n }, (_, k) => ({ name: `N${k}`, price: `P${k}` }));
    await run('https://ex.com/cat/1/list', { llm: refs(3), html: list(3) });
    const fam = await familyEntries();
    expect(fam[0].schema.kind).toBe('list');
    await run('https://ex.com/cat/2/list', { llm: refs(5), html: list(5), replay: rowsOut(5) });
    expect((await familyEntries())[0].metadata.family.verified).toBe(true);
    const ops = await run('https://ex.com/cat/3/list', { html: list(4), replay: rowsOut(4) });
    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(ops.extracts[0]).toHaveLength(4);
    expect(ops.getRunStats()).toMatchObject({ map_reused: 1, map_family_reused: 1 });
  });

  it('CACHE_EXTRACT_TTL_DAYS<=0: verified family never expires', async () => {
    process.env.CACHE_EXTRACT_TTL_DAYS = '0';
    await verifiedFamily();
    const f = (await familyEntries())[0];
    const fp = path.join(TMP, 'extract', f.file);
    const { file, ...raw } = f;
    raw.metadata.createdAt = new Date(Date.now() - 400 * 86400000).toISOString();
    await fs.writeFile(fp, JSON.stringify(raw));
    const ops = await run('https://ex.com/item/3', { t: 'C', p: '3', replay: same('C', '3') });
    expect(ops.getRunStats().map_family_reused).toBe(1);
  });

  it('default TTL: expired family entry is not used', async () => {
    await verifiedFamily();
    const f = (await familyEntries())[0];
    const { file, ...raw } = f;
    raw.metadata.createdAt = new Date(Date.now() - 30 * 86400000).toISOString();
    await fs.writeFile(path.join(TMP, 'extract', file), JSON.stringify(raw));
    await run('https://ex.com/item/3', { t: 'C', p: '3', llm: llmItems('C', '3'), replay: same('C', '3') });
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
  });
});
