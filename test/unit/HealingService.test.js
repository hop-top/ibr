import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createDomSignature } from '../../src/cache/CacheUtils.js';

vi.mock('@hop-top/fit', () => ({
  Session: vi.fn().mockImplementation(function (advisor, executionAdapter, scorer) { return ({
    run: vi.fn(async (prompt) => {
      const advice = await advisor.generateAdvice({ prompt });
      const step = await executionAdapter.call(prompt, advice);
      const reward = await scorer.score(step.output, {});
      return { ...step, reward };
    }),
  }); }),
}));

vi.mock('../../src/ai/provider.js', () => ({
  generateAIResponse: vi.fn(),
}));

vi.mock('../../src/browser/resolvers/InfraManager.js', () => ({
  infraManager: {
    getStrategyForUrl: vi.fn(() => ({ providers: ['local'] })),
  },
}));

vi.mock('../../src/utils/logger.js');

import { Session } from '@hop-top/fit';
import { generateAIResponse } from '../../src/ai/provider.js';
import { HealingService } from '../../src/services/HealingService.js';

function makePage({ url = 'https://example.com' } = {}) {
  return {
    url: vi.fn().mockReturnValue(url),
    content: vi.fn().mockResolvedValue('<html><body><button id="target">Click me</button></body></html>'),
    // One element removed by the hypothesised rule (a rule matching nothing removes 0).
    evaluate: vi.fn().mockResolvedValue(1),
  };
}

function makeLocator(isVisible = true) {
  return {
    isVisible: vi.fn().mockResolvedValue(isVisible),
    isEnabled: vi.fn().mockResolvedValue(true),
  };
}

describe('HealingService', () => {
  let testTmpDir;
  let learningsFile;

  beforeEach(async () => {
    vi.clearAllMocks();
    testTmpDir = path.join(os.tmpdir(), `ibr-learnings-test-${Date.now()}`);
    learningsFile = path.join(testTmpDir, 'learnings.json');
    process.env.IBR_LEARNINGS_FILE = learningsFile;
    await fs.mkdir(testTmpDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(testTmpDir, { recursive: true, force: true });
    delete process.env.IBR_LEARNINGS_FILE;
  });

  it('should hypothesize a fix and return it when successful', async () => {
    const generatedRule = {
      id: 'fix-1',
      urlPattern: 'example\\.com',
      domMutations: { remove: ['.overlay'] },
    };
    generateAIResponse.mockResolvedValue({
      content: JSON.stringify(generatedRule),
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });

    const mockOps = {
      ctx: {
        aiProvider: {
          modelInstance: { id: 'fake-model' },
        },
      },
    };

    const service = new HealingService(mockOps);
    await service.init();

    const page = makePage();
    const locator = makeLocator();
    const error = new Error('element is obscured');

    const result = await service.attemptHeal(page, { prompt: 'click button' }, locator, error);

    expect(result).toEqual(generatedRule);
    expect(generateAIResponse).toHaveBeenCalledOnce();
    expect(Session).toHaveBeenCalledOnce();
  });

  it('should record success in LearningsStore', async () => {
    const generatedRule = {
      id: 'fix-1',
      urlPattern: 'example\\.com',
      domMutations: { remove: ['.overlay'] },
    };
    generateAIResponse.mockResolvedValue({
      content: JSON.stringify(generatedRule),
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });

    const mockOps = {
      ctx: {
        aiProvider: {
          modelInstance: { id: 'fake-model' },
        },
      },
    };

    const service = new HealingService(mockOps);
    await service.init();

    const page = makePage();
    const locator = makeLocator();
    const error = new Error('obscured');

    const healed = await service.attemptHeal(page, { prompt: 'click' }, locator, error);
    // Nothing is learned until the caller's retry succeeded.
    expect(service.learningsStore.learnings).toEqual({});
    await service.commit(healed);

    const html = await page.content();
    const signature = createDomSignature(html);
    const learnings = service.learningsStore.getSimilarLearnings(signature, 'Error');
    expect(learnings).toEqual([generatedRule]);

    const persisted = JSON.parse(await fs.readFile(learningsFile, 'utf8'));
    expect(persisted[`${signature}:Error`]).toEqual([generatedRule]);
  });

  describe('relocate hypothesis', () => {
    const mockOps = { ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } };
    const relocateRule = {
      id: 'relocate-1',
      action: 'relocate',
      descriptor: { role: 'combobox', name: 'Field' },
    };

    function makeTarget(count, usable = false) {
      return {
        count: vi.fn().mockResolvedValue(count),
        isVisible: vi.fn().mockResolvedValue(usable),
        isEnabled: vi.fn().mockResolvedValue(usable),
      };
    }

    function makeCandidate({ count = 1, visible = true, enabled = true } = {}) {
      return {
        count: vi.fn().mockResolvedValue(count),
        isVisible: vi.fn().mockResolvedValue(visible),
        isEnabled: vi.fn().mockResolvedValue(enabled),
      };
    }

    function pageWith(candidate) {
      return { ...makePage(), getByRole: vi.fn().mockReturnValue(candidate) };
    }

    function healerReturns(rule) {
      generateAIResponse.mockResolvedValue({
        content: JSON.stringify(rule),
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      });
    }

    it('returns the relocated locator when the target matches nothing', async () => {
      healerReturns(relocateRule);
      const candidate = makeCandidate();
      const page = pageWith(candidate);
      const service = new HealingService(mockOps);
      await service.init();

      const fix = await service.attemptHeal(page, { prompt: 'open the field select' }, makeTarget(0), new Error('not found'));

      expect(fix).toMatchObject({ action: 'relocate', descriptor: relocateRule.descriptor });
      expect(fix.locator).toBe(candidate);
      expect(page.getByRole).toHaveBeenCalledWith('combobox', { name: 'Field' });
      // No DOM mutation for a relocation, and nothing persisted as a learning.
      expect(page.evaluate).not.toHaveBeenCalled();
      expect(service.learningsStore.learnings).toEqual({});
    });

    it('offers relocation in the prompt only when the target cannot be acted on', async () => {
      healerReturns(relocateRule);
      const service = new HealingService(mockOps);
      await service.init();

      await service.attemptHeal(pageWith(makeCandidate()), { prompt: 'click' }, makeTarget(0), new Error('x'));
      expect(generateAIResponse.mock.calls[0][1][0].content).toMatch(/"action": "relocate"/);

      generateAIResponse.mockClear();
      await service.attemptHeal(pageWith(makeCandidate()), { prompt: 'click' }, makeTarget(1, true), new Error('x'));
      expect(generateAIResponse.mock.calls[0][1][0].content).not.toMatch(/relocate/);
    });

    it('offers relocation for an inert or read-only single match (fill), not for a usable one', async () => {
      healerReturns(relocateRule);
      const service = new HealingService(mockOps);
      await service.init();
      const inert = { ...makeTarget(1, true), evaluate: vi.fn(async (fn) => fn.toString().includes('inert')) };
      const readOnly = { ...makeTarget(1, true), isEditable: vi.fn().mockResolvedValue(false) };
      const usable = { ...makeTarget(1, true), isEditable: vi.fn().mockResolvedValue(true), evaluate: vi.fn().mockResolvedValue(false) };

      for (const [target, name, offered] of [[inert, 'click', true], [readOnly, 'fill', true], [readOnly, 'click', false], [usable, 'fill', false]]) {
        generateAIResponse.mockClear();
        await service.attemptHeal(pageWith(makeCandidate()), { name, prompt: 'x' }, target, new Error('x'));
        const content = generateAIResponse.mock.calls[0][1][0].content;
        expect(/"action": "relocate"/.test(content)).toBe(offered);
      }
    });

    it('rejects a relocation while the original target is a usable single match', async () => {
      healerReturns(relocateRule);
      const service = new HealingService(mockOps);
      await service.init();

      const fix = await service.attemptHeal(pageWith(makeCandidate()), { prompt: 'click' }, makeTarget(1, true), new Error('x'));

      expect(fix).toBeNull();
    });

    it('offers and accepts a relocation for an ambiguous or hidden target', async () => {
      healerReturns(relocateRule);
      const service = new HealingService(mockOps);
      await service.init();

      for (const target of [makeTarget(2, true), makeTarget(1, false)]) {
        generateAIResponse.mockClear();
        const fix = await service.attemptHeal(pageWith(makeCandidate()), { prompt: 'click' }, target, new Error('x'));
        expect(generateAIResponse.mock.calls[0][1][0].content).toMatch(/"action": "relocate"/);
        expect(fix).toMatchObject({ action: 'relocate' });
      }
    });

    it('offers relocation for a null target (nothing was found)', async () => {
      healerReturns(relocateRule);
      const service = new HealingService(mockOps);
      await service.init();

      const fix = await service.attemptHeal(pageWith(makeCandidate()), { prompt: 'click' }, null, new Error('x'));

      expect(fix).toMatchObject({ action: 'relocate' });
    });

    it('rejects a relocated descriptor that matches several elements', async () => {
      healerReturns(relocateRule);
      const service = new HealingService(mockOps);
      await service.init();

      const fix = await service.attemptHeal(pageWith(makeCandidate({ count: 2 })), { prompt: 'click' }, makeTarget(0), new Error('x'));

      expect(fix).toBeNull();
    });

    it('rejects a relocated element that is not visible or not enabled', async () => {
      healerReturns(relocateRule);
      const service = new HealingService(mockOps);
      await service.init();

      const hidden = await service.attemptHeal(pageWith(makeCandidate({ visible: false })), { prompt: 'c' }, makeTarget(0), new Error('x'));
      const disabled = await service.attemptHeal(pageWith(makeCandidate({ enabled: false })), { prompt: 'c' }, makeTarget(0), new Error('x'));

      expect(hidden).toBeNull();
      expect(disabled).toBeNull();
    });

    it.each([
      ['no descriptor', { id: 'r', action: 'relocate' }],
      ['descriptor without name', { id: 'r', action: 'relocate', descriptor: { role: 'combobox' } }],
      ['descriptor without role', { id: 'r', action: 'relocate', descriptor: { name: 'Field' } }],
      ['non-string name', { id: 'r', action: 'relocate', descriptor: { role: 'combobox', name: 3 } }],
    ])('scores a malformed relocation (%s) as null', async (_label, rule) => {
      healerReturns(rule);
      const service = new HealingService(mockOps);
      await service.init();
      const page = pageWith(makeCandidate());

      await service.attemptHeal(page, { prompt: 'c' }, makeTarget(0), new Error('x'));
      const scorer = Session.mock.calls.at(-1)[2];
      const reward = await scorer.score(JSON.stringify(rule), {});

      expect(reward.score).toBeNull();
      expect(page.getByRole).not.toHaveBeenCalled();
    });

    it('rejects a removal before mutating when the target matches nothing', async () => {
      const removal = { id: 'fix-1', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };
      healerReturns(removal);
      const service = new HealingService(mockOps);
      await service.init();
      const target = makeTarget(0);
      const page = pageWith(makeCandidate());

      const fix = await service.attemptHeal(page, { prompt: 'c' }, target, new Error('x'));

      // The ORIGINAL target matches nothing: a removal cannot heal it, so it is
      // rejected before it touches the page.
      expect(fix).toBeNull();
      expect(page.evaluate).not.toHaveBeenCalled();
      expect(page.getByRole).not.toHaveBeenCalled();
    });
  });

  describe('a removal rule that matches nothing is never a fix', () => {
    const rule = { id: 'noop-1', urlPattern: 'example\\.com', domMutations: { remove: ['.not-on-page'] } };
    const mockOps = { ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } };

    it('scores 0 and persists nothing even when the target is already usable', async () => {
      generateAIResponse.mockResolvedValue({
        content: JSON.stringify(rule),
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      });
      const service = new HealingService(mockOps);
      await service.init();
      const record = vi.spyOn(service.learningsStore, 'recordSuccess');
      const page = makePage();
      page.evaluate = vi.fn().mockResolvedValue(0); // selectors matched 0 elements

      const fix = await service.attemptHeal(page, { prompt: 'click' }, makeLocator(true), new Error('x'));

      expect(fix).toBeNull();
      expect(record).not.toHaveBeenCalled();
      const scorer = Session.mock.calls.at(-1)[2];
      const reward = await scorer.score(JSON.stringify(rule), {});
      expect(reward.score).toBe(0);
    });

    it('scores 0 for a removal when the target stays inert (same gate as the action)', async () => {
      generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      const service = new HealingService(mockOps);
      await service.init();
      const record = vi.spyOn(service.learningsStore, 'recordSuccess');
      const target = makeLocator(true);
      target.evaluate = vi.fn().mockResolvedValue(true); // closest('[inert]')
      const page = makePage(); // one element removed

      const fix = await service.attemptHeal(page, { name: 'fill', prompt: 'fill' }, target, new Error('x'));

      expect(fix).toBeNull();
      expect(record).not.toHaveBeenCalled();
    });

    it('rejects a no-op rule on the outcome-verified path too', async () => {
      const scorer = (await (async () => {
        generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
        const service = new HealingService(mockOps);
        await service.init();
        const page = makePage();
        page.evaluate = vi.fn().mockResolvedValue(0);
        await service.attemptHeal(page, { prompt: 'wait' }, null, new Error('x'), null, { verify: async () => true });
        return Session.mock.calls.at(-1)[2];
      })());
      const reward = await scorer.score(JSON.stringify(rule), {});
      expect(reward.score).toBe(0);
    });
  });

  describe('fill/type/press heals need the gate to flip', () => {
    const rule = { id: 'rm-gate', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };
    const mockOps = { ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } };

    async function heal(target, name = 'fill') {
      generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      const service = new HealingService(mockOps);
      await service.init();
      const page = makePage();
      const fix = await service.attemptHeal(page, { name, prompt: 'x' }, target, new Error('x'));
      return { fix, page };
    }

    it('rejects a rule when the target was already actionable before it', async () => {
      const { fix } = await heal(makeLocator(true));
      expect(fix).toBeNull();
    });

    it('accepts a rule after which a previously hidden target is actionable', async () => {
      const target = makeLocator(false);
      const { fix } = await heal({ ...target, isVisible: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) });
      // before: hidden (not ok); the scorer then sees it visible and enabled
      expect(fix?.id).toBe('rm-gate');
    });
  });

  it('a new attemptHeal drops the previous call\'s pending learning', async () => {
    const rule = { id: 'old-1', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };
    generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const service = new HealingService({ ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } });
    await service.init();
    const record = vi.spyOn(service.learningsStore, 'recordSuccess');
    const first = await service.attemptHeal(makePage(), { prompt: 'click' }, makeLocator(true), new Error('x'));
    expect(first?.id).toBe('old-1');

    generateAIResponse.mockResolvedValue({ content: '{"id":"nope"}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    await service.attemptHeal(makePage(), { prompt: 'click' }, makeLocator(false), new Error('x'));
    await service.commit(first);

    expect(record).not.toHaveBeenCalled();
  });

  describe('a heal with no target and no outcome check', () => {
    it('rejects a removal before mutating the page', async () => {
      const rule = { id: 'rm-9', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };
      generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      const service = new HealingService({ ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } });
      await service.init();
      const page = makePage();

      const fix = await service.attemptHeal(page, { prompt: 'click' }, null, new Error('x'));

      expect(fix).toBeNull();
      expect(page.evaluate).not.toHaveBeenCalled();
      const reward = await Session.mock.calls.at(-1)[2].score(JSON.stringify(rule), {});
      expect(reward.score).toBe(0);
    });
  });

  describe('click heals are scored with a trial click', () => {
    const rule = { id: 'rm-trial', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };
    const mockOps = { ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } };

    async function scoreWith(clicks) {
      generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      const service = new HealingService(mockOps);
      await service.init();
      const target = makeLocator(true);
      const results = [...clicks];
      target.click = vi.fn(async (opts) => {
        expect(opts.trial).toBe(true);
        const r = results.shift();
        if (!r) throw new Error('click intercepted by .overlay');
      });
      const fix = await service.attemptHeal(makePage(), { name: 'click', prompt: 'click' }, target, new Error('x'));
      return { fix, target };
    }

    it('accepts a rule after which the trial click goes from failing to passing', async () => {
      const { fix, target } = await scoreWith([false, true]);
      expect(fix?.id).toBe('rm-trial');
      expect(target.click).toHaveBeenCalledTimes(2);
    });

    it('rejects when the click already worked before the rule (no causality)', async () => {
      const { fix } = await scoreWith([true, true]);
      expect(fix).toBeNull();
    });

    it('rejects when the click still fails after the rule', async () => {
      const { fix } = await scoreWith([false, false]);
      expect(fix).toBeNull();
    });

    it('measures the click state once and carries it between hypotheses', async () => {
      const second = { id: 'rm-2', urlPattern: 'example\\.com', domMutations: { remove: ['.second'] } };
      generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      const service = new HealingService(mockOps);
      await service.init();
      const target = makeLocator(true);
      const outcomes = [false, false, true]; // before (once), after rule 1, after rule 2
      target.click = vi.fn(async () => { if (!outcomes.shift()) throw new Error('intercepted'); });
      await service.attemptHeal(makePage(), { name: 'click', prompt: 'click' }, target, new Error('x'));
      const scorer = Session.mock.calls.at(-1)[2];

      const reward = await scorer.score(JSON.stringify(second), {});

      expect(reward.score).toBe(1);
      expect(target.click).toHaveBeenCalledTimes(3); // not 4: the second hypothesis did not re-measure
      expect(target.click.mock.calls.every(([o]) => o.timeout === 500)).toBe(true);
    });

    it('does not use a trial click for a fill', async () => {
      generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      const service = new HealingService(mockOps);
      await service.init();
      const target = makeLocator(true);
      target.click = vi.fn();
      await service.attemptHeal(makePage(), { name: 'fill', prompt: 'fill' }, target, new Error('x'));
      expect(target.click).not.toHaveBeenCalled();
    });
  });

  describe('outcome-verified heals need a false -> true flip', () => {
    const rule = { id: 'rm-1', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };
    const mockOps = { ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } };

    async function heal({ verify, baseline, removed = 1 }) {
      generateAIResponse.mockResolvedValue({ content: JSON.stringify(rule), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
      const service = new HealingService(mockOps);
      await service.init();
      const record = vi.spyOn(service.learningsStore, 'recordSuccess');
      const page = makePage();
      page.evaluate = vi.fn().mockResolvedValue(removed);
      const opts = { verify, allowRelocate: false };
      if (baseline !== undefined) opts.baseline = baseline;
      const fix = await service.attemptHeal(page, { prompt: 'wait' }, null, new Error('x'), null, opts);
      return { fix, record, service };
    }

    it('accepts and persists a rule after which the outcome flips to true', async () => {
      const verify = vi.fn().mockResolvedValue(true);
      const { fix, record, service } = await heal({ verify, baseline: false });
      expect(fix?.id).toBe('rm-1');
      expect(record).not.toHaveBeenCalled(); // not until the caller commits
      await service.commit(fix);
      expect(record).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledTimes(1); // known baseline: no extra check
    });

    it('measures the baseline before the mutation when the caller has none', async () => {
      const order = [];
      const verify = vi.fn(async () => { order.push('verify'); return order.length > 1; });
      const { fix } = await heal({ verify });
      expect(order).toEqual(['verify', 'verify']);
      expect(fix?.id).toBe('rm-1');
    });

    it('rejects when the outcome already held before the rule (no causality)', async () => {
      const verify = vi.fn().mockResolvedValue(true);
      const { fix, record } = await heal({ verify }); // measured baseline = true
      expect(fix).toBeNull();
      expect(record).not.toHaveBeenCalled();
    });

    it('rejects a rule that matched nothing even if the outcome now holds', async () => {
      const verify = vi.fn().mockResolvedValue(true);
      const { fix, record } = await heal({ verify, baseline: false, removed: 0 });
      expect(fix).toBeNull();
      expect(record).not.toHaveBeenCalled();
    });

    it('rejects when the outcome stays false', async () => {
      const { fix } = await heal({ verify: vi.fn().mockResolvedValue(false), baseline: false });
      expect(fix).toBeNull();
    });
  });

  describe('scorer target checks are time-bounded', () => {
    const rule = { id: 'fix-1', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };
    const mockOps = { ctx: { aiProvider: { modelInstance: { id: 'fake-model' } } } };

    async function scorerFor(locator) {
      generateAIResponse.mockResolvedValue({
        content: JSON.stringify(rule),
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      });
      const service = new HealingService(mockOps);
      await service.init();
      await service.attemptHeal(makePage(), { prompt: 'click' }, locator, new Error('timeout'));
      return Session.mock.calls.at(-1)[2];
    }

    it('scores 0 within the bound when the target checks never settle', async () => {
      const locator = makeLocator();
      const scorer = await scorerFor(locator);
      const never = () => new Promise(() => {});
      locator.isVisible = vi.fn(never);
      locator.isEnabled = vi.fn(never);

      vi.useFakeTimers();
      try {
        let reward;
        scorer.score(JSON.stringify(rule), {}).then((r) => { reward = r; });
        // Two sequential checks, each capped at the 2000 ms bound.
        await vi.advanceTimersByTimeAsync(2000);
        expect(reward).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2000);

        expect(reward.score).toBe(0);
        expect(reward.breakdown).toEqual({ visible: 0, enabled: 0 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('treats a TimeoutError from the target checks as not visible / not enabled', async () => {
      const timeout = () => {
        const err = new Error('locator.isEnabled: Timeout 2000ms exceeded.');
        err.name = 'TimeoutError';
        return Promise.reject(err);
      };
      const locator = makeLocator();
      const scorer = await scorerFor(locator);
      locator.isVisible = vi.fn(timeout);
      locator.isEnabled = vi.fn(timeout);

      const reward = await scorer.score(JSON.stringify(rule), {});

      expect(reward.score).toBe(0);
    });

    it('passes the short explicit timeout to both checks', async () => {
      const locator = makeLocator();
      const scorer = await scorerFor(locator);
      locator.isVisible.mockClear();
      locator.isEnabled.mockClear();

      await scorer.score(JSON.stringify(rule), {});

      expect(locator.isVisible).toHaveBeenCalledWith({ timeout: 2000 });
      expect(locator.isEnabled).toHaveBeenCalledWith({ timeout: 2000 });
    });
  });

  describe('visualContext (optional 5th arg)', () => {
    function makeMockOps() {
      return {
        ctx: {
          aiProvider: {
            modelInstance: { id: 'fake-model' },
            provider: 'anthropic',
            model: 'claude-3-5-haiku-20241022',
          },
        },
      };
    }

    const generatedRule = {
      id: 'fix-1',
      urlPattern: 'example\\.com',
      domMutations: { remove: ['.overlay'] },
    };

    beforeEach(() => {
      generateAIResponse.mockResolvedValue({
        content: JSON.stringify(generatedRule),
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      });
    });

    it('includes the image in the generateAIResponse options when visualContext.image is passed', async () => {
      const service = new HealingService(makeMockOps());
      await service.init();

      const page = makePage();
      const locator = makeLocator();
      const error = new Error('element is obscured');
      const imageBuf = Buffer.from('fake-png-bytes');
      const markMap = new Map([['@e7', { bbox: { x: 0, y: 0, width: 10, height: 10 } }]]);

      const result = await service.attemptHeal(page, { prompt: 'click button' }, locator, error, {
        image: imageBuf,
        mime: 'image/png',
        markMap,
      });

      expect(result).toEqual(generatedRule);
      expect(generateAIResponse).toHaveBeenCalledOnce();
      const [, , options] = generateAIResponse.mock.calls[0];
      expect(options.image).toBe(imageBuf);
      expect(options.mime).toBe('image/png');
    });

    it('passes provider and model from ctx.aiProvider when visualContext.image is present, so VISUAL_AI_MODEL resolves to the right client', async () => {
      const service = new HealingService(makeMockOps());
      await service.init();

      const page = makePage();
      const locator = makeLocator();
      const error = new Error('element is obscured');
      const imageBuf = Buffer.from('fake-png-bytes');

      await service.attemptHeal(page, { prompt: 'click button' }, locator, error, {
        image: imageBuf,
        mime: 'image/png',
      });

      const [, , options] = generateAIResponse.mock.calls[0];
      expect(options.provider).toBe('anthropic');
      expect(options.model).toBe('claude-3-5-haiku-20241022');
    });

    it('mentions the visual marks in the heal prompt when an image is passed', async () => {
      const service = new HealingService(makeMockOps());
      await service.init();

      const page = makePage();
      const locator = makeLocator();
      const error = new Error('element is obscured');
      const imageBuf = Buffer.from('fake-png-bytes');
      const markMap = new Map([['@e7', { bbox: { x: 0, y: 0, width: 10, height: 10 } }]]);

      await service.attemptHeal(page, { prompt: 'click button' }, locator, error, {
        image: imageBuf,
        mime: 'image/png',
        markMap,
      });

      const [, messages] = generateAIResponse.mock.calls[0];
      const prompt = messages[0].content;
      expect(prompt).toMatch(/@e7/);
      expect(prompt).toMatch(/screenshot|visual|image/i);
    });

    it('behaves exactly as before (no image option) when visualContext is omitted — 4-arg call', async () => {
      const service = new HealingService(makeMockOps());
      await service.init();

      const page = makePage();
      const locator = makeLocator();
      const error = new Error('element is obscured');

      const result = await service.attemptHeal(page, { prompt: 'click button' }, locator, error);

      expect(result).toEqual(generatedRule);
      expect(generateAIResponse).toHaveBeenCalledOnce();
      const [, messages, options] = generateAIResponse.mock.calls[0];
      expect(options.image).toBeUndefined();
      expect(options.mime).toBeUndefined();
      expect(messages[0].content).not.toMatch(/screenshot|visual mark/i);
    });

    it('behaves exactly as before when visualContext is null', async () => {
      const service = new HealingService(makeMockOps());
      await service.init();

      const page = makePage();
      const locator = makeLocator();
      const error = new Error('element is obscured');

      const result = await service.attemptHeal(page, { prompt: 'click button' }, locator, error, null);

      expect(result).toEqual(generatedRule);
      const [, , options] = generateAIResponse.mock.calls[0];
      expect(options.image).toBeUndefined();
    });

    it('behaves exactly as before when visualContext has no image (markMap-only)', async () => {
      const service = new HealingService(makeMockOps());
      await service.init();

      const page = makePage();
      const locator = makeLocator();
      const error = new Error('element is obscured');

      const result = await service.attemptHeal(page, { prompt: 'click button' }, locator, error, { markMap: new Map() });

      expect(result).toEqual(generatedRule);
      const [, , options] = generateAIResponse.mock.calls[0];
      expect(options.image).toBeUndefined();
    });

    it('emits the same persisted fix shape (augmentations rule) whether or not an image was used', async () => {
      const withImageService = new HealingService(makeMockOps());
      await withImageService.init();
      const withoutImageService = new HealingService(makeMockOps());
      await withoutImageService.init();

      const page = makePage();
      const locator = makeLocator();
      const error = new Error('element is obscured');

      const withImageResult = await withImageService.attemptHeal(page, { prompt: 'click button' }, locator, error, {
        image: Buffer.from('x'),
        mime: 'image/png',
      });
      const withoutImageResult = await withoutImageService.attemptHeal(page, { prompt: 'click button' }, locator, error);

      expect(withImageResult).toEqual(withoutImageResult);
      expect(withImageResult).toEqual(generatedRule);
    });
  });
});
