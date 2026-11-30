/**
 * Extract page-map caching (DOM mode): cold run stores xpath map, warm run
 * replays it from the live DOM without an LLM call; drift/miss falls back.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';

const HTML = '<html><head></head><body><h1>Title A</h1><p>Price 10</p></body></html>';
const HTML_STRUCT_CHANGED = '<html><head></head><body><h1>Title A</h1><div>x</div><p>Price 10</p></body></html>';

function aiResp(content) {
  return { content, usage: { promptTokens: 5, completionTokens: 3 } };
}

// xpaths: HTML=/HTML(0) HEAD(1) BODY(2) H1(3) P(4) -> H1 index 3, P index 4
const COLD_RESP = JSON.stringify([{ title: 'Title A', price: 'Price 10', _x: { title: 3, price: 4 } }]);

function makePage(html, replay) {
  const loc = { ariaSnapshot: vi.fn().mockResolvedValue(null) };
  return {
    content: vi.fn().mockResolvedValue(html),
    goto: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockImplementation(async (fn, arg) => {
      if (arg && arg.extractMapItems) return replay(arg.extractMapItems);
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
    enabled: true,
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    generatePlanKey: vi.fn().mockReturnValue('pk'),
    invalidate: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockImplementation(async (t) => (t === 'plan' ? null : store.entry)),
    set: vi.fn().mockImplementation(async (t, k, e) => { if (t === 'plan') return; store.entry = { ...e, metadata: { failureCount: 0, ...e.metadata } }; }),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
  };
  CacheManager.mockImplementation(function () { return cm; });
  return { cm, store };
}

const TASK = { url: 'https://example.com/p', instructions: [{ name: 'extract', prompt: 'get title and price' }] };
const makeCtx = (page) => ({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' }, page });

describe('Operations extract page-map cache (dom mode)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('prompt asks for _x refs in dom mode', async () => {
    setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
    const ops = new Operations(makeCtx(makePage(HTML, () => [])));
    await ops.executeTask(TASK);
    const sys = generateAIResponse.mock.calls[0][1].find(m => m.role === 'system').content;
    expect(sys).toContain('_x');
  });

  it('cold: calls LLM, strips _x from output, stores map, counts created', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
    const ops = new Operations(makeCtx(makePage(HTML, () => [])));
    await ops.executeTask(TASK);

    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(ops.extracts[0]).toEqual([{ title: 'Title A', price: 'Price 10' }]);
    const [type, , entry] = cm.set.mock.calls[0];
    expect(type).toBe('extract');
    expect(entry.schema.schemaVersion).toBe(4);
    expect(entry.schema.kind).toBe('items');
    expect(entry.schema.items).toEqual([{ title: '/HTML/BODY/H1', price: '/HTML/BODY/P' }]);
    const s = ops.getRunStats();
    expect(s.map_created).toBe(1);
    expect(s.map_reused).toBe(0);
    expect(s.cache).toMatchObject({ hits: 0, misses: 1, created: 1 });
  });

  it('warm: replays map from live DOM, no LLM call, counts reused/hit', async () => {
    const { store } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
    await new Operations(makeCtx(makePage(HTML, () => []))).executeTask(TASK);
    generateAIResponse.mockClear();

    const replay = vi.fn(items => items.map(it => Object.fromEntries(Object.keys(it).map(f => [f, f === 'title' ? 'Title B' : 'Price 11']))));
    const ops = new Operations(makeCtx(makePage(HTML.replace('Title A', 'Title B'), replay)));
    await ops.executeTask(TASK);

    expect(generateAIResponse).not.toHaveBeenCalled();
    expect(replay).toHaveBeenCalledWith([{ title: '/HTML/BODY/H1', price: '/HTML/BODY/P' }]);
    expect(ops.extracts[0]).toEqual([{ title: 'Title B', price: 'Price 11' }]);
    const s = ops.getRunStats();
    expect(s.map_reused).toBe(1);
    expect(s.map_created).toBe(0);
    expect(s.cache).toMatchObject({ hits: 1, misses: 0, created: 0 });
    expect(store.entry).not.toBeNull();
  });

  it('structure drift: falls back to LLM and re-creates map', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
    await new Operations(makeCtx(makePage(HTML, () => []))).executeTask(TASK);
    generateAIResponse.mockClear();
    cm.set.mockClear();
    // changed layout: P is now xpath index 5 (DIV took 4)
    generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ title: 'Title A', price: 'Price 10', _x: { title: 3, price: 5 } }])));

    const replay = vi.fn();
    const ops = new Operations(makeCtx(makePage(HTML_STRUCT_CHANGED, replay)));
    await ops.executeTask(TASK);

    expect(replay).not.toHaveBeenCalled();
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(cm.set).toHaveBeenCalledTimes(1);
    expect(ops.getRunStats()).toMatchObject({ map_created: 1, map_reused: 0 });
  });

  it('selector miss / empty value: falls back to LLM, records failure, re-creates', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
    await new Operations(makeCtx(makePage(HTML, () => []))).executeTask(TASK);
    generateAIResponse.mockClear();
    cm.set.mockClear();

    const ops = new Operations(makeCtx(makePage(HTML, items => items.map(() => ({ title: null, price: '' })))));
    await ops.executeTask(TASK);

    expect(cm.recordFailure).toHaveBeenCalledWith('extract', 'k');
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    expect(cm.set).toHaveBeenCalledTimes(1);
    expect(ops.extracts[0]).toEqual([{ title: 'Title A', price: 'Price 10' }]);
    expect(ops.getRunStats()).toMatchObject({ map_created: 1, map_reused: 0 });
  });

  it('old schemaVersion entry ignored', async () => {
    const { cm, store } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
    await new Operations(makeCtx(makePage(HTML, () => []))).executeTask(TASK);
    store.entry.schema.schemaVersion = 0;
    generateAIResponse.mockClear();

    const replay = vi.fn();
    const ops = new Operations(makeCtx(makePage(HTML, replay)));
    await ops.executeTask(TASK);
    expect(replay).not.toHaveBeenCalled();
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
  });

  it('LLM reply without refs: no map stored', async () => {
    const { cm } = setupCache();
    generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ title: 'Title A' }])));
    const ops = new Operations(makeCtx(makePage(HTML, () => [])));
    await ops.executeTask(TASK);
    expect(cm.set).not.toHaveBeenCalled();
    expect(ops.extracts[0]).toEqual([{ title: 'Title A' }]);
    expect(ops.getRunStats().map_created).toBe(0);
  });

  describe('mode selection (ARIA-quality page)', () => {
    const ariaPage = (html, replay) => {
      const page = makePage(html, replay);
      page.locator().ariaSnapshot.mockResolvedValue('- heading "Title A"');
      return page;
    };
    const sysOf = (call) => call[1].find(m => m.role === 'system').content;

    it('auto: cold run uses DOM prompt (_x refs) and stores a map', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
      const ops = new Operations(makeCtx(ariaPage(HTML, () => [])));
      await ops.executeTask(TASK);
      expect(generateAIResponse).toHaveBeenCalledTimes(1);
      expect(sysOf(generateAIResponse.mock.calls[0])).toContain('_x');
      expect(cm.set).toHaveBeenCalledTimes(1);
      expect(ops.extracts[0]).toEqual([{ title: 'Title A', price: 'Price 10' }]);
      expect(ops.getRunStats()).toMatchObject({ map_created: 1, map_reused: 0 });
    });

    it('auto: second run replays the map, no LLM call', async () => {
      setupCache();
      generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
      await new Operations(makeCtx(ariaPage(HTML, () => []))).executeTask(TASK);
      generateAIResponse.mockClear();
      const replay = vi.fn(items => items.map(() => ({ title: 'Title A', price: 'Price 10' })));
      const ops = new Operations(makeCtx(ariaPage(HTML, replay)));
      await ops.executeTask(TASK);
      expect(generateAIResponse).not.toHaveBeenCalled();
      expect(replay).toHaveBeenCalled();
      expect(ops.getRunStats()).toMatchObject({ map_reused: 1, map_created: 0 });
    });

    it('forced aria: replays an existing map, no LLM call', async () => {
      setupCache();
      generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
      await new Operations(makeCtx(makePage(HTML, () => []))).executeTask(TASK); // dom-built map
      generateAIResponse.mockClear();
      const replay = vi.fn(items => items.map(() => ({ title: 'Title A', price: 'Price 10' })));
      const ops = new Operations(makeCtx(ariaPage(HTML, replay)), { mode: 'aria' });
      await ops.executeTask(TASK);
      expect(generateAIResponse).not.toHaveBeenCalled();
      expect(ops.getRunStats()).toMatchObject({ map_reused: 1, map_created: 0 });
    });

    it('forced aria: no map -> ARIA prompt, nothing stored', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ title: 'A' }])));
      const ops = new Operations(makeCtx(ariaPage(HTML, () => [])), { mode: 'aria' });
      await ops.executeTask(TASK);
      expect(sysOf(generateAIResponse.mock.calls[0])).not.toContain('_x');
      expect(cm.set).not.toHaveBeenCalled();
      expect(ops.extracts[0]).toEqual([{ title: 'A' }]);
      expect(ops.getRunStats().map_created).toBe(0);
    });

    it('cache disabled: auto keeps the ARIA prompt, no map lookup', async () => {
      const { cm } = setupCache();
      cm.enabled = false;
      generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ title: 'A' }])));
      const ops = new Operations(makeCtx(ariaPage(HTML, () => [])));
      await ops.executeTask(TASK);
      expect(sysOf(generateAIResponse.mock.calls[0])).not.toContain('_x');
      expect(cm.set).not.toHaveBeenCalled();
    });

    it('forced dom: unchanged (builds map with refs prompt)', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(COLD_RESP));
      const ops = new Operations(makeCtx(ariaPage(HTML, () => [])), { mode: 'dom' });
      await ops.executeTask(TASK);
      expect(sysOf(generateAIResponse.mock.calls[0])).toContain('_x');
      expect(cm.set).toHaveBeenCalledTimes(1);
    });
  });

  describe('attribute-valued fields', () => {
    const IMG = '<html><head></head><body><img title="Caption A" src="a.png"><p>Price 10</p></body></html>';
    // HTML0 HEAD1 BODY2 IMG3 P4
    const resp = (caption) => JSON.stringify([{ caption, price: 'Price 10', _x: { caption: 3, price: 4 } }]);

    it('cold: records the attribute that produced the value', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(resp('Caption A')));
      await new Operations(makeCtx(makePage(IMG, () => []))).executeTask(TASK);
      expect(cm.set.mock.calls[0][2].schema.items).toEqual([
        { caption: { xpath: '/HTML/BODY/IMG', attr: 'title' }, price: '/HTML/BODY/P' },
      ]);
    });

    it('warm: replay is handed the attr spec and hits without LLM', async () => {
      setupCache();
      generateAIResponse.mockResolvedValue(aiResp(resp('Caption A')));
      await new Operations(makeCtx(makePage(IMG, () => []))).executeTask(TASK);
      generateAIResponse.mockClear();
      const replay = vi.fn(items => items.map(() => ({ caption: 'Caption B', price: 'Price 11' })));
      const ops = new Operations(makeCtx(makePage(IMG.replace('Caption A', 'Caption B'), replay)));
      await ops.executeTask(TASK);
      expect(replay).toHaveBeenCalledWith([{ caption: { xpath: '/HTML/BODY/IMG', attr: 'title' }, price: '/HTML/BODY/P' }]);
      expect(generateAIResponse).not.toHaveBeenCalled();
      expect(ops.getRunStats()).toMatchObject({ map_reused: 1, map_created: 0 });
    });

    it('value matching neither text nor attribute: no map stored', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(resp('Totally different')));
      const ops = new Operations(makeCtx(makePage(IMG, () => [])));
      await ops.executeTask(TASK);
      expect(cm.set).not.toHaveBeenCalled();
      expect(ops.getRunStats()).toMatchObject({ map_created: 0 });
      expect(ops.extracts[0][0].caption).toBe('Totally different');
    });
  });
});

describe('extract cache key text (stable across LLM-rewritten instructions)', () => {
  beforeEach(() => vi.clearAllMocks());

  const keyTexts = async (userText, instructions, url = 'https://example.com/p') => {
    const { cm } = setupCache();
    cm.generateFamilyKey = vi.fn().mockReturnValue(null);
    generateAIResponse
      .mockResolvedValueOnce(aiResp(JSON.stringify({ url, instructions })))
      .mockResolvedValue(aiResp(JSON.stringify([{ title: 'A' }])));
    const ops = new Operations(makeCtx(makePage(HTML, () => [])), { extractFamily: true });
    const task = await ops.parseTaskDescription(userText);
    await ops.executeTask(task);
    return {
      exact: cm.generateKey.mock.calls.filter(c => c[2] === 'extract').map(c => c[1]),
      family: cm.generateFamilyKey.mock.calls.map(c => c[1]),
    };
  };
  const ex = (prompt) => ({ name: 'extract', prompt });

  it('same user text, different rewritten prompt => same key text', async () => {
    const user = 'url: https://example.com/p\ninstructions:\n  - extract the title';
    const a = await keyTexts(user, [ex('Extract the title')]);
    const b = await keyTexts(user, [ex('the title')]);
    expect(a.exact).toEqual(b.exact);
    expect(a.exact[0]).not.toContain('Extract the title');
  });

  it('different user text => different key text', async () => {
    const a = await keyTexts('url: https://example.com/p\n- extract the title', [ex('t')]);
    const b = await keyTexts('url: https://example.com/p\n- extract the price', [ex('t')]);
    expect(a.exact).not.toEqual(b.exact);
  });

  it('different extract step => different key text', async () => {
    const r = await keyTexts('url: https://example.com/p\n- extract title\n- extract price', [ex('a'), ex('b')]);
    expect(r.exact).toHaveLength(2);
    expect(r.exact[0]).not.toBe(r.exact[1]);
  });

  it('family key text: same across ids, follows the same rule', async () => {
    const a = await keyTexts('url: https://example.com/item/1\n- extract title', [ex('Extract title')], 'https://example.com/item/1');
    const b = await keyTexts('url: https://example.com/item/2\n- extract title', [ex('title')], 'https://example.com/item/2');
    expect(a.family).toEqual(b.family);
    expect(a.family.length).toBeGreaterThan(0);
  });

  describe('source resolution reads the live DOM', () => {
    const HTML_T = '<html><head></head><body><h1>Title A</h1><time datetime="2026-05-01T10:00:00Z">2 days ago</time></body></html>';
    // xpaths: HTML0 HEAD1 BODY2 H1=3 TIME=4
    const RESP = JSON.stringify([{ title: 'Title A', posted: '2026-05-01T10:00:00Z', _x: { title: 3, posted: 4 } }]);

    it('simplifier option OFF: datetime (absent from simplified tree) resolves via live attrs -> {xpath, attr}', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(RESP));
      const page = makePage(HTML_T, () => []);
      const base = page.evaluate.getMockImplementation();
      page.evaluate.mockImplementation(async (fn, arg) => {
        if (arg && arg.list) {
          return arg.list.map(([x]) => x === 4
            ? [4, { own: '2 days ago', text: '2 days ago', attrs: { datetime: '2026-05-01T10:00:00Z' } }]
            : [3, { own: 'Title A', text: 'Title A', attrs: {} }]);
        }
        return base(fn, arg);
      });
      const ops = new Operations(makeCtx(page));
      expect(ops.valueAttrs).toBe(false);
      await ops.executeTask(TASK);
      const [, , entry] = cm.set.mock.calls[0];
      expect(entry.schema.items).toEqual([{ title: '/HTML/BODY/H1', posted: { xpath: '/HTML/BODY/TIME', attr: 'datetime' } }]);
    });

    it('no live DOM (evaluate unusable): falls back to simplified tree, so datetime has no source -> no map', async () => {
      const { cm } = setupCache();
      generateAIResponse.mockResolvedValue(aiResp(RESP));
      const ops = new Operations(makeCtx(makePage(HTML_T, () => [])));
      await ops.executeTask(TASK);
      expect(cm.set).not.toHaveBeenCalled();
    });
  });
});
