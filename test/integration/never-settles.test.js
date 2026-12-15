/**
 * Integration: a page that never settles (every scroll appends content and a
 * timer keeps growing it) must not hold a --head-json style run. Local
 * fixture only.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { buildOperations } from '../helpers/buildOperations.js';
import { startStaticServer } from '../helpers/staticServer.js';
import { Operations } from '../../src/Operations.js';

vi.mock('../../src/ai/provider.js', () => ({ generateAIResponse: vi.fn() }));

let server;
let cleanup;

beforeAll(async () => { server = await startStaticServer(); });
afterAll(async () => { await server.close(); });
afterEach(async () => {
    await cleanup?.();
    delete process.env.IBR_PREPARE_MAX_SCROLLS;
    delete process.env.IBR_PREPARE_MAX_MS;
});

describe('endless page', () => {
    it('finishes and still captures the head', async () => {
        process.env.IBR_PREPARE_MAX_SCROLLS = '8';
        process.env.IBR_PREPARE_MAX_MS = '8000';
        const url = `${server.baseUrl}/never-settles.html`;
        let page;
        ({ page, cleanup } = await buildOperations(url));
        const ops = new Operations({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'test' }, page }, { mode: 'dom', head: true });

        const t0 = Date.now();
        await ops.executeTask({ url, instructions: [] });

        expect(Date.now() - t0).toBeLessThan(20000);
        expect(ops.head.title).toBe('Never settles');
        expect(ops.head.meta).toEqual(expect.arrayContaining([
            { name: 'description', content: 'An endless feed: every scroll appends more content.' },
        ]));
        // it did scroll before giving up
        expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    }, 30000);

    it('a long finite page is still scrolled to its bottom, beyond the growth cap', async () => {
        process.env.IBR_PREPARE_MAX_SCROLLS = '8';
        const url = `${server.baseUrl}/long-finite.html`;
        let page;
        ({ page, cleanup } = await buildOperations(url));
        const ops = new Operations({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'test' }, page }, { mode: 'dom' });

        await ops.executeTask({ url, instructions: [] });

        const atBottom = await page.evaluate(() => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2);
        expect(atBottom).toBe(true);
    }, 60000);
});
