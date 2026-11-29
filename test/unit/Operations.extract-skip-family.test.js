/**
 * Skip reason codes for layout-family maps (real CacheManager on a tmp dir).
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'fs/promises';
import path from 'path';

// Static imports hoist: set the cache env before CacheManager is evaluated.
const TMP = vi.hoisted(() => {
  const dir = `/tmp/ibr-family-skip-${process.pid}-${Date.now()}`;
  process.env.CACHE_DIR = dir;
  process.env.CACHE_ENABLED = 'true';
  return dir;
});

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import logger from '../../src/utils/logger.js';
import { Operations } from '../../src/Operations.js';

const aiResp = (content) => ({ content, usage: { promptTokens: 5, completionTokens: 3 } });
const page = (html) => `<html><head></head><body><h1>${html.t}</h1><p>${html.p}</p></body></html>`;
// xpath idx: HTML0 HEAD1 BODY2 H1=3 P=4
const llmItems = (t, p) => JSON.stringify([{ title: t, price: p, _x: { title: 3, price: 4 } }]);

function makePage(html, replay = () => []) {
  const loc = { ariaSnapshot: vi.fn().mockResolvedValue(null) };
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
async function run(url, { t = 'T', p = 'P', llm, replay, opts = { extractFamily: true }, prompt = PROMPT, html } = {}) {
  generateAIResponse.mockReset();
  if (llm === undefined) generateAIResponse.mockRejectedValue(new Error('unexpected LLM call'));
  else generateAIResponse.mockResolvedValue(aiResp(llm));
  const ops = new Operations(ctx(makePage(html ?? page({ t, p }), replay)), opts);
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


beforeEach(async () => { await fs.rm(TMP, { recursive: true, force: true }); delete process.env.CACHE_EXTRACT_FAMILY; });
afterAll(async () => { await fs.rm(TMP, { recursive: true, force: true }); });

const reasons = (ops) => ops.getRunStats().map_skipped.map(s => s.reason);
const infoLines = () => logger.info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('extract map skipped'));

describe('family skip reasons', () => {
  it('family_no_wildcard: family mode on, URL has no id segment', async () => {
    const ops = await run('https://ex.com/about', { llm: llmItems('T', 'P') });
    expect(reasons(ops)).toEqual(['family_no_wildcard']);
  });

  it('family_unverified_creator: unverified family created by this very URL', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    for (const n of await fs.readdir(path.join(TMP, 'extract'))) {
      const f = path.join(TMP, 'extract', n);
      if (!JSON.parse(await fs.readFile(f, 'utf8')).metadata.family) await fs.rm(f);
    }
    logger.info.mockClear();
    const ops = await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    expect(reasons(ops)).toEqual(['family_unverified_creator']);
    expect(infoLines().some(l => l.includes('family_unverified_creator'))).toBe(true);
  });

  it('family_probation_mismatch', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const ops = await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B', '2'), replay: () => [{ title: 'B', price: 'WRONG' }] });
    expect(reasons(ops)).toEqual(['family_probation_mismatch']);
  });

  it('family_replay_empty_field: verified family replay rejected', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    await run('https://ex.com/item/2', { t: 'B', p: '2', llm: llmItems('B', '2'), replay: () => [{ title: 'B', price: '2' }] });
    const ops = await run('https://ex.com/item/3', { t: 'C', p: '3', llm: llmItems('C', '3'), replay: () => [{ title: '', price: null }] });
    expect(reasons(ops)).toContain('family_replay_empty_field');
  });

  it('ambiguous_names: probation match but duplicate values block name alignment', async () => {
    await run('https://ex.com/item/1', { t: 'A', p: '1', llm: llmItems('A', '1') });
    const renamed = JSON.stringify([{ n: 'B', c: 'B', _x: { n: 3, c: 4 } }]);
    const ops = await run('https://ex.com/item/2', { t: 'B', p: 'B', llm: renamed, replay: () => [{ title: 'B', price: 'B' }] });
    expect(reasons(ops)).toEqual(['ambiguous_names']);
    expect(infoLines().some(l => l.includes('ambiguous_names'))).toBe(true);
  });
});
