/**
 * A loop body step whose target is gone after the re-ask and healing
 * ("click Load more" on the last page) ends the loop; it does not abort the
 * run. Any other body failure still propagates.
 *
 * Stubbed page and AI — no browser, no network.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { HealingService } from '../../src/services/HealingService.js';
import { Operations } from '../../src/Operations.js';
import logger from '../../src/utils/logger.js';
import { streamer } from '../../src/observability/NdjsonStreamer.js';

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
}); });

let n;
function makePage() {
    const body = { count: vi.fn().mockResolvedValue(1), click: vi.fn().mockResolvedValue(undefined), fill: vi.fn().mockResolvedValue(undefined), scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined), ariaSnapshot: vi.fn().mockImplementation(async () => `- generic "page ${n++}"`) };
    return {
        content: vi.fn().mockResolvedValue('<html><head></head><body></body></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(0),
        url: vi.fn().mockReturnValue('https://example.com/'),
        locator: vi.fn().mockReturnValue(body),
        getByRole: vi.fn().mockReturnValue(body),
        getByText: vi.fn().mockReturnValue(body),
    };
}

const aiResp = (content) => ({ content, usage: { promptTokens: 1, completionTokens: 1 } });
const MORE = aiResp(JSON.stringify([{ role: 'button', name: 'Load more' }]));
const MISS = aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'not_found' }));
const mk = (page) => new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });
const TASK = {
    url: 'https://example.com/',
    instructions: [
        { name: 'loop', prompt: 'while a Load more button exists', instructions: [{ name: 'click', prompt: 'click Load more' }] },
        { name: 'extract', prompt: 'the title' },
    ],
};

describe('Operations: loop body not_found ends the loop', () => {
    let healSpy;
    beforeEach(() => {
        vi.clearAllMocks();
        generateAIResponse.mockReset();
        n = 0;
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });
    afterEach(() => healSpy.mockRestore());

    const CLICKED = aiResp(JSON.stringify({ elements: [{ role: 'button', name: 'Load more' }], type: 'click' }));

    it('exits the loop on a later iteration whose click is gone, logs and emits loop.ended', async () => {
        generateAIResponse
            .mockResolvedValueOnce(MORE).mockResolvedValueOnce(CLICKED)  // iteration 1: click works
            .mockResolvedValueOnce(MORE)                                  // iteration 2 condition
            .mockResolvedValueOnce(MISS).mockResolvedValueOnce(MISS)      // click: plan, then the single re-ask
            .mockResolvedValueOnce(aiResp(JSON.stringify([{ title: 'Done' }]))); // extract after the loop
        const ended = vi.spyOn(streamer, 'loopEnded');
        const ops = mk(makePage());

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(ops.extracts).toEqual([[{ title: 'Done' }]]);
        expect(healSpy).toHaveBeenCalledTimes(1); // it healed first, then gave up
        const logged = logger.info.mock.calls.map((c) => String(c[0])).join('\n');
        expect(logged).toMatch(/ended the loop, target not found/);
        expect(ended).toHaveBeenCalledWith(expect.objectContaining({ iteration: 2, reason: expect.stringMatching(/click target not found/) }));
        ended.mockRestore();
    });

    it('iteration 1 missing its click is a real failure, not a loop end', async () => {
        generateAIResponse.mockResolvedValueOnce(MORE).mockResolvedValueOnce(MISS).mockResolvedValueOnce(MISS);

        const err = await mk(makePage()).executeTask(TASK).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
    });

    it('a fill that misses on a later iteration still fails the run', async () => {
        const FILLED = aiResp(JSON.stringify({ elements: [{ role: 'textbox', name: 'Q' }], type: 'fill', value: 'x' }));
        const t = { ...TASK, instructions: [{ ...TASK.instructions[0], instructions: [{ name: 'fill', prompt: 'type x in Q' }] }] };
        const MISS_FILL = aiResp(JSON.stringify({ elements: [], type: 'fill', outcome: 'not_found' }));
        generateAIResponse
            .mockResolvedValueOnce(MORE).mockResolvedValueOnce(FILLED)
            .mockResolvedValueOnce(MORE).mockResolvedValueOnce(MISS_FILL).mockResolvedValueOnce(MISS_FILL);

        const err = await mk(makePage()).executeTask(t).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
    });

    it('a not_found OUTSIDE a loop still fails the run', async () => {
        generateAIResponse.mockResolvedValueOnce(MISS).mockResolvedValueOnce(MISS);
        const t = { url: TASK.url, instructions: [{ name: 'click', prompt: 'click Load more' }] };

        const err = await mk(makePage()).executeTask(t).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
    });

    it('any other body failure still propagates out of the loop', async () => {
        generateAIResponse.mockResolvedValueOnce(MORE).mockResolvedValueOnce(aiResp(JSON.stringify({
            elements: [{ role: 'button', name: 'Load more' }], type: 'bogus-nonsense' })));
        const ops = mk(makePage());
        vi.spyOn(ops, 'executeTask');
        const t = { ...TASK, instructions: [{ ...TASK.instructions[0], instructions: [{ name: 'teleport', prompt: 'x' }] }] };

        const err = await ops.executeTask(t).catch((e) => e);

        expect(err).toBeInstanceOf(Error);
        expect(err.code).not.toBe('ELEMENT_NOT_FOUND');
    });
});
