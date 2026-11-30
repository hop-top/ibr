/**
 * Unit tests for Operations.getRunStats(): the machine-readable run-stats
 * shape consumed by `--stats-json` (CLI) and the daemon result.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';

function aiResp(content) {
  return { content, usage: { promptTokens: 5, completionTokens: 3 } };
}

function makePage() {
  const locator = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
    count: vi.fn().mockResolvedValue(1),
    ariaSnapshot: vi.fn().mockResolvedValue('- button "Submit"'),
  };
  return {
    content: vi.fn().mockResolvedValue('<html><head></head><body></body></html>'),
    goto: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(0),
    locator: vi.fn().mockReturnValue(locator),
    getByRole: vi.fn().mockReturnValue(locator),
    getByLabel: vi.fn().mockReturnValue(locator),
    getByText: vi.fn().mockReturnValue(locator),
    getByPlaceholder: vi.fn().mockReturnValue(locator),
  };
}

const ctx = page => ({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' }, page });
const TASK = { url: 'https://example.com', instructions: [{ name: 'click', prompt: 'submit' }] };
const CLICK_RESP = JSON.stringify({ elements: [{ role: 'button', name: 'Submit' }], type: 'click' });

function mockCache(getResult) {
  CacheManager.mockImplementation(function () {
    return {
      init: vi.fn().mockResolvedValue(undefined),
      generateKey: vi.fn().mockReturnValue('k'),
      generatePlanKey: vi.fn().mockReturnValue('pk'),
      invalidate: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(getResult),
      set: vi.fn().mockResolvedValue(undefined),
      recordSuccess: vi.fn().mockResolvedValue(undefined),
      recordFailure: vi.fn().mockResolvedValue(undefined),
    };
  });
}

describe('Operations.getRunStats', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fresh instance: all counters zero, stable shape', () => {
    mockCache(null);
    const ops = new Operations(ctx(makePage()));
    expect(ops.getRunStats()).toEqual({
      tokenUsage: { prompt: 0, completion: 0, total: 0 },
      cache: { hits: 0, misses: 0, created: 0 },
      plan: { cached: false, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 } },
      map_created: 0,
      map_reused: 0,
      map_family_reused: 0,
      map_refs_inferred: 0,
      map_skipped: [],
    });
  });

  it('cache miss: counts miss + created, tokens accumulate', async () => {
    mockCache(null);
    generateAIResponse.mockResolvedValue(aiResp(CLICK_RESP));
    const ops = new Operations(ctx(makePage()));
    await ops.executeTask(TASK);
    const s = ops.getRunStats();
    expect(s.cache.hits).toBe(0);
    expect(s.cache.misses).toBe(1);
    expect(s.cache.created).toBe(1);
    expect(s.tokenUsage).toEqual({ prompt: 5, completion: 3, total: 8 });
  });

  it('cache hit: counts hit, no miss, no created', async () => {
    mockCache({
      schema: { elementDescriptors: [{ role: 'button', name: 'Submit' }], actionType: 'click', actionValue: null },
      metadata: { lastDomSignature: null, failureCount: 0 },
    });
    const ops = new Operations(ctx(makePage()));
    await ops.executeTask(TASK);
    const s = ops.getRunStats();
    expect(s.cache).toEqual({ hits: 1, misses: 0, created: 0 });
    expect(generateAIResponse).not.toHaveBeenCalled();
  });

  it('map hooks increment map_created / map_reused', () => {
    mockCache(null);
    const ops = new Operations(ctx(makePage()));
    ops.recordMapCreated();
    ops.recordMapReused();
    ops.recordMapReused();
    const s = ops.getRunStats();
    expect(s.map_created).toBe(1);
    expect(s.map_reused).toBe(2);
  });

  it('recordMapFamilyReused bumps map_family_reused and map_reused', () => {
    mockCache(null);
    const ops = new Operations(ctx(makePage()));
    ops.recordMapFamilyReused();
    const s = ops.getRunStats();
    expect(s.map_family_reused).toBe(1);
    expect(s.map_reused).toBe(1);
  });

  it('returns a copy; mutating it does not alter counters', () => {
    mockCache(null);
    const ops = new Operations(ctx(makePage()));
    ops.getRunStats().cache.hits = 99;
    expect(ops.getRunStats().cache.hits).toBe(0);
  });
});
