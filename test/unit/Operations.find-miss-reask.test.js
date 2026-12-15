/**
 * A planned descriptor that matches nothing on the current page (e.g. the
 * control was relabelled) is a find miss, not an action failure: ibr must
 * not scroll or act on it. It re-asks the action model once with a fresh
 * snapshot; a re-asked descriptor matching exactly one element is used and
 * an `element.relocated` event is emitted once the action succeeds. When
 * the re-ask also misses, --mode auto tries the visual rung; any other mode
 * raises ELEMENT_NOT_FOUND naming both descriptors.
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
    getSnapshot: vi.fn().mockResolvedValue('- combobox "Field"'),
    assessQuality: vi.fn().mockReturnValue({ score: 1, isUsable: true }),
    selectMode: vi.fn().mockReturnValue({ mode: 'aria', reason: 'test' }),
    resolveElement: vi.fn(),
    SIZE_THRESHOLD: 200000,
    SPARSITY_THRESHOLD: 0.05,
}));

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { VisualRepresenter } from '../../src/VisualRepresenter.js';
import { getSnapshot, resolveElement } from '../../src/utils/ariaSimplifier.js';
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

let mockRepresent;
VisualRepresenter.mockImplementation(function () { return ({ represent: mockRepresent }); });

function timeoutError(msg = 'Timeout exceeded') {
    const err = new Error(msg);
    err.name = 'TimeoutError';
    return err;
}

function makeLocator(count, { clickFails = false } = {}) {
    const loc = {
        count: vi.fn().mockResolvedValue(count),
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        click: clickFails
            ? vi.fn().mockRejectedValue(new Error('element is not visible'))
            : vi.fn().mockResolvedValue(undefined),
        fill: vi.fn().mockResolvedValue(undefined),
        type: vi.fn().mockResolvedValue(undefined),
        press: vi.fn().mockResolvedValue(undefined),
        isVisible: vi.fn().mockResolvedValue(true),
        isEnabled: vi.fn().mockResolvedValue(true),
        isEditable: vi.fn().mockResolvedValue(true),
    };
    // Settle wait on a zero-match locator: nothing attaches.
    loc.first = vi.fn().mockReturnValue({
        waitFor: vi.fn().mockRejectedValue(timeoutError('waitFor timeout')),
    });
    return loc;
}

function makePage() {
    const any = makeLocator(1);
    return {
        content: vi.fn().mockResolvedValue('<html><body></body></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(0),
        url: vi.fn().mockReturnValue('https://example.com/search'),
        locator: vi.fn().mockReturnValue(any),
        getByRole: vi.fn().mockReturnValue(any),
        getByText: vi.fn().mockReturnValue(any),
        mouse: { click: vi.fn().mockResolvedValue(undefined) },
        keyboard: { type: vi.fn(), press: vi.fn() },
        on: vi.fn(),
        off: vi.fn(),
    };
}

function aiResp(content) {
    return { content, usage: { promptTokens: 1, completionTokens: 1 } };
}

const STALE = { role: 'combobox', name: 'Field to search' };
const RENAMED = { role: 'combobox', name: 'Field' };
const clickOn = (d) => aiResp(JSON.stringify({ elements: [d], type: 'click' }));

const TASK = {
    url: 'https://example.com/search',
    instructions: [{ name: 'click', prompt: 'open the field select' }],
};

describe('Operations: zero-match find miss re-asks once', () => {
    let page;
    let staleLocator;
    let renamedLocator;
    let attemptHealSpy;
    let relocatedSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        generateAIResponse.mockReset();
        page = makePage();
        staleLocator = makeLocator(0);
        renamedLocator = makeLocator(1);
        resolveElement.mockImplementation((_page, d) =>
            d.name === STALE.name ? staleLocator : renamedLocator);
        mockRepresent = vi.fn().mockResolvedValue({
            image: Buffer.from('png'),
            mime: 'image/png',
            markMap: new Map([['@e3', { element: makeLocator(1), bbox: { x: 0, y: 0, width: 1, height: 1 } }]]),
            strategy: 'elements',
        });
        attemptHealSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
        relocatedSpy = vi.spyOn(streamer, 'elementRelocated');
    });

    afterEach(() => {
        attemptHealSpy.mockRestore();
        relocatedSpy.mockRestore();
    });

    it('re-asks with a fresh snapshot and acts on the renamed element', async () => {
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(RENAMED));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(staleLocator.scrollIntoViewIfNeeded).not.toHaveBeenCalled();
        expect(staleLocator.click).not.toHaveBeenCalled();
        expect(renamedLocator.click).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        // Fresh snapshot for the re-ask, and a note naming the stale descriptor.
        expect(getSnapshot).toHaveBeenCalledTimes(2);
        const reaskPrompt = JSON.stringify(generateAIResponse.mock.calls[1][1]);
        expect(reaskPrompt).toContain('Field to search');
        expect(reaskPrompt).toMatch(/matched nothing/);
        expect(relocatedSpy).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).toHaveBeenCalledWith({
            step: expect.any(Number),
            from: JSON.stringify(STALE),
            to: JSON.stringify(RENAMED),
            via: 'reask',
        });
    });

    it('does not re-ask when the descriptor matches one element', async () => {
        generateAIResponse.mockResolvedValueOnce(clickOn(RENAMED));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await ops.executeTask(TASK);

        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(renamedLocator.click).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).not.toHaveBeenCalled();
    });

    it('does not re-ask when the element attaches within the settle wait', async () => {
        staleLocator.count.mockResolvedValueOnce(0).mockResolvedValue(1);
        staleLocator.first.mockReturnValue({ waitFor: vi.fn().mockResolvedValue(undefined) });
        generateAIResponse.mockResolvedValueOnce(clickOn(STALE));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await ops.executeTask(TASK);

        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(staleLocator.click).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).not.toHaveBeenCalled();
    });

    it('raises ELEMENT_NOT_FOUND naming both descriptors when the re-ask also misses (non-auto)', async () => {
        const otherStale = { role: 'combobox', name: 'Field to search' };
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn({ ...otherStale, name: 'Search field' }));
        resolveElement.mockImplementation(() => makeLocator(0));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        const err = await ops.executeTask(TASK).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
        expect(err.message).toContain('Field to search');
        expect(err.message).toContain('Search field');
        // One re-ask only: original + re-ask.
        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        expect(mockRepresent).not.toHaveBeenCalled();
        expect(relocatedSpy).not.toHaveBeenCalled();
    });

    it('raises ELEMENT_NOT_FOUND when the re-ask returns no element', async () => {
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'not_found' })));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        const err = await ops.executeTask(TASK).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
        expect(generateAIResponse).toHaveBeenCalledTimes(2);
    });

    it('refuses an ambiguous re-ask (several matches, no scope) instead of guessing', async () => {
        const ambiguous = makeLocator(2);
        resolveElement.mockImplementation((_page, d) =>
            d.name === STALE.name ? staleLocator : ambiguous);
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(RENAMED));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        const err = await ops.executeTask(TASK).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
        expect(ambiguous.click).not.toHaveBeenCalled();
        expect(relocatedSpy).not.toHaveBeenCalled();
    });

    it('tries the visual rung under --mode auto when the re-ask also misses', async () => {
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e3' }])));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'auto' });

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(mockRepresent).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(3);
        expect(relocatedSpy).toHaveBeenCalledWith({
            step: expect.any(Number),
            from: JSON.stringify(STALE),
            to: 'visual-mark=@e3',
            via: 'visual',
        });
    });

    it('raises ELEMENT_NOT_FOUND under --mode auto when visual also fails', async () => {
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@nope' }])));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'auto' });

        const err = await ops.executeTask(TASK).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
        expect(mockRepresent).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).not.toHaveBeenCalled();
    });

    it('does not emit element.relocated when the action on the relocated element fails', async () => {
        renamedLocator.click = vi.fn().mockRejectedValue(new Error('element is not visible'));
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(RENAMED));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(TASK)).rejects.toThrow();

        expect(renamedLocator.click).toHaveBeenCalled();
        expect(relocatedSpy).not.toHaveBeenCalled();
        // At most one re-ask, even though the relocated action then failed.
        expect(generateAIResponse).toHaveBeenCalledTimes(2);
    });
});

describe('Operations: healing relocate rung', () => {
    let page;
    let staleLocator;
    let healedLocator;
    let attemptHealSpy;
    let relocatedSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        generateAIResponse.mockReset();
        page = makePage();
        staleLocator = makeLocator(0);
        healedLocator = makeLocator(1);
        resolveElement.mockImplementation(() => makeLocator(0));
        resolveElement.mockImplementationOnce(() => staleLocator);
        mockRepresent = vi.fn().mockResolvedValue({
            image: Buffer.from('png'), mime: 'image/png', markMap: new Map(), strategy: 'elements',
        });
        attemptHealSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue({
            id: 'relocate-1', action: 'relocate', descriptor: RENAMED, locator: healedLocator,
        });
        relocatedSpy = vi.spyOn(streamer, 'elementRelocated');
    });

    afterEach(() => {
        attemptHealSpy.mockRestore();
        relocatedSpy.mockRestore();
    });

    it('heals a zero-match target after re-ask misses, acting on the relocated locator', async () => {
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });
        const upsert = vi.spyOn(ops.augmentationEngine, 'upsertRule').mockResolvedValue(undefined);

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(attemptHealSpy).toHaveBeenCalledTimes(1);
        const [, , healTarget, healError] = attemptHealSpy.mock.calls[0];
        expect(healTarget).toBe(staleLocator);
        expect(healError.code).toBe('ELEMENT_NOT_FOUND');
        expect(healedLocator.click).toHaveBeenCalledTimes(1);
        expect(upsert).not.toHaveBeenCalled();
        expect(relocatedSpy).toHaveBeenCalledWith({
            step: expect.any(Number),
            from: JSON.stringify(STALE),
            to: JSON.stringify(RENAMED),
            via: 'healing',
        });
    });

    it('a reported not_found keeps the healed locator instead of recomputing (and re-asking) it', async () => {
        const miss = aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'not_found' }));
        generateAIResponse.mockResolvedValueOnce(miss).mockResolvedValueOnce(miss);
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(healedLocator.click).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(2); // plan + one re-ask, no second re-ask
        expect(attemptHealSpy).toHaveBeenCalledTimes(1);
    });

    it('a reported not_found keeps the re-asked locator that matched one element', async () => {
        const miss = aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'not_found' }));
        const asked = makeLocator(1);
        resolveElement.mockReset();
        resolveElement.mockImplementationOnce(() => asked).mockImplementation(() => makeLocator(3));
        generateAIResponse.mockResolvedValueOnce(miss).mockResolvedValueOnce(clickOn(RENAMED));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(asked.click).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        expect(attemptHealSpy).not.toHaveBeenCalled();
    });

    it('runs healing after the visual rung in --mode auto', async () => {
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@nope' }])));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'auto' });

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(mockRepresent).toHaveBeenCalledTimes(1);
        expect(attemptHealSpy).toHaveBeenCalledTimes(1);
        expect(healedLocator.click).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).toHaveBeenCalledWith(expect.objectContaining({ via: 'healing' }));
    });

    it('raises ELEMENT_NOT_FOUND when healing declines, and skips healing when augmentations are ignored', async () => {
        attemptHealSpy.mockResolvedValue(null);
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });
        const err = await ops.executeTask(TASK).catch((e) => e);
        expect(err.code).toBe('ELEMENT_NOT_FOUND');
        expect(attemptHealSpy).toHaveBeenCalledTimes(1);

        attemptHealSpy.mockClear();
        resolveElement.mockImplementation(() => makeLocator(0));
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE));
        const raw = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria', ignoreAugmentations: true });
        const rawErr = await raw.executeTask(TASK).catch((e) => e);
        expect(rawErr.code).toBe('ELEMENT_NOT_FOUND');
        expect(attemptHealSpy).not.toHaveBeenCalled();
    });

    it('ignores a non-relocate fix on the zero-match path', async () => {
        attemptHealSpy.mockResolvedValue({ id: 'fix-1', urlPattern: 'x', domMutations: { remove: ['.overlay'] } });
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        const err = await ops.executeTask(TASK).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
        expect(staleLocator.click).not.toHaveBeenCalled();
    });

    it('retries a failed action on a relocated locator from the act-failure path', async () => {
        // The target matched at pre-check, then vanished before the action.
        const vanishing = makeLocator(1, { clickFails: true });
        resolveElement.mockReset();
        resolveElement.mockImplementation(() => vanishing);
        generateAIResponse.mockResolvedValueOnce(clickOn(STALE));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });
        const upsert = vi.spyOn(ops.augmentationEngine, 'upsertRule').mockResolvedValue(undefined);

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(vanishing.click).toHaveBeenCalledTimes(1);
        expect(healedLocator.click).toHaveBeenCalledTimes(1);
        expect(upsert).not.toHaveBeenCalled();
        expect(relocatedSpy).toHaveBeenCalledWith({
            step: expect.any(Number),
            from: JSON.stringify(STALE),
            to: JSON.stringify(RENAMED),
            via: 'healing',
        });
    });

    it('does not emit element.relocated when the healed action fails', async () => {
        healedLocator.click = vi.fn().mockRejectedValue(new Error('detached'));
        generateAIResponse
            .mockResolvedValueOnce(clickOn(STALE))
            .mockResolvedValueOnce(clickOn(STALE));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(TASK)).rejects.toThrow();

        expect(healedLocator.click).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).not.toHaveBeenCalled();
        // Heal attempted once only, no second round after the healed action failed.
        expect(attemptHealSpy).toHaveBeenCalledTimes(1);
    });
});
