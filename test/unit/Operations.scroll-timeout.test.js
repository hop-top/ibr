/**
 * A scroll that times out on a stale locator must enter the same recovery
 * ladder as a failed action: visual escalation under --mode auto, then
 * healing. Before the fix the scroll ran outside the try that wraps the
 * action, so a TimeoutError skipped both and surfaced as RUNTIME_ERROR.
 *
 * Stubbed page, locator and AI — no browser, no network.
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
    getSnapshot: vi.fn().mockResolvedValue('- combobox "Field to search"'),
    assessQuality: vi.fn().mockReturnValue({ score: 1, isUsable: true }),
    selectMode: vi.fn().mockReturnValue({ mode: 'aria', reason: 'test' }),
    resolveElement: vi.fn(),
    SIZE_THRESHOLD: 200000,
    SPARSITY_THRESHOLD: 0.05,
}));

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { VisualRepresenter } from '../../src/VisualRepresenter.js';
import { resolveElement } from '../../src/utils/ariaSimplifier.js';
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

function timeoutError() {
    const err = new Error('locator.scrollIntoViewIfNeeded: Timeout 30000ms exceeded.');
    err.name = 'TimeoutError';
    return err;
}

function makeStaleLocator() {
    return {
        count: vi.fn().mockResolvedValue(1),
        scrollIntoViewIfNeeded: vi.fn().mockRejectedValue(timeoutError()),
        click: vi.fn().mockRejectedValue(timeoutError()),
        fill: vi.fn().mockResolvedValue(undefined),
        type: vi.fn().mockResolvedValue(undefined),
        press: vi.fn().mockResolvedValue(undefined),
        isVisible: vi.fn().mockResolvedValue(false),
        isEnabled: vi.fn().mockResolvedValue(false),
    };
}

function makeWorkingLocator() {
    return {
        count: vi.fn().mockResolvedValue(1),
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        fill: vi.fn().mockResolvedValue(undefined),
        type: vi.fn().mockResolvedValue(undefined),
        press: vi.fn().mockResolvedValue(undefined),
    };
}

function makePage(locator) {
    return {
        content: vi.fn().mockResolvedValue('<html><body></body></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(0),
        url: vi.fn().mockReturnValue('https://example.com'),
        locator: vi.fn().mockReturnValue(locator),
        getByRole: vi.fn().mockReturnValue(locator),
        getByText: vi.fn().mockReturnValue(locator),
        mouse: { click: vi.fn().mockResolvedValue(undefined) },
        keyboard: { type: vi.fn(), press: vi.fn() },
        on: vi.fn(),
        off: vi.fn(),
    };
}

function aiResp(content) {
    return { content, usage: { promptTokens: 1, completionTokens: 1 } };
}

const CLICK_RESP = JSON.stringify({
    elements: [{ role: 'combobox', name: 'Field to search' }],
    type: 'click',
});

const TASK = { url: 'https://example.com', instructions: [{ name: 'click', prompt: 'click the field select' }] };

describe('Operations: scroll timeout reaches the recovery ladder', () => {
    let staleLocator;
    let page;
    let attemptHealSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        generateAIResponse.mockReset();
        staleLocator = makeStaleLocator();
        page = makePage(staleLocator);
        resolveElement.mockReturnValue(staleLocator);
        mockRepresent = vi.fn().mockResolvedValue({
            image: Buffer.from('png'),
            mime: 'image/png',
            markMap: new Map([['@e1', { element: makeWorkingLocator(), bbox: { x: 0, y: 0, width: 1, height: 1 } }]]),
            strategy: 'elements',
        });
        attemptHealSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });

    afterEach(() => {
        attemptHealSpy.mockRestore();
    });

    it('hands a scroll TimeoutError to healing (non-auto mode)', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp(CLICK_RESP));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

        await expect(ops.executeTask(TASK)).rejects.toThrow(/Timeout/);

        expect(staleLocator.scrollIntoViewIfNeeded).toHaveBeenCalled();
        expect(attemptHealSpy).toHaveBeenCalledTimes(1);
        const [, , healLocator, healError] = attemptHealSpy.mock.calls[0];
        expect(healLocator).toBe(staleLocator);
        expect(healError.name).toBe('TimeoutError');
    });

    it('escalates a scroll TimeoutError to visual under --mode auto', async () => {
        generateAIResponse
            .mockResolvedValueOnce(aiResp(CLICK_RESP))
            .mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e1' }])));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'auto' });

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(mockRepresent).toHaveBeenCalledTimes(1);
        expect(attemptHealSpy).not.toHaveBeenCalled();
    });

    it('retries the action after a successful heal of a scroll timeout', async () => {
        // The heal fixes the page; the retried action then succeeds.
        staleLocator.click = vi.fn().mockResolvedValue(undefined);
        attemptHealSpy.mockResolvedValue({ id: 'fix-1', urlPattern: 'example', domMutations: { remove: ['.overlay'] } });
        generateAIResponse.mockResolvedValueOnce(aiResp(CLICK_RESP));
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });
        vi.spyOn(ops.augmentationEngine, 'upsertRule').mockResolvedValue(undefined);

        await expect(ops.executeTask(TASK)).resolves.toBeUndefined();

        expect(attemptHealSpy).toHaveBeenCalledTimes(1);
        expect(staleLocator.click).toHaveBeenCalledTimes(1);
    });
});
