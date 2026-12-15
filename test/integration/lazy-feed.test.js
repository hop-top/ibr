/**
 * Integration: page preparation loads content that arrives asynchronously
 * (an IntersectionObserver sentinel, then a timer-delayed append), not only
 * content that appears within one evaluate. Local fixture, real Chromium.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { buildOperations } from '../helpers/buildOperations.js';
import { startStaticServer } from '../helpers/staticServer.js';
import { Operations } from '../../src/Operations.js';

vi.mock('../../src/ai/provider.js', () => ({ generateAIResponse: vi.fn() }));
vi.mock('../../src/utils/constants.js', async (orig) => ({ ...(await orig()), PAGE_LOADING_DELAY_MS: 300 }));

let server;
let cleanup;

beforeAll(async () => { server = await startStaticServer(); });
afterAll(async () => { await server.close(); });
afterEach(async () => {
    await cleanup?.();
    delete process.env.IBR_PREPARE_MAX_MS;
});

describe('async lazy feed', () => {
    it('loads far more than the first screen before preparation ends, within the deadline', async () => {
        process.env.IBR_PREPARE_MAX_MS = '15000';
        const url = `${server.baseUrl}/lazy-feed.html`;
        let page;
        ({ page, cleanup } = await buildOperations(url));
        const ops = new Operations({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'test' }, page }, { mode: 'dom' });

        const t0 = Date.now();
        await ops.executeTask({ url, instructions: [] });

        expect(Date.now() - t0).toBeLessThan(20000);
        const items = await page.locator('.item').count();
        expect(items).toBeGreaterThan(50); // the first screen holds 10
    }, 40000);
});
