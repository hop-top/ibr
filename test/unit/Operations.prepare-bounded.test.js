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

    /** A scrollable page model: measure reads {y,h,vh}; scrollTo advances by 300. */
    function scrollModel({ height, grows = false, vh = 800 }) {
        const st = { y: 0, h: height, scrolls: 0, measures: 0 };
        const evaluate = vi.fn(async (fn) => {
            const src = String(fn);
            if (src.includes('scrollTo') || src.includes('scrollBy')) {
                st.scrolls++;
                st.y = Math.min(st.y + (src.includes('scrollBy') ? vh : 300), st.h - vh);
                if (grows) st.h += 400;
                return undefined;
            }
            st.measures++;
            return { y: st.y, h: st.h, vh };
        });
        return { st, evaluate };
    }

    it('stops scrolling an endless page after the growth cap', async () => {
        const { st, evaluate } = scrollModel({ height: 5000, grows: true });

        await run(makePage(evaluate));

        expect(st.scrolls).toBeLessThanOrEqual(8); // cap 6 growth steps (+ the first measure)
        expect(st.scrolls).toBeGreaterThanOrEqual(5);
    });

    it('scrolls a long FINITE page all the way down, past the growth cap', async () => {
        const { st, evaluate } = scrollModel({ height: 100_000 });

        await run(makePage(evaluate));

        expect(st.y + 800).toBeGreaterThanOrEqual(st.h - 1); // reached the bottom
        // each non-growth step lets two animation frames pass before measuring again
        expect(evaluate.mock.calls.some(([fn]) => String(fn).includes('requestAnimationFrame'))).toBe(true);
        expect(st.scrolls).toBeGreaterThan(20); // far more than the cap of 6
    });

    it('a page that cannot be measured is left alone, not scrolled 2000 times', async () => {
        const evaluate = vi.fn().mockResolvedValue(0);
        await run(makePage(evaluate));
        expect(evaluate.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('at the bottom it waits one settle delay and re-measures; content that arrived keeps it going', async () => {
        // A page that reaches its bottom, then (only after the next measure) grows.
        const st = { y: 0, h: 1600, measures: 0, grewOnce: false };
        const evaluate = vi.fn(async (fn) => {
            const src = String(fn);
            if (src.includes('requestAnimationFrame')) return undefined;
            if (src.includes('scrollBy') || src.includes('scrollTo')) { st.y = Math.min(st.y + 800, st.h - 800); return undefined; }
            st.measures++;
            // the first time we sit at the bottom, a late loader adds content
            if (!st.grewOnce && st.y + 800 >= st.h && st.measures > 2) { st.grewOnce = true; st.h = 6400; }
            return { y: st.y, h: st.h, vh: 800 };
        });

        await run(makePage(evaluate));

        expect(st.grewOnce).toBe(true);
        expect(st.y + 800).toBeGreaterThanOrEqual(st.h - 1); // and it went on to the new bottom
    });

    /** A finite 4-viewport page whose rAF step really runs the page function in node. */
    function pageRunningSettle() {
        const st = { y: 0, h: 3200, settles: 0 };
        const evaluate = vi.fn(async (fn) => {
            const src = String(fn);
            if (src.includes('requestAnimationFrame')) { st.settles++; return await fn(); }
            if (src.includes('scrollBy') || src.includes('scrollTo')) { st.y = Math.min(st.y + 800, st.h - 800); return undefined; }
            return { y: st.y, h: st.h, vh: 800 };
        });
        return { st, evaluate };
    }

    it('a page whose requestAnimationFrame never fires (hidden tab, CDP attach) settles in ~50 ms per step', async () => {
        globalThis.requestAnimationFrame = () => 0; // never calls back
        try {
            const { st, evaluate } = pageRunningSettle();
            const t0 = Date.now();
            await run(makePage(evaluate));
            expect(st.settles).toBeGreaterThan(0);
            expect(Date.now() - t0).toBeLessThan(2500);
        } finally {
            delete globalThis.requestAnimationFrame;
        }
    });

    it('a page with no requestAnimationFrame at all does not throw', async () => {
        delete globalThis.requestAnimationFrame;
        const { st, evaluate } = pageRunningSettle();
        await expect(run(makePage(evaluate))).resolves.toBeUndefined();
        expect(st.settles).toBeGreaterThan(0);
    });

    it('a short page that fits the viewport ends at once', async () => {
        const { st, evaluate } = scrollModel({ height: 800 });
        await run(makePage(evaluate));
        expect(st.scrolls).toBeLessThanOrEqual(2);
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
