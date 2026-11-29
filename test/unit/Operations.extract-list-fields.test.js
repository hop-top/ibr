/**
 * Extract page-map cache: list-valued fields (array of refs per field).
 * Cold stores ordered per-element sources; replay returns arrays; row
 * templates use a repeated sub-selector only when all siblings were extracted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';

const aiResp = (content) => ({ content, usage: { promptTokens: 5, completionTokens: 3 } });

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

const makeCtx = (page) => ({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' }, page });

describe('list-valued field, single record (items map)', () => {
  const TASK = { url: 'https://example.com/p', instructions: [{ name: 'extract', prompt: 'get title and tags' }] };
  const html = (tags) => `<html><head></head><body><h1>Title A</h1><ul>${tags.map(t => `<li>${t}</li>`).join('')}</ul></body></html>`;
  // HTML0 HEAD1 BODY2 H1=3 UL4 LI[1]=5 LI[2]=6
  const COLD = JSON.stringify([{ title: 'Title A', tags: ['js', 'css'], _x: { title: 3, tags: [5, 6] } }]);
  const SPEC = { title: '/HTML/BODY/H1', tags: ['/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]'] };

  beforeEach(() => vi.clearAllMocks());

  it('cold: arrays stay arrays, _x stripped, ordered sources stored', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD));
    const ops = new Operations(makeCtx(makePage(html(['js', 'css']))));
    await ops.executeTask(TASK);
    expect(ops.extracts[0]).toEqual([{ title: 'Title A', tags: ['js', 'css'] }]);
    const schema = cm.set.mock.calls[0][2].schema;
    expect(schema).toEqual({ schemaVersion: 4, kind: 'items', items: [SPEC] });
    expect(ops.getRunStats().map_created).toBe(1);
  });

  it('prompt documents array refs for array-valued fields', async () => {
    setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD));
    await new Operations(makeCtx(makePage(html(['js', 'css'])))).executeTask(TASK);
    const sys = generateAIResponse.mock.calls[0][1].find(m => m.role === 'system').content;
    expect(sys).toMatch(/array of x indexes|array of indexes/i);
  });

  it('warm: replays each source, returns arrays, no LLM', async () => {
    setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD));
    await new Operations(makeCtx(makePage(html(['js', 'css'])))).executeTask(TASK);
    generateAIResponse.mockClear();
    const replay = vi.fn(() => [{ title: 'Title B', tags: ['go', 'rust'] }]);
    const ops = new Operations(makeCtx(makePage(html(['go', 'rust']), replay)));
    await ops.executeTask(TASK);
    expect(replay).toHaveBeenCalledWith([SPEC]);
    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(ops.extracts[0]).toEqual([{ title: 'Title B', tags: ['go', 'rust'] }]);
    expect(ops.getRunStats().map_reused).toBe(1);
  });

  it.each([
    ['empty element', [{ title: 'T', tags: ['go', ''] }], 'replay_empty_field'],
    ['missing element', [{ title: 'T', tags: ['go', null] }], 'replay_empty_field'],
    ['empty array', [{ title: 'T', tags: [] }], 'replay_count_mismatch'],
    ['scalar where list stored', [{ title: 'T', tags: 'go' }], 'replay_empty_field'],
  ])('warm: %s rejects replay, falls back to LLM', async (_n, bad, reason) => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD));
    await new Operations(makeCtx(makePage(html(['js', 'css'])))).executeTask(TASK);
    generateAIResponse.mockClear();
    generateAIResponse.mockResolvedValue(aiResp(COLD));
    const ops = new Operations(makeCtx(makePage(html(['js', 'css']), () => bad)));
    await ops.executeTask(TASK);
    expect(cm.recordFailure).toHaveBeenCalledWith('extract', 'k');
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason });
  });

  it('old v3 entry is re-created as v4', async () => {
    const { store } = setupCache({
      schema: { schemaVersion: 3, kind: 'items', items: [{ title: '/HTML/BODY/H1' }] },
      metadata: { lastDomSignature: 'x', failureCount: 0 },
    });
    generateAIResponse.mockResolvedValue(aiResp(COLD));
    const ops = new Operations(makeCtx(makePage(html(['js', 'css']))));
    await ops.executeTask(TASK);
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(store.entry.schema.schemaVersion).toBe(4);
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'version_mismatch' });
  });

  it('array value but scalar ref: no map, LLM output untouched', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ title: 'Title A', tags: ['js', 'css'], _x: { title: 3, tags: 5 } }])));
    const ops = new Operations(makeCtx(makePage(html(['js', 'css']))));
    await ops.executeTask(TASK);
    expect(cm.set).not.toHaveBeenCalled();
    expect(ops.extracts[0]).toEqual([{ title: 'Title A', tags: ['js', 'css'] }]);
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'ref_not_array' });
  });
});

describe('list-valued field in row template', () => {
  const TASK = { url: 'https://example.com/l', instructions: [{ name: 'extract', prompt: 'get names and tags of every row' }] };
  const rows = (spans) => spans.map((n, k) => `<li><a>Name ${k + 1}</a>${Array.from({ length: n }, (_, s) => `<span>t${k + 1}${s + 1}</span>`).join('')}</li>`).join('');
  const LIST_HTML = (spans) => `<html><head></head><body><ul>${rows(spans)}</ul></body></html>`;
  // HTML0 HEAD1 BODY2 UL3 | LI4 A5 SPAN[1]6 SPAN[2]7 | LI8 A9 SPAN[1]10 SPAN[2]11 SPAN[3]12 | LI13 A14 15 16
  const resp = (spans) => {
    let x = 4;
    return JSON.stringify(spans.map((n, k) => {
      const a = x + 1;
      const tags = Array.from({ length: n }, (_, s) => x + 2 + s);
      x += 2 + n;
      return { name: `Name ${k + 1}`, tags: tags.map((_, s) => `t${k + 1}${s + 1}`), _x: { name: a, tags } };
    }));
  };
  const EACH = { container: '/HTML/BODY/UL', rowTag: 'LI', fields: { name: ['A'], tags: { each: { segs: [], tag: 'SPAN' } } } };

  beforeEach(() => vi.clearAllMocks());

  it('all siblings extracted: stores repeated sub-selector; warm with other counts replays w/o LLM', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(resp([2, 3, 2])));
    await new Operations(makeCtx(makePage(LIST_HTML([2, 3, 2])))).executeTask(TASK);
    expect(cm.set.mock.calls[0][2].schema).toEqual({ schemaVersion: 4, kind: 'list', ...EACH });
    generateAIResponse.mockClear();

    const replay = vi.fn(() => [{ name: 'a', tags: ['x'] }, { name: 'b', tags: ['y', 'z', 'w'] }]);
    const ops = new Operations(makeCtx(makePage(LIST_HTML([2, 2]), replay)));
    await ops.executeTask(TASK);
    expect(replay).toHaveBeenCalledWith(EACH);
    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(ops.extracts[0]).toEqual([{ name: 'a', tags: ['x'] }, { name: 'b', tags: ['y', 'z', 'w'] }]);
  });

  it('warm: a row whose tag list is empty rejects replay', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(resp([2, 3, 2])));
    await new Operations(makeCtx(makePage(LIST_HTML([2, 3, 2])))).executeTask(TASK);
    generateAIResponse.mockClear();
    generateAIResponse.mockResolvedValue(aiResp(resp([2, 2])));
    const ops = new Operations(makeCtx(makePage(LIST_HTML([2, 2]), () => [{ name: 'a', tags: ['x'] }, { name: 'b', tags: [] }])));
    await ops.executeTask(TASK);
    expect(cm.recordFailure).toHaveBeenCalled();
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(ops.getRunStats().map_skipped).toContainEqual({ step: 0, reason: 'replay_count_mismatch' });
  });

  it('LLM extracted only some siblings: fixed per-index sources, no sub-selector', async () => {
    const { cm } = setupCache();
    // page rows have 3 SPANs each; LLM listed the first two
    const r = JSON.parse(resp([2, 2, 2]));
    // re-index for 3-span rows: LI=4+5k A=5+5k SPANs 6+5k..8+5k
    r.forEach((rec, k) => { rec._x = { name: 5 + 5 * k, tags: [6 + 5 * k, 7 + 5 * k] }; });
    generateAIResponse.mockResolvedValue(aiResp(JSON.stringify(r)));
    await new Operations(makeCtx(makePage(LIST_HTML([3, 3, 3])))).executeTask(TASK);
    const schema = cm.set.mock.calls[0][2].schema;
    expect(schema.kind).toBe('list');
    expect(schema.fields.tags).toEqual({ list: [['SPAN[1]'], ['SPAN[2]']] });
  });
});
