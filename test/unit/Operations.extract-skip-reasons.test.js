/**
 * Why was the extract map skipped? One info line + map_skipped stat entry per
 * reason code; per-field detail at debug.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import logger from '../../src/utils/logger.js';
import { Operations } from '../../src/Operations.js';

const aiResp = (content) => ({ content, usage: { promptTokens: 5, completionTokens: 3 } });
const HTML = '<html><head></head><body><h1>Title A</h1><p>Price 10</p></body></html>';
// HTML0 HEAD1 BODY2 H1=3 P=4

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

function setupCache(initial = null, extra = {}) {
  const store = { entry: initial };
  const cm = {
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockImplementation(async () => store.entry),
    set: vi.fn().mockImplementation(async (t, k, e) => { store.entry = { ...e, metadata: { failureCount: 0, ...e.metadata } }; }),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
    ...extra,
  };
  CacheManager.mockImplementation(function () { return cm; });
  return { cm, store };
}

const TASK = { url: 'https://example.com/p', instructions: [{ name: 'extract', prompt: 'get title and price' }] };
const makeCtx = (page) => ({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' }, page });
const llm = (item) => generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([item])));
const infoLines = () => logger.info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('extract map skipped'));
const debugLines = () => logger.debug.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('extract map skipped'));

async function cold(item) {
  const ctl = setupCache();
  llm(item);
  const ops = new Operations(makeCtx(makePage(HTML)));
  await ops.executeTask(TASK);
  return { ops, ...ctl };
}

describe('extract map skip reasons: storing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('success: no skip', async () => {
    const { ops } = await cold({ title: 'Title A', price: 'Price 10', _x: { title: 3, price: 4 } });
    expect(ops.getRunStats().map_skipped).toEqual([]);
    expect(infoLines()).toEqual([]);
  });

  it('value_not_found: info summary + debug per-field line with xpath', async () => {
    const { ops, cm } = await cold({ title: 'Title A', price: '$99', _x: { title: 3, price: 4 } });
    expect(cm.set).not.toHaveBeenCalled();
    expect(ops.getRunStats().map_skipped).toEqual([{ step: 0, reason: 'value_not_found' }]);
    expect(infoLines()).toHaveLength(1);
    expect(infoLines()[0]).toContain('value_not_found');
    expect(infoLines()[0]).toContain('"price"');
    expect(debugLines().some(l => l.includes('field "price" value not found in node text/attributes (xpath /HTML/BODY/P)'))).toBe(true);
  });

  it.each([
    ['ref_missing', { title: 'Title A', price: 'Price 10' }],
    ['ref_missing', { title: 'Title A', price: 'Price 10', _x: { title: 3 } }],
    ['ref_not_integer', { title: 'Title A', price: 'Price 10', _x: { title: 3, price: 'x' } }],
    ['ref_out_of_range', { title: 'Title A', price: 'Price 10', _x: { title: 3, price: 99 } }],
    ['ref_array_for_scalar', { title: 'Title A', price: 'Price 10', _x: { title: 3, price: [4] } }],
  ])('%s', async (reason, item) => {
    const { ops, cm } = await cold(item);
    expect(cm.set).not.toHaveBeenCalled();
    expect(ops.getRunStats().map_skipped).toEqual([{ step: 0, reason }]);
    expect(infoLines()[0]).toContain(reason);
  });

  it('no_items: LLM returned nothing', async () => {
    setupCache();
    generateAIResponse.mockResolvedValue(aiResp('[]'));
    const ops = new Operations(makeCtx(makePage(HTML)));
    await ops.executeTask(TASK);
    expect(ops.getRunStats().map_skipped).toEqual([{ step: 0, reason: 'no_items' }]);
  });

  it('live_dom_unavailable: debug line; tree fallback still stores', async () => {
    setupCache();
    llm({ title: 'Title A', price: 'Price 10', _x: { title: 3, price: 4 } });
    const page = makePage(HTML);
    const base = page.evaluate.getMockImplementation();
    page.evaluate.mockImplementation(async (fn, arg) => { if (arg?.list) throw new Error('boom'); return base(fn, arg); });
    const ops = new Operations(makeCtx(page));
    await ops.executeTask(TASK);
    expect(debugLines().some(l => l.includes('live_dom_unavailable'))).toBe(true);
    expect(ops.getRunStats().map_created).toBe(1);
    expect(ops.getRunStats().map_skipped).toEqual([]);
  });

  it('mode_not_dom: aria mode', async () => {
    setupCache();
    generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ title: 'Title A' }])));
    const ops = new Operations(makeCtx(makePage(HTML, () => [], '- heading "Title A"')), { mode: 'aria' });
    await ops.executeTask(TASK);
    expect(ops.getRunStats().map_skipped).toEqual([{ step: 0, reason: 'mode_not_dom' }]);
  });

  it('step is the extract ordinal', async () => {
    setupCache();
    generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ title: 'Title A', price: 'zzz', _x: { title: 3, price: 4 } }])));
    const ops = new Operations(makeCtx(makePage(HTML)));
    await ops.executeTask({ url: TASK.url, instructions: [
      { name: 'extract', prompt: 'a' }, { name: 'extract', prompt: 'b' }] });
    expect(ops.getRunStats().map_skipped).toEqual([
      { step: 0, reason: 'value_not_found' }, { step: 1, reason: 'value_not_found' }]);
  });
});

describe('extract map skip reasons: replay', () => {
  beforeEach(() => vi.clearAllMocks());
  const ITEM = { title: 'Title A', price: 'Price 10', _x: { title: 3, price: 4 } };

  async function warm({ replay, html = HTML, entry } = {}) {
    const ctl = setupCache(entry);
    if (!entry) { llm(ITEM); await new Operations(makeCtx(makePage(HTML))).executeTask(TASK); }
    logger.info.mockClear(); logger.debug.mockClear();
    llm(ITEM);
    const ops = new Operations(makeCtx(makePage(html, replay)));
    await ops.executeTask(TASK);
    return { ops, ...ctl };
  }

  it('replay_empty_field names the field', async () => {
    const { ops } = await warm({ replay: () => [{ title: 'x', price: '' }] });
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'replay_empty_field' });
    expect(infoLines().some(l => l.includes('replay_empty_field') && l.includes('price'))).toBe(true);
  });

  it('replay_count_mismatch', async () => {
    const { ops } = await warm({ replay: () => [] });
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'replay_count_mismatch' });
  });

  it('replay_error: evaluate throws', async () => {
    const { ops } = await warm({ replay: () => { throw new Error('page closed'); } });
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'replay_error' });
  });

  it('signature_drift', async () => {
    const { ops } = await warm({ html: HTML.replace('<p>', '<div>x</div><p>'), replay: () => [] });
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'signature_drift' });
    expect(infoLines().some(l => l.includes('signature_drift'))).toBe(true);
  });

  it('version_mismatch', async () => {
    const { ops } = await warm({ entry: { schema: { schemaVersion: 1, items: [] }, metadata: { lastDomSignature: 'x', failureCount: 0 } } });
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'version_mismatch' });
  });

  it('shape_invalid', async () => {
    const { ops } = await warm({ entry: { schema: { schemaVersion: 4, kind: 'bogus' }, metadata: { lastDomSignature: 'x', failureCount: 0 } } });
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'shape_invalid' });
  });

  it('ttl_expired: cache reports why get() missed', async () => {
    const ctl = setupCache(null, {});
    llm(ITEM);
    const ops = new Operations(makeCtx(makePage(HTML)));
    ctl.cm.get.mockImplementation(async () => { ctl.cm.lastMissReason = 'ttl_expired'; return null; });
    await ops.executeTask(TASK);
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'ttl_expired' });
    expect(infoLines().some(l => l.includes('ttl_expired'))).toBe(true);
  });

  it('plain cold miss (no entry) is not a skip', async () => {
    setupCache();
    llm(ITEM);
    const ops = new Operations(makeCtx(makePage(HTML)));
    await ops.executeTask(TASK);
    expect(ops.getRunStats().map_skipped).toEqual([]);
  });
});

describe('getRunStats shape', () => {
  it('map_skipped is a copy, empty on fresh instance', () => {
    setupCache();
    const ops = new Operations(makeCtx(makePage(HTML)));
    expect(ops.getRunStats().map_skipped).toEqual([]);
    ops.getRunStats().map_skipped.push({ step: 9, reason: 'x' });
    expect(ops.getRunStats().map_skipped).toEqual([]);
  });
});
