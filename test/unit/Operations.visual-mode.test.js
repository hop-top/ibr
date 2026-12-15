/**
 * Unit tests for Operations explicit --mode visual (SPEC vision-mode Unit 3,
 * explicit path only — auto-escalation is a separate task).
 *
 * Mocks VisualRepresenter (represent()) and generateAIResponse — no real
 * browser, no real AI. Verifies:
 *  (a) --mode visual find: represent() -> element markMap; model replies
 *      {mark:"@e2"} -> markMap.get("@e2").element is clicked (existing click
 *      path invoked on that locator).
 *  (b) grid mark: markMap has only a grid entry (bbox+cellId, no element);
 *      model replies {mark:"r0c0"} -> page.mouse.click called at the cell
 *      center (bbox.x + width/2, bbox.y + height/2).
 *  (c) extract-from-image: model reply lands in ops.extracts (verdict
 *      handling unaffected — same sink as text extract).
 *  (d) unknown label {mark:"@e99"} not in markMap -> a visual acting miss:
 *      one re-ask on a fresh capture, one heal, then ELEMENT_NOT_FOUND.
 *  (e) --mode visual + --annotate, ELEMENT path: the marked screenshot
 *      buffer VisualRepresenter already captured is written to disk as the
 *      annotate artifact (fs.promises.writeFile) and recorded via
 *      wsmAdapter.recordArtifact — NOT routed through
 *      captureAnnotatedScreenshot (which cannot resolve a synthetic
 *      {visualMark} descriptor's .x and would silently write nothing).
 *  (f) --mode visual + --annotate, GRID path: same — the marked (grid
 *      overlay) buffer is written to disk and recorded, proving the
 *      grid-fallback + annotate combination produces a real artifact
 *      (this was the review-flagged gap: previously NO artifact at all).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { tmpdir } from 'os';
import { join } from 'path';

const tmpStartsWith = (prefix) =>
  new RegExp('^' + join(tmpdir(), prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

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
vi.mock('fs', async () => {
    const actual = await vi.importActual('fs');
    return {
        ...actual,
        promises: {
            ...actual.promises,
            writeFile: vi.fn().mockResolvedValue(undefined),
        },
    };
});

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { AnnotationService } from '../../src/services/AnnotationService.js';
import { VisualRepresenter } from '../../src/VisualRepresenter.js';
import { wsmAdapter } from '../../src/services/WsmAdapter.js';
import { streamer } from '../../src/observability/NdjsonStreamer.js';
import { promises as fsPromises } from 'fs';
import { Operations } from '../../src/Operations.js';
import { HealingService } from '../../src/services/HealingService.js';

// ── stubs ────────────────────────────────────────────────────────────────

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
}); });

let mockCaptureAnnotated;
AnnotationService.mockImplementation(function () { return ({
    captureAnnotatedScreenshot: mockCaptureAnnotated,
}); });

let mockRepresent;
VisualRepresenter.mockImplementation(function () { return ({
    represent: mockRepresent,
}); });

function makeLocator() {
    return {
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        fill: vi.fn().mockResolvedValue(undefined),
        type: vi.fn().mockResolvedValue(undefined),
        press: vi.fn().mockResolvedValue(undefined),
        count: vi.fn().mockResolvedValue(1),
        ariaSnapshot: vi.fn().mockResolvedValue('- button "Go"'),
    };
}

function makePage() {
    const locatorInstance = makeLocator();
    return {
        content: vi.fn().mockResolvedValue('<html><body></body></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(0),
        locator: vi.fn().mockReturnValue(locatorInstance),
        getByRole: vi.fn().mockReturnValue(locatorInstance),
        getByLabel: vi.fn().mockReturnValue(locatorInstance),
        getByText: vi.fn().mockReturnValue(locatorInstance),
        getByPlaceholder: vi.fn().mockReturnValue(locatorInstance),
        mouse: { click: vi.fn().mockResolvedValue(undefined) },
        keyboard: {
            type: vi.fn().mockResolvedValue(undefined),
            press: vi.fn().mockResolvedValue(undefined),
        },
        on: vi.fn(),
        off: vi.fn(),
        _locatorInstance: locatorInstance,
    };
}

function makeCtx(page) {
    return {
        aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' },
        page,
    };
}

function aiResp(content) {
    return { content, usage: { promptTokens: 5, completionTokens: 3 } };
}

const IMAGE_BUFFER = Buffer.from('fake-png-bytes');

const TASK = {
    url: 'https://example.com',
    instructions: [],
};

function elementMarkMap(label = '@e2', locator) {
    const m = new Map();
    m.set(label, { element: locator, bbox: { x: 10, y: 20, width: 30, height: 40 } });
    return m;
}

function gridMarkMap(cellId = 'r0c0', bbox = { x: 100, y: 200, width: 50, height: 60 }) {
    const m = new Map();
    m.set(cellId, { bbox, cellId });
    return m;
}

describe('Operations --mode visual (explicit)', () => {
    let page;

    beforeEach(() => {
        vi.clearAllMocks();
        page = makePage();
        mockCaptureAnnotated = vi.fn().mockResolvedValue({ success: true, path: '/tmp/x.png', boxCount: 1 });
        mockRepresent = vi.fn();
        fsPromises.writeFile.mockResolvedValue(undefined);
        wsmAdapter.recordArtifact.mockResolvedValue(undefined);
    });

    describe('(a) element mark resolves to click on markMap element', () => {
        it('clicks the locator resolved from markMap.get(label).element', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e2' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'click', prompt: 'the submit button' }],
            });

            expect(mockRepresent).toHaveBeenCalled();
            expect(targetLocator.click).toHaveBeenCalled();
        });
    });

    describe('(b) grid mark clicks the cell center via page.mouse.click', () => {
        it('computes center as bbox.x + width/2, bbox.y + height/2', async () => {
            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: gridMarkMap('r0c0', { x: 100, y: 200, width: 50, height: 60 }),
                strategy: 'grid',
            });

            generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: 'r0c0' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'click', prompt: 'the target cell' }],
            });

            expect(page.mouse.click).toHaveBeenCalledWith(125, 230);
        });
    });

    describe('(c) extract-from-image lands the value in ops.extracts', () => {
        it('parses the visual extract reply into extracts (same sink as text extract)', async () => {
            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: new Map(),
                strategy: 'grid',
            });

            generateAIResponse.mockResolvedValueOnce(
                aiResp(JSON.stringify([{ price: '$19.99' }]))
            );

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'extract', prompt: 'the price shown in the image' }],
            });

            expect(ops.extracts.length).toBeGreaterThan(0);
            expect(ops.extracts.flat()).toContainEqual({ price: '$19.99' });
        });

        it('verdict handling is intact for a visual extract reply', async () => {
            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: new Map(),
                strategy: 'grid',
            });

            generateAIResponse.mockResolvedValueOnce(
                aiResp(JSON.stringify([{ verdict: 'PAGE_OK' }]))
            );

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'extract', prompt: 'report PAGE_OK if the banner is shown in the image' }],
            });

            expect(ops.extracts.flat()).toContainEqual({ verdict: 'PAGE_OK' });
        });
    });

    describe('(d) unknown label not in markMap -> visual acting miss re-asks, heals, then fails loudly', () => {
        const setup = () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);
            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });
            return targetLocator;
        };
        const missTask = { ...TASK, instructions: [{ name: 'click', prompt: 'something not on screen' }] };

        it('never skips silently: one re-ask, one heal, then ELEMENT_NOT_FOUND; nothing clicked', async () => {
            const targetLocator = setup();
            generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ mark: '@e99' }])));
            const healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);

            const err = await new Operations(makeCtx(page), { mode: 'visual' }).executeTask(missTask).catch((e) => e);

            expect(err.code).toBe('ELEMENT_NOT_FOUND');
            expect(generateAIResponse).toHaveBeenCalledTimes(2); // first find + the single re-ask
            expect(healSpy).toHaveBeenCalledTimes(1);
            expect(targetLocator.click).not.toHaveBeenCalled();
            expect(page.mouse.click).not.toHaveBeenCalled();
            healSpy.mockRestore();
        });

        it('acts when the re-ask on a fresh capture resolves a mark', async () => {
            const targetLocator = setup();
            generateAIResponse
                .mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e99' }])))
                .mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e2' }])));
            const healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);

            await new Operations(makeCtx(page), { mode: 'visual' }).executeTask(missTask);

            expect(targetLocator.click).toHaveBeenCalledTimes(1);
            expect(healSpy).not.toHaveBeenCalled();
            healSpy.mockRestore();
        });

        it('a healing relocate after the re-ask also fails to find acts on the relocated element', async () => {
            setup();
            generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ mark: '@e99' }])));
            const relocated = makeLocator();
            page.getByRole = vi.fn().mockReturnValue(relocated);
            const healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal')
                .mockResolvedValue({ action: 'relocate', descriptor: { role: 'button', name: 'Elsewhere' }, locator: relocated });

            await new Operations(makeCtx(page), { mode: 'visual' }).executeTask(missTask);

            expect(relocated.click).toHaveBeenCalledTimes(1);
            healSpy.mockRestore();
        });
    });

    describe('(g) fill/type/press carry the value the model returned', () => {
        it('fill: locator.fill receives the real value from the visual reply', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            generateAIResponse.mockResolvedValueOnce(
                aiResp(JSON.stringify([{ mark: '@e2', value: 'user@example.com' }]))
            );

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'fill', prompt: "type 'user@example.com' in the email box" }],
            });

            expect(targetLocator.fill).toHaveBeenCalledWith('user@example.com');
        });

        it('type: locator.type receives the real value from the visual reply', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            generateAIResponse.mockResolvedValueOnce(
                aiResp(JSON.stringify([{ mark: '@e2', value: 'hello world' }]))
            );

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'type', prompt: "type 'hello world' into the search field" }],
            });

            expect(targetLocator.type).toHaveBeenCalledWith('hello world');
        });

        it('press: locator.press receives the key from the visual reply', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            generateAIResponse.mockResolvedValueOnce(
                aiResp(JSON.stringify([{ mark: '@e2', value: 'Enter' }]))
            );

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'press', prompt: 'press Enter in the search field' }],
            });

            expect(targetLocator.press).toHaveBeenCalledWith('Enter');
        });

        it('click reply without a value stays valid (no value threaded, click still fires)', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e2' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'click', prompt: 'the submit button' }],
            });

            expect(targetLocator.click).toHaveBeenCalled();
            expect(targetLocator.fill).not.toHaveBeenCalled();
        });
    });

    // ── grid-strategy action fidelity ─────────────────────────────────────
    // The grid strategy is the fallback for canvas / unlabelled pages, where
    // a text field may genuinely be the target. Executing every grid mark as
    // a bare mouse click silently DROPS the value the model resolved, so a
    // fill/type can never enter text. Click-to-focus + page.keyboard.* is
    // the honest execution; a missing value is refused, never downgraded to
    // a plain click.
    describe('(h) grid strategy honours the action type and value', () => {
        function gridSetup(replyValue) {
            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: gridMarkMap('r0c0', { x: 100, y: 200, width: 50, height: 60 }),
                strategy: 'grid',
            });
            generateAIResponse.mockResolvedValueOnce(
                aiResp(JSON.stringify([replyValue !== undefined
                    ? { mark: 'r0c0', value: replyValue }
                    : { mark: 'r0c0' }])),
            );
        }

        it('fill on a grid cell focuses the cell then types the value', async () => {
            gridSetup('user@example.com');

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'fill', prompt: "type 'user@example.com' in the email box" }],
            });

            expect(page.mouse.click).toHaveBeenCalledWith(125, 230);
            expect(page.keyboard.type).toHaveBeenCalledWith('user@example.com');
        });

        it('type on a grid cell focuses the cell then types the value', async () => {
            gridSetup('hello world');

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'type', prompt: "type 'hello world' into the canvas field" }],
            });

            expect(page.mouse.click).toHaveBeenCalledWith(125, 230);
            expect(page.keyboard.type).toHaveBeenCalledWith('hello world');
        });

        it('a secret placeholder is resolved only when typing into a grid cell, and never reaches the model', async () => {
            process.env.IBR_SECRET_GRID_PW = 'grid-secret-value-1';
            try {
                gridSetup('{{secret:GRID_PW}}');
                const ops = new Operations(makeCtx(page), { mode: 'visual' });
                await ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'fill', prompt: 'type {{secret:GRID_PW}} in the canvas field' }],
                });
                expect(page.keyboard.type).toHaveBeenCalledWith('grid-secret-value-1');
                expect(JSON.stringify(generateAIResponse.mock.calls)).not.toContain('grid-secret-value-1');
            } finally {
                delete process.env.IBR_SECRET_GRID_PW;
            }
        });

        it('grid typing reads the focused field back and redacts a masked/truncated echo', async () => {
            process.env.IBR_SECRET_GRID_PW2 = 'grid-secret-value-2';
            try {
                gridSetup('{{secret:GRID_PW2}}');
                // the focused field kept a reformatted/truncated form of what was typed
                page.evaluate.mockImplementation(async (fn) => (String(fn).includes('activeElement') ? 'grid-secr' : 0));
                const ops = new Operations(makeCtx(page), { mode: 'visual' });
                // The field kept a cut-short form: the fill is judged failed, but what
                // it kept is registered for redaction BEFORE that judgement.
                await expect(ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'fill', prompt: 'type {{secret:GRID_PW2}} in the canvas field' }],
                })).rejects.toThrow();
                const { redact } = await import('../../src/utils/secrets.js');
                expect(redact('page shows grid-secr here')).toBe('page shows {{secret:GRID_PW2}} here');
            } finally {
                delete process.env.IBR_SECRET_GRID_PW2;
            }
        });

        it('a field that kept only 1-3 chars of the secret is still redacted (prefix readback)', async () => {
            process.env.IBR_SECRET_GRID_PW3 = 'zq9-secret-value-3';
            try {
                gridSetup('{{secret:GRID_PW3}}');
                page.evaluate.mockImplementation(async (fn) => (String(fn).includes('activeElement') ? 'zq9' : 0));
                const ops = new Operations(makeCtx(page), { mode: 'visual' });
                // The field kept a cut-short form: the fill is judged failed, but what
                // it kept is registered for redaction BEFORE that judgement.
                await expect(ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'fill', prompt: 'type {{secret:GRID_PW3}} in the canvas field' }],
                })).rejects.toThrow();
                const { redact } = await import('../../src/utils/secrets.js');
                expect(redact('field zq9')).toBe('field {{secret:GRID_PW3}}');
                // an unrelated short echo (not a prefix) would NOT be registered
                const { clearSecretRegistry } = await import('../../src/utils/secrets.js');
                clearSecretRegistry();
            } finally {
                delete process.env.IBR_SECRET_GRID_PW3;
            }
        });

        it('a secret placeholder is resolved when filling a visual element mark', async () => {
            process.env.IBR_SECRET_MARK_PW = 'mark-secret-value-1';
            try {
                const target = makeLocator();
                mockRepresent.mockResolvedValue({
                    image: IMAGE_BUFFER, mime: 'image/png', markMap: elementMarkMap('@e2', target), strategy: 'elements',
                });
                generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e2', value: '{{secret:MARK_PW}}' }])));
                const ops = new Operations(makeCtx(page), { mode: 'visual' });
                await ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'fill', prompt: 'fill the password with {{secret:MARK_PW}}' }],
                });
                expect(target.fill).toHaveBeenCalledWith('mark-secret-value-1');
            } finally {
                delete process.env.IBR_SECRET_MARK_PW;
            }
        });

        it('press on a grid cell focuses the cell then presses the key', async () => {
            gridSetup('Enter');

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'press', prompt: 'press Enter in the canvas field' }],
            });

            expect(page.mouse.click).toHaveBeenCalledWith(125, 230);
            expect(page.keyboard.press).toHaveBeenCalledWith('Enter');
        });

        it('a valueless fill on a grid cell is refused, not downgraded to a click', async () => {
            gridSetup(undefined);

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await expect(
                ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'fill', prompt: 'fill the canvas field' }],
                }),
            ).rejects.toThrow();

            expect(page.keyboard.type).not.toHaveBeenCalled();
        });

        it('grid telemetry reports the real value length, not a hardcoded 0', async () => {
            gridSetup('user@example.com');
            const actionSpy = vi.spyOn(streamer, 'action');

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'fill', prompt: "type 'user@example.com' in the email box" }],
            });

            expect(actionSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    actionType: 'fill',
                    valueLength: 'user@example.com'.length,
                }),
            );

            actionSpy.mockRestore();
        });
    });

    // ── scroll must never be executed on the visual path ──────────────────
    // A page-level scroll needs no element at all (the action reply's
    // `no_element_needed` outcome exists for exactly that). There is no
    // coherent "scroll to this mark" semantics that cannot be wrong, so a
    // scroll reaching the visual path is refused outright rather than
    // silently performing some OTHER action.
    //
    // "Refused" means a STRUCTURED ERROR on every visual path, never a
    // silent exit-0 skip: a user who asked for a scroll under --mode visual
    // must learn it cannot be done there. The refusal fires before the
    // screenshot and vision call — resolving a mark we could only act on
    // wrongly buys nothing but a wasted request.
    describe('(i) scroll is refused on the visual path, never silently clicked', () => {
        it('element mark: a scroll instruction does not click the locator', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });
            generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e2' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await expect(
                ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'scroll', prompt: 'scroll down the page' }],
                })
            ).rejects.toMatchObject({ code: 'UNSUPPORTED_VISUAL_ACTION' });

            expect(targetLocator.click).not.toHaveBeenCalled();
            expect(targetLocator.fill).not.toHaveBeenCalled();
            expect(page.mouse.click).not.toHaveBeenCalled();
        });

        it('grid mark: a scroll instruction does not click the cell centre', async () => {
            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: gridMarkMap('r0c0', { x: 100, y: 200, width: 50, height: 60 }),
                strategy: 'grid',
            });
            generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: 'r0c0' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await expect(
                ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'scroll', prompt: 'scroll down the page' }],
                })
            ).rejects.toMatchObject({ code: 'UNSUPPORTED_VISUAL_ACTION' });

            expect(page.mouse.click).not.toHaveBeenCalled();
            expect(page.keyboard.type).not.toHaveBeenCalled();
        });

        // The refusal is structured, not a log line: a silent exit-0 skip
        // would tell the caller the scroll happened.
        it('raises UNSUPPORTED_VISUAL_ACTION rather than skipping silently', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            const err = await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'scroll', prompt: 'scroll down the page' }],
            }).then(() => null, (e) => e);

            expect(err).toBeTruthy();
            expect(err.code).toBe('UNSUPPORTED_VISUAL_ACTION');
        });

        // The message must name the offending action type, the instruction
        // index, and the remedy — the caller cannot see which strategy the
        // run picked, so the error has to say what to change.
        it('names the action type, the instruction index and the remedy', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            const err = await ops.executeTask({
                ...TASK,
                instructions: [
                    { name: 'click', prompt: 'accept cookies' },
                    { name: 'scroll', prompt: 'scroll down the page' },
                ],
            }).then(() => null, (e) => e);

            expect(err).toBeTruthy();
            expect(err.code).toBe('UNSUPPORTED_VISUAL_ACTION');
            expect(err.message).toContain('scroll');
            // instruction 2 of 2 — 1-based execution index, as carried on
            // the error's `step` field and named in the message.
            expect(err.step).toBe(2);
            expect(err.message).toMatch(/instruction 2\b/i);
            expect(err.action).toBe('scroll');
            // remedy: the non-visual modes handle a page-level scroll.
            expect(err.message).toMatch(/--mode (auto|aria|dom)/);
        });

        // Refusing BEFORE the screenshot/vision call is the point of the
        // pre-resolve short-circuit: resolving a mark we could only act on
        // wrongly is a wasted request.
        it('refuses before spending a screenshot and a vision call', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await expect(
                ops.executeTask({
                    ...TASK,
                    instructions: [{ name: 'scroll', prompt: 'scroll down the page' }],
                })
            ).rejects.toMatchObject({ code: 'UNSUPPORTED_VISUAL_ACTION' });

            expect(mockRepresent).not.toHaveBeenCalled();
            expect(generateAIResponse).not.toHaveBeenCalled();
        });

        // Accepted consequence of "always error": a list mixing a scroll
        // with other steps aborts at the scroll instead of skipping it.
        it('aborts the run at the offending instruction, leaving later steps unexecuted', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });
            // clearAllMocks() does not drain mockResolvedValueOnce queues
            // left by earlier tests (whose refusals threw before consuming
            // them) — reset explicitly so this test's queue starts empty.
            generateAIResponse.mockReset();
            // Only the FIRST instruction's visual find should ever be asked.
            generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ mark: '@e2' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual' });
            await expect(
                ops.executeTask({
                    ...TASK,
                    instructions: [
                        { name: 'click', prompt: 'accept cookies' },
                        { name: 'scroll', prompt: 'scroll down the page' },
                        { name: 'click', prompt: 'submit the form' },
                    ],
                })
            ).rejects.toMatchObject({ code: 'UNSUPPORTED_VISUAL_ACTION' });

            // instruction 1 clicked, instruction 3 never reached.
            expect(targetLocator.click).toHaveBeenCalledTimes(1);
            expect(mockRepresent).toHaveBeenCalledTimes(1);
        });
    });

    describe('(e) --mode visual + --annotate coexist (element path)', () => {
        it('writes the captured marked buffer to disk and records the artifact', async () => {
            const targetLocator = makeLocator();
            page.locator.mockReturnValue(targetLocator);

            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: elementMarkMap('@e2', targetLocator),
                strategy: 'elements',
            });

            generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: '@e2' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual', annotate: true });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'click', prompt: 'the submit button' }],
            });

            expect(targetLocator.click).toHaveBeenCalled();
            // NOT routed through captureAnnotatedScreenshot: a synthetic
            // {visualMark} descriptor has no .x, so that path would resolve
            // 0 entries and silently write nothing.
            expect(mockCaptureAnnotated).not.toHaveBeenCalled();
            expect(fsPromises.writeFile).toHaveBeenCalledWith(
                expect.stringMatching(new RegExp(tmpStartsWith('ibr-annotate-step-').source + '.*\\.png$')),
                IMAGE_BUFFER,
            );
            expect(wsmAdapter.recordArtifact).toHaveBeenCalledWith(
                expect.stringMatching(tmpStartsWith('ibr-annotate-step-')),
                'screenshot',
            );
        });
    });

    describe('(f) --mode visual + --annotate coexist (grid path)', () => {
        it('writes the captured marked grid buffer to disk and records the artifact', async () => {
            mockRepresent.mockResolvedValue({
                image: IMAGE_BUFFER,
                mime: 'image/png',
                markMap: gridMarkMap('r0c0', { x: 100, y: 200, width: 50, height: 60 }),
                strategy: 'grid',
            });

            generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ mark: 'r0c0' }])));

            const ops = new Operations(makeCtx(page), { mode: 'visual', annotate: true });
            await ops.executeTask({
                ...TASK,
                instructions: [{ name: 'click', prompt: 'the target cell' }],
            });

            expect(page.mouse.click).toHaveBeenCalledWith(125, 230);
            // The review-flagged gap: previously captureAnnotatedScreenshot
            // resolved 0 boxes for a grid mark and NO artifact was written
            // at all. Now the marked grid buffer is written directly.
            expect(mockCaptureAnnotated).not.toHaveBeenCalled();
            expect(fsPromises.writeFile).toHaveBeenCalledWith(
                expect.stringMatching(new RegExp(tmpStartsWith('ibr-annotate-step-').source + '.*\\.png$')),
                IMAGE_BUFFER,
            );
            expect(wsmAdapter.recordArtifact).toHaveBeenCalledWith(
                expect.stringMatching(tmpStartsWith('ibr-annotate-step-')),
                'screenshot',
            );
        });
    });
});
