/**
 * Page preparation has a TOTAL wall-clock bound, also with a non-zero settle
 * delay and a page that never stops being scrollable without growing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A fractional delay: withTimeout arms whole milliseconds, so only the settle
// helper can ever produce this value.
const SETTLE_MS = vi.hoisted(() => 150.5);

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');
vi.mock('../../src/utils/constants.js', async (orig) => ({ ...(await orig()), PAGE_LOADING_DELAY_MS: SETTLE_MS }));

import { CacheManager } from '../../src/cache/CacheManager.js';
import logger from '../../src/utils/logger.js';
import { Operations } from '../../src/Operations.js';

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
}); });

/** Finite but enormous page; every page call takes `lagMs` of real time. */
function hugePage(lagMs) {
    const st = { y: 0, h: 50_000_000, scrolls: 0 };
    const evaluate = vi.fn(async (fn) => {
        await new Promise((r) => setTimeout(r, lagMs));
        const src = String(fn);
        if (src.includes('requestAnimationFrame')) return undefined;
        if (src.includes('scrollTo') || src.includes('scrollBy')) {
            st.scrolls++;
            st.y += src.includes('scrollBy') ? 800 : 300;
            return undefined;
        }
        return { y: st.y, h: st.h, vh: 800 };
    });
    return { st, page: {
        content: vi.fn().mockResolvedValue('<html></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate,
        url: vi.fn().mockReturnValue('https://example.com/'),
        on: vi.fn(),
        off: vi.fn(),
    } };
}

describe('preparation total time bound (settle delay 150.5 ms)', () => {
    beforeEach(() => { vi.clearAllMocks(); process.env.IBR_PREPARE_MAX_MS = '600'; });
    afterEach(() => { delete process.env.IBR_PREPARE_MAX_MS; });

    it('stops at the deadline with a log line, however many steps remain', async () => {
        const { page } = hugePage(20);
        const t0 = Date.now();

        await new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' }).executeTask({ url: 'https://example.com/', instructions: [] });

        expect(Date.now() - t0).toBeLessThan(3000);
        const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toMatch(/time bound/);
    });

    it('does not pay the settle delay on steps where the page did not grow', async () => {
        const countDelays = async (env) => {
            Object.assign(process.env, env);
            const { st, page } = hugePage(1);
            let delays = 0;
            const realSetTimeout = global.setTimeout;
            const spy = vi.spyOn(global, 'setTimeout').mockImplementation((fn, d, ...rest) => {
                if (d === SETTLE_MS) delays++; // the settle delay, nothing else arms this value
                return realSetTimeout(fn, d, ...rest);
            });
            try {
                await new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' }).executeTask({ url: 'https://example.com/', instructions: [] });
            } finally {
                spy.mockRestore();
                delete process.env.IBR_PREPARE_MAX_SCROLLS;
            }
            return { delays, scrolls: st.scrolls };
        };
        const without = await countDelays({ IBR_PREPARE_MAX_SCROLLS: '0' }); // preparation skipped: the run's own delays
        const prepared = await countDelays({});

        expect(prepared.scrolls).toBeGreaterThan(10); // plenty of non-growth steps ran...
        expect(prepared.delays).toBe(without.delays); // ...and none of them added a settle delay
    });
});
