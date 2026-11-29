/**
 * Extract page-map cache, list pages: row-template generalization.
 * Row count / row content may differ between cold and warm runs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';

const aiResp = (content) => ({ content, usage: { promptTokens: 5, completionTokens: 3 } });

function makePage(html, replay) {
  const loc = { ariaSnapshot: vi.fn().mockResolvedValue(null) };
  return {
    content: vi.fn().mockResolvedValue(html),
    goto: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockImplementation(async (fn, arg) => {
      if (arg && arg.extractMapItems) return replay(arg.extractMapItems);
      if (arg && arg.extractMapList) return replay(arg.extractMapList);
      return 0;
    }),
    locator: vi.fn().mockReturnValue(loc),
    getByRole: vi.fn().mockReturnValue(loc),
    getByLabel: vi.fn().mockReturnValue(loc),
    getByText: vi.fn().mockReturnValue(loc),
    getByPlaceholder: vi.fn().mockReturnValue(loc),
  };
}

function setupCache(initial = null) {
  const store = { entry: initial };
  const cm = {
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockImplementation(async () => store.entry),
    set: vi.fn().mockImplementation(async (t, k, e) => { store.entry = { ...e, metadata: { failureCount: 0, ...e.metadata } }; }),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
  };
  CacheManager.mockImplementation(function () { return cm; });
  return { cm, store };
}

const TASK = { url: 'https://example.com/l', instructions: [{ name: 'extract', prompt: 'get all names and prices' }] };
const makeCtx = (page) => ({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' }, page });

const rows = (n) => Array.from({ length: n }, (_, i) =>
  `<li><a>Name ${i + 1}</a><span>$${i + 1}</span></li>`).join('');
const LIST_HTML = (n) => `<html><head></head><body><ul>${rows(n)}</ul></body></html>`;
// xpath idx: HTML0 HEAD1 BODY2 UL3 | LI4 A5 SPAN6 | LI7 A8 SPAN9 | LI10 A11 SPAN12
const listResp = (n) => JSON.stringify(Array.from({ length: n }, (_, k) => ({
  name: `Name ${k + 1}`, price: `$${k + 1}`, _x: { name: 5 + k * 3, price: 6 + k * 3 },
})));
const LIST_COLD = listResp(3);
const LIST_ARG = { container: '/HTML/BODY/UL', rowTag: 'LI', fields: { name: ['A'], price: ['SPAN'] } };

async function coldRun() {
  const ctl = setupCache();
  generateAIResponse.mockResolvedValue(aiResp(LIST_COLD));
  await new Operations(makeCtx(makePage(LIST_HTML(3), () => []))).executeTask(TASK);
  generateAIResponse.mockClear();
  ctl.cm.recordFailure.mockClear();
  return ctl;
}

describe('Operations extract row-template cache (list pages)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('cold list: stores container + row template', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(LIST_COLD));
    const ops = new Operations(makeCtx(makePage(LIST_HTML(3), () => [])));
    await ops.executeTask(TASK);
    expect(cm.set.mock.calls[0][2].schema).toEqual({ schemaVersion: 4, kind: 'list', ...LIST_ARG });
    expect(ops.extracts[0]).toEqual([1, 2, 3].map(i => ({ name: `Name ${i}`, price: `$${i}` })));
  });

  it('warm with different row count: hits via row template, no LLM', async () => {
    await coldRun();
    const replay = vi.fn(() => [1, 2, 3, 4, 5].map(i => ({ name: `N${i}`, price: `P${i}` })));
    const ops = new Operations(makeCtx(makePage(LIST_HTML(5), replay)));
    await ops.executeTask(TASK);

    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(replay).toHaveBeenCalledWith(LIST_ARG);
    expect(ops.extracts[0]).toHaveLength(5);
    expect(ops.getRunStats()).toMatchObject({ map_reused: 1, map_created: 0 });
    expect(ops.getRunStats().cache).toMatchObject({ hits: 1, misses: 0 });
  });

  it('warm list: empty field in any row -> LLM fallback + recordFailure', async () => {
    const { cm } = await coldRun();
    const replay = () => [{ name: 'a', price: 'b' }, { name: 'c', price: '' }];
    await new Operations(makeCtx(makePage(LIST_HTML(2), replay))).executeTask(TASK);
    expect(cm.recordFailure).toHaveBeenCalledWith('extract', 'k');
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
  });

  it('warm list: zero rows -> LLM fallback', async () => {
    await coldRun();
    await new Operations(makeCtx(makePage(LIST_HTML(3), () => []))).executeTask(TASK);
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
  });

  it('LLM extracted only a subset of rows: not generalized (items map)', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(listResp(2)));
    await new Operations(makeCtx(makePage(LIST_HTML(3), () => []))).executeTask(TASK);
    expect(cm.set.mock.calls[0][2].schema.kind).toBe('items');
  });

  it('structure change outside rows still misses', async () => {
    await coldRun();
    const replay = vi.fn();
    const html = LIST_HTML(3).replace('<ul>', '<div>x</div><ul>');
    await new Operations(makeCtx(makePage(html, replay))).executeTask(TASK);
    expect(replay).not.toHaveBeenCalled();
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
  });

  it('old v1 entry falls through to LLM and is re-created as v4', async () => {
    const { store } = setupCache({
      schema: { schemaVersion: 1, items: [{ name: '/HTML/BODY/UL/LI[1]/A', price: '/HTML/BODY/UL/LI[1]/SPAN' }] },
      metadata: { lastDomSignature: 'x', failureCount: 0 },
    });
    generateAIResponse.mockResolvedValue(aiResp(LIST_COLD));
    const replay = vi.fn();
    await new Operations(makeCtx(makePage(LIST_HTML(3), replay))).executeTask(TASK);
    expect(replay).not.toHaveBeenCalled();
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(store.entry.schema.schemaVersion).toBe(4);
    expect(store.entry.schema.kind).toBe('list');
  });

  describe('attribute-valued fields in rows', () => {
    const imgRows = (n) => `<html><head></head><body><ul>${Array.from({ length: n }, (_, i) =>
      `<li><img title="Cap ${i + 1}"><span>$${i + 1}</span></li>`).join('')}</ul></body></html>`;
    // HTML0 HEAD1 BODY2 UL3 | LI4 IMG5 SPAN6 | LI7 IMG8 SPAN9 | LI10 IMG11 SPAN12
    const resp = JSON.stringify([1, 2, 3].map((i) => ({
      cap: `Cap ${i}`, price: `$${i}`, _x: { cap: 5 + (i - 1) * 3, price: 6 + (i - 1) * 3 },
    })));

    it('row template stores attr per field', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(resp));
      await new Operations(makeCtx(makePage(imgRows(3), () => []))).executeTask(TASK);
      expect(cm.set.mock.calls[0][2].schema).toEqual({
        schemaVersion: 4, kind: 'list', container: '/HTML/BODY/UL', rowTag: 'LI',
        fields: { cap: { segs: ['IMG'], attr: 'title' }, price: ['SPAN'] },
      });
    });

    it('warm: row template with attr replays without LLM', async () => {
      setupCache();
      generateAIResponse.mockResolvedValue(aiResp(resp));
      await new Operations(makeCtx(makePage(imgRows(3), () => []))).executeTask(TASK);
      generateAIResponse.mockClear();
      const replay = vi.fn(() => [1, 2].map(i => ({ cap: `C${i}`, price: `P${i}` })));
      const ops = new Operations(makeCtx(makePage(imgRows(2), replay)));
      await ops.executeTask(TASK);
      expect(replay).toHaveBeenCalledWith(expect.objectContaining({ fields: { cap: { segs: ['IMG'], attr: 'title' }, price: ['SPAN'] } }));
      expect(generateAIResponse).not.toHaveBeenCalled();
    });

    it('rows disagreeing on source: falls back to per-item map', async () => {
      const { cm } = setupCache();
      const html = imgRows(3).replace('<img title="Cap 2">', '<img alt="Cap 2" title="zzz">');
      generateAIResponse.mockResolvedValue(aiResp(resp));
      await new Operations(makeCtx(makePage(html, () => []))).executeTask(TASK);
      expect(cm.set.mock.calls[0][2].schema.kind).toBe('items');
    });
  });
});
