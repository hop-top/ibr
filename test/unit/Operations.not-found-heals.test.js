/**
 * A model reply of `outcome: "not_found"` with no elements, for an acting
 * step (click/fill/type/press), is a failure in every mode: ibr re-asks the
 * action model once with a fresh snapshot, then tries healing relocate, and
 * raises ELEMENT_NOT_FOUND when nothing finds the target. Only
 * `no_element_needed`, an undefined outcome, or a non-acting step (scroll)
 * keeps the historical skip.
 *
 * Stubbed page, locators and AI — no browser, no network.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');
vi.mock('../../src/services/AnnotationService.js');
vi.mock('../../src/VisualRepresenter.js');
vi.mock('../../src/services/WsmAdapter.js', () => ({
    wsmAdapter: {
        recordArtifact: vi.fn().mockResolvedValue(undefined),
        recordToolCall: vi.fn().mockResolvedValue(undefined),
        recordDiagnostics: vi.fn().mockResolvedValue(undefined),
        queryDomainFailureCount: vi.fn().mockResolvedValue(0),
    },
}));
vi.mock('../../src/utils/ariaSimplifier.js', () => ({
    getSnapshot: vi.fn().mockResolvedValue('- button "Continue"'),
    assessQuality: vi.fn().mockReturnValue({ score: 1, isUsable: true }),
    selectMode: vi.fn().mockReturnValue({ mode: 'aria', reason: 'test' }),
    resolveElement: vi.fn(),
    SIZE_THRESHOLD: 200000,
    SPARSITY_THRESHOLD: 0.05,
}));

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { resolveElement } from '../../src/utils/ariaSimplifier.js';
import { streamer } from '../../src/observability/NdjsonStreamer.js';
import { HealingService } from '../../src/services/HealingService.js';
import { Operations } from '../../src/Operations.js';

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
}); });

function makeLocator(count) {
    return {
        count: vi.fn().mockResolvedValue(count),
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        fill: vi.fn().mockResolvedValue(undefined),
        type: vi.fn().mockResolvedValue(undefined),
        press: vi.fn().mockResolvedValue(undefined),
        isVisible: vi.fn().mockResolvedValue(true),
        isEnabled: vi.fn().mockResolvedValue(true),
        isEditable: vi.fn().mockResolvedValue(true),
        first: vi.fn().mockReturnValue({
            waitFor: vi.fn().mockRejectedValue(Object.assign(new Error('t'), { name: 'TimeoutError' })),
        }),
    };
}

function makePage() {
    const any = makeLocator(1);
    return {
        content: vi.fn().mockResolvedValue('<html><body></body></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(0),
        url: vi.fn().mockReturnValue('https://example.com/'),
        locator: vi.fn().mockReturnValue(any),
        getByRole: vi.fn().mockReturnValue(any),
        getByText: vi.fn().mockReturnValue(any),
        mouse: { click: vi.fn().mockResolvedValue(undefined) },
        keyboard: { type: vi.fn(), press: vi.fn() },
        on: vi.fn(),
        off: vi.fn(),
    };
}

const aiResp = (content) => ({ content, usage: { promptTokens: 1, completionTokens: 1 } });
const MISS = (type = 'click') => aiResp(JSON.stringify({ elements: [], type, outcome: 'not_found' }));
const CONTINUE = { role: 'button', name: 'Continue' };
const clickOn = (d, type = 'click', value) =>
    aiResp(JSON.stringify({ elements: [d], type, ...(value ? { value } : {}) }));

const taskOf = (name, prompt) => ({ url: 'https://example.com/', instructions: [{ name, prompt }] });

describe('Operations: not_found on an acting step is a failure in every mode', () => {
    let page;
    let continueLocator;
    let healSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        generateAIResponse.mockReset();
        page = makePage();
        continueLocator = makeLocator(1);
        resolveElement.mockImplementation(() => continueLocator);
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });

    afterEach(() => healSpy.mockRestore());

    for (const type of ['click', 'fill', 'type', 'press']) {
        it(`raises ELEMENT_NOT_FOUND after one re-ask and one heal for ${type} (aria mode)`, async () => {
            generateAIResponse.mockResolvedValueOnce(MISS(type)).mockResolvedValueOnce(MISS(type));
            const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

            const err = await ops.executeTask(taskOf(type, 'press Submit')).catch((e) => e);

            expect(err.code).toBe('ELEMENT_NOT_FOUND');
            expect(generateAIResponse).toHaveBeenCalledTimes(2);
            expect(healSpy).toHaveBeenCalledTimes(1);
        });
    }

    it('re-asks once with a fresh snapshot and acts on the element the re-ask finds', async () => {
        const relocated = vi.spyOn(streamer, 'elementRelocated');
        generateAIResponse.mockResolvedValueOnce(MISS()).mockResolvedValueOnce(clickOn(CONTINUE));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(taskOf('click', 'click the next button'))).resolves.toBeUndefined();

        expect(continueLocator.click).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        expect(healSpy).not.toHaveBeenCalled();
        expect(relocated).toHaveBeenCalledWith(expect.objectContaining({ via: 'reask' }));
        relocated.mockRestore();
    });

    it('acts on a healing relocation when the re-ask also reports not_found', async () => {
        generateAIResponse.mockResolvedValueOnce(MISS()).mockResolvedValueOnce(MISS());
        healSpy.mockResolvedValue({ action: 'relocate', descriptor: CONTINUE, locator: continueLocator });
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(taskOf('click', 'click the next button'))).resolves.toBeUndefined();

        expect(healSpy).toHaveBeenCalledTimes(1);
        expect(continueLocator.click).toHaveBeenCalledTimes(1);
    });

    it('still skips silently on no_element_needed', async () => {
        generateAIResponse.mockResolvedValueOnce(
            aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'no_element_needed' })));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(taskOf('click', 'dismiss banner if any'))).resolves.toBeUndefined();

        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('still skips silently on an undefined outcome', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify({ elements: [], type: 'click' })));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(taskOf('click', 'dismiss banner if any'))).resolves.toBeUndefined();

        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('still skips a not_found scroll (no element to find)', async () => {
        generateAIResponse.mockResolvedValueOnce(MISS('scroll'));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(taskOf('scroll', 'scroll down'))).resolves.toBeUndefined();

        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(healSpy).not.toHaveBeenCalled();
    });
});
