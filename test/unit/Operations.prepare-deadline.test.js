/**
 * Page preparation has a TOTAL wall-clock bound, also with a non-zero settle
 * delay and a page that never stops being scrollable without growing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');
vi.mock('../../src/utils/constants.js', async (orig) => ({ ...(await orig()), PAGE_LOADING_DELAY_MS: 150 }));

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

describe('preparation total time bound (settle delay 150 ms)', () => {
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
        const { st, page } = hugePage(5);

        await new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' }).executeTask({ url: 'https://example.com/', instructions: [] });

        // 600 ms at 150 ms per step would allow ~4 scrolls; without the delay far more
        expect(st.scrolls).toBeGreaterThan(20);
    });
});
