/**
 * Scrolling the page into view and reading its head are bounded: a page that
 * never settles (an infinite feed) or never answers must not hold the run.
 *
 * Stubbed page and AI — no browser, no network.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
}); });

const TASK = { url: 'https://example.com/', instructions: [] };
const run = (page, options = {}) =>
    new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria', ...options }).executeTask(TASK);

function makePage(evaluate) {
    return {
        content: vi.fn().mockResolvedValue('<html></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate,
        url: vi.fn().mockReturnValue('https://example.com/'),
        on: vi.fn(),
        off: vi.fn(),
    };
}

describe('page preparation is bounded', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_PREPARE_MAX_SCROLLS = '6';
    });
    afterEach(() => {
        delete process.env.IBR_PREPARE_MAX_SCROLLS;
        delete process.env.IBR_PREPARE_MAX_MS;
        delete process.env.IBR_HEAD_TIMEOUT_MS;
    });

    it('stops scrolling a page whose scroll position never stops changing', async () => {
        let y = 0;
        const evaluate = vi.fn(async (fn) => (String(fn).includes('scrollY + ') ? undefined : (y += 500)));
        const page = makePage(evaluate);

        await run(page);

        // 6 steps x (read + scroll) at most
        expect(evaluate.mock.calls.length).toBeLessThanOrEqual(12);
        expect(evaluate.mock.calls.length).toBeGreaterThanOrEqual(4);
    });

    it('still stops early on a page that does settle', async () => {
        const evaluate = vi.fn(async (fn) => (String(fn).includes('scrollY + ') ? undefined : 800));
        await run(makePage(evaluate));
        expect(evaluate.mock.calls.length).toBeLessThanOrEqual(6);
    });

    it('gives up on a page that never answers the scroll call', async () => {
        process.env.IBR_PREPARE_MAX_MS = '150';
        const page = makePage(vi.fn(() => new Promise(() => {})));

        const t0 = Date.now();
        await run(page);

        expect(Date.now() - t0).toBeLessThan(3000);
    });

    it('0 skips scrolling entirely', async () => {
        process.env.IBR_PREPARE_MAX_SCROLLS = '0';
        const evaluate = vi.fn().mockResolvedValue(0);
        await run(makePage(evaluate));
        expect(evaluate).not.toHaveBeenCalled();
    });

    it('a head read that never answers becomes head.error and the run goes on', async () => {
        process.env.IBR_HEAD_TIMEOUT_MS = '120';
        process.env.IBR_PREPARE_MAX_SCROLLS = '0';
        const page = makePage(vi.fn(() => new Promise(() => {})));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria', head: true });

        const t0 = Date.now();
        await ops.executeTask(TASK);

        expect(Date.now() - t0).toBeLessThan(3000);
        expect(ops.head.error).toMatch(/head capture did not finish/);
    });
});
