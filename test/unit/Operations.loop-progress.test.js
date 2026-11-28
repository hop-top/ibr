/**
 * Regression: a loop whose body cannot change the page never ends.
 *
 * Bug: a planned loop of extracts over a static results page kept finding
 * its condition element, so the same extracts repeated until the
 * 100-iteration cap (runs timed out). A loop must stop once an iteration
 * makes no progress: no page-affecting step ran, the page URL did not
 * change, and its extracted data equals the previous iteration's.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';
import logger from '../../src/utils/logger.js';

CacheManager.mockImplementation(function () { return ({
  init: vi.fn().mockResolvedValue(undefined),
  generateKey: vi.fn().mockReturnValue('k'),
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue(undefined),
  recordSuccess: vi.fn().mockResolvedValue(undefined),
  recordFailure: vi.fn().mockResolvedValue(undefined),
}); });

function makePage(urlFn = () => 'https://example.com/results') {
  const locator = {
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
    fill: vi.fn().mockResolvedValue(undefined),
    type: vi.fn().mockResolvedValue(undefined),
    press: vi.fn().mockResolvedValue(undefined),
    count: vi.fn().mockResolvedValue(1),
    ariaSnapshot: vi.fn().mockResolvedValue('- button "Next"'),
  };
  return {
    url: vi.fn(urlFn),
    content: vi.fn().mockResolvedValue('<html><head></head><body></body></html>'),
    goto: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(0),
    locator: vi.fn().mockReturnValue(locator),
    getByRole: vi.fn().mockReturnValue(locator),
    getByLabel: vi.fn().mockReturnValue(locator),
    getByText: vi.fn().mockReturnValue(locator),
    getByPlaceholder: vi.fn().mockReturnValue(locator),
    _locator: locator,
  };
}

const ctx = (page) => ({
  aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' },
  page,
});
const aiResp = (content) => ({ content, usage: { promptTokens: 5, completionTokens: 3 } });
const FOUND = JSON.stringify([{ role: 'button', name: 'Next' }]);
const NOT_FOUND = JSON.stringify([]);
const CLICK = JSON.stringify({ elements: [{ role: 'button', name: 'Next' }], type: 'click' });

/**
 * Drive the AI stub per loop iteration. Each iteration makes
 * `callsPerIteration` calls (condition find first, then body calls);
 * `onBody(iteration, offset)` answers body calls. The condition is found
 * while `iteration <= foundIterations`.
 */
function script({ callsPerIteration, foundIterations = Infinity, onBody }) {
  let call = 0;
  generateAIResponse.mockImplementation(async () => {
    const iteration = Math.floor(call / callsPerIteration) + 1;
    const offset = call % callsPerIteration;
    call++;
    if (offset === 0) return aiResp(iteration <= foundIterations ? FOUND : NOT_FOUND);
    return aiResp(onBody(iteration, offset));
  });
}

const loopTask = (instructions) => ({
  url: 'https://example.com/results',
  instructions: [{ name: 'loop', prompt: 'for each result', instructions }],
});

const noProgressWarned = () =>
  logger.warn.mock.calls.some(([msg]) => /no progress/i.test(msg));
const capWarned = () =>
  logger.warn.mock.calls.some(([msg]) => /maximum iteration limit/.test(msg));

describe('Operations loop — no-progress termination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('static page + extract-only body stops after the second identical iteration', async () => {
    const ops = new Operations(ctx(makePage()));
    script({ callsPerIteration: 2, onBody: () => JSON.stringify([{ title: 'Paper A' }]) });

    await ops.executeTask(loopTask([{ name: 'extract', prompt: 'extract the title' }]));

    // 2 iterations x (find + extract); no third condition find
    expect(generateAIResponse).toHaveBeenCalledTimes(4);
    expect(ops.extracts).toEqual([[{ title: 'Paper A' }], [{ title: 'Paper A' }]]);
    expect(noProgressWarned()).toBe(true);
    expect(capWarned()).toBe(false);
  }, 15000);

  it('static page + several extracts per iteration (planned per-item loop) stops after 2 iterations', async () => {
    const ops = new Operations(ctx(makePage()));
    const fields = ['title', 'authors', 'abstract', 'url'];
    script({
      callsPerIteration: 5,
      onBody: (_it, offset) => JSON.stringify([{ [fields[offset - 1]]: `v-${offset}` }]),
    });

    await ops.executeTask(loopTask(fields.map((f) => ({ name: 'extract', prompt: `extract the ${f}` }))));

    expect(generateAIResponse).toHaveBeenCalledTimes(10);
    expect(ops.extracts).toHaveLength(8);
    expect(noProgressWarned()).toBe(true);
  }, 15000);

  it('keeps looping while extracted data changes each iteration, until the condition fails', async () => {
    const ops = new Operations(ctx(makePage()));
    script({
      callsPerIteration: 2,
      foundIterations: 5,
      onBody: (it) => JSON.stringify([{ title: `Paper ${it}` }]),
    });

    await ops.executeTask(loopTask([{ name: 'extract', prompt: 'extract the title' }]));

    expect(ops.extracts).toHaveLength(5);
    expect(ops.extracts[4]).toEqual([{ title: 'Paper 5' }]);
    expect(noProgressWarned()).toBe(false);
  }, 15000);

  it('keeps looping while the page URL changes each iteration, even with identical data', async () => {
    let pageNo = 1;
    const ops = new Operations(ctx(makePage(() => `https://example.com/results?page=${pageNo}`)));
    script({
      callsPerIteration: 2,
      foundIterations: 4,
      onBody: () => {
        pageNo++; // body extract observes a page that moved on
        return JSON.stringify([{ heading: 'Results' }]);
      },
    });

    await ops.executeTask(loopTask([{ name: 'extract', prompt: 'extract the heading' }]));

    expect(ops.extracts).toHaveLength(4);
    expect(noProgressWarned()).toBe(false);
  }, 15000);

  it('keeps looping when the body runs a page action, even with identical data and URL', async () => {
    const page = makePage();
    const ops = new Operations(ctx(page));
    script({
      callsPerIteration: 3,
      foundIterations: 4,
      onBody: (_it, offset) => (offset === 1 ? CLICK : JSON.stringify([{ heading: 'Results' }])),
    });

    await ops.executeTask(loopTask([
      { name: 'click', prompt: 'load more' },
      { name: 'extract', prompt: 'extract the heading' },
    ]));

    expect(page._locator.click).toHaveBeenCalledTimes(4);
    expect(ops.extracts).toHaveLength(4);
    expect(noProgressWarned()).toBe(false);
  }, 15000);

  it('still hard-caps at 100 iterations when every iteration makes progress', async () => {
    const ops = new Operations(ctx(makePage()));
    script({ callsPerIteration: 2, onBody: (it) => JSON.stringify([{ n: it }]) });

    await expect(ops.executeTask(loopTask([{ name: 'extract', prompt: 'extract n' }])))
      .resolves.not.toThrow();

    expect(ops.extracts).toHaveLength(100);
    expect(capWarned()).toBe(true);
    expect(noProgressWarned()).toBe(false);
  }, 15000);
});
