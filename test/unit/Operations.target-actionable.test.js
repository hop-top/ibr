/**
 * Ambiguous and inert targets always reach healing:
 *  - count > 1 with no prompt scope narrows deterministically to the one
 *    visible, enabled (and editable, for fill/type) candidate; otherwise the
 *    model is re-asked with the candidates listed, then healing may
 *    relocate, else ELEMENT_AMBIGUOUS. A raw strict-mode error never escapes.
 *  - a target that is hidden, disabled, read-only or inert is never acted
 *    on: it is sent to healing before any action.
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
    getSnapshot: vi.fn().mockResolvedValue('- textbox'),
    assessQuality: vi.fn().mockReturnValue({ score: 1, isUsable: true }),
    selectMode: vi.fn().mockReturnValue({ mode: 'aria', reason: 'test' }),
    resolveElement: vi.fn(),
    SIZE_THRESHOLD: 200000,
    SPARSITY_THRESHOLD: 0.05,
}));

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { resolveElement, selectMode } from '../../src/utils/ariaSimplifier.js';
import { HealingService } from '../../src/services/HealingService.js';
import { augmentationEngine } from '../../src/services/AugmentationEngine.js';
import { streamer } from '../../src/observability/NdjsonStreamer.js';
import { Operations } from '../../src/Operations.js';

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
}); });

const STRICT = 'strict mode violation: getByRole(\'textbox\') resolved to 2 elements';

/** One concrete element: state flags decide the bounded checks. */
function makeEl({ visible = true, enabled = true, editable = true, inert = false } = {}) {
    return {
        count: vi.fn().mockResolvedValue(1),
        isVisible: vi.fn().mockResolvedValue(visible),
        isEnabled: vi.fn().mockResolvedValue(enabled),
        isEditable: vi.fn().mockResolvedValue(editable),
        evaluate: vi.fn().mockImplementation(async (fn) => {
            const probe = fn.toString();
            if (probe.includes(':modal')) return false;
            return probe.includes('inert') ? inert : { tag: 'input' };
        }),
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        fill: vi.fn().mockResolvedValue(undefined),
        type: vi.fn().mockResolvedValue(undefined),
        press: vi.fn().mockResolvedValue(undefined),
        first: vi.fn().mockReturnValue({ waitFor: vi.fn().mockRejectedValue(Object.assign(new Error('t'), { name: 'TimeoutError' })) }),
    };
}

/** A multi-match locator; acting on it directly is a strict-mode violation. */
function makeMulti(els) {
    const strict = () => Promise.reject(new Error(STRICT));
    return {
        count: vi.fn().mockResolvedValue(els.length),
        nth: vi.fn((i) => els[i]),
        scrollIntoViewIfNeeded: vi.fn(strict),
        click: vi.fn(strict),
        fill: vi.fn(strict),
        type: vi.fn(strict),
        press: vi.fn(strict),
        isVisible: vi.fn(strict),
        isEnabled: vi.fn(strict),
        isEditable: vi.fn(strict),
        first: vi.fn().mockReturnValue({ waitFor: vi.fn().mockRejectedValue(new Error('t')) }),
    };
}

function makePage() {
    const any = makeEl();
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
const ROLE_ONLY = { role: 'textbox' };
const fillOn = (d, value = 'hello') => aiResp(JSON.stringify({ elements: [d], type: 'fill', value }));
const TASK = { url: 'https://example.com/', instructions: [{ name: 'fill', prompt: 'enter hello in the field' }] };
const run = (page, task = TASK) =>
    new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' }).executeTask(task);

describe('Operations: ambiguous target (count > 1, no prompt scope)', () => {
    let page;
    let healSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        page = makePage();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });

    afterEach(() => {
        healSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });

    it('narrows to the single visible, enabled, editable candidate without asking the model', async () => {
        const hidden = makeEl({ visible: false });
        const inertOne = makeEl({ inert: true });
        const good = makeEl();
        resolveElement.mockReturnValue(makeMulti([hidden, inertOne, good]));
        generateAIResponse.mockResolvedValueOnce(fillOn(ROLE_ONLY));

        await expect(run(page)).resolves.toBeUndefined();

        expect(good.fill).toHaveBeenCalledTimes(1);
        expect(hidden.fill).not.toHaveBeenCalled();
        expect(inertOne.fill).not.toHaveBeenCalled();
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('requires editable for fill but not for click', async () => {
        const readonly = makeEl({ editable: false });
        const writable = makeEl();
        resolveElement.mockReturnValue(makeMulti([readonly, writable]));
        generateAIResponse.mockResolvedValueOnce(fillOn(ROLE_ONLY));
        await run(page);
        expect(writable.fill).toHaveBeenCalledTimes(1);
        expect(readonly.fill).not.toHaveBeenCalled();
    });

    it('re-asks with the candidates listed when several remain, then acts on the unique answer', async () => {
        const a = makeEl();
        const b = makeEl();
        const second = makeEl();
        resolveElement.mockImplementation((_p, d) => (d.name === 'Second' ? second : makeMulti([a, b])));
        generateAIResponse
            .mockResolvedValueOnce(fillOn(ROLE_ONLY))
            .mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Second' }));

        await expect(run(page)).resolves.toBeUndefined();

        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        const reask = JSON.stringify(generateAIResponse.mock.calls[1][1]);
        expect(reask).toMatch(/matched 2 elements/);
        expect(reask).toMatch(/1\./);
        expect(reask).toMatch(/2\./);
        expect(second.fill).toHaveBeenCalledTimes(1);
        expect(a.fill).not.toHaveBeenCalled();
    });

    it('offers healing a relocate when still ambiguous, and acts on the relocated target', async () => {
        const target = makeEl();
        resolveElement.mockReturnValue(makeMulti([makeEl(), makeEl()]));
        generateAIResponse
            .mockResolvedValueOnce(fillOn(ROLE_ONLY))
            .mockResolvedValueOnce(fillOn(ROLE_ONLY));
        healSpy.mockResolvedValue({ action: 'relocate', descriptor: { role: 'textbox', name: 'Email' }, locator: target });

        await expect(run(page)).resolves.toBeUndefined();

        expect(healSpy).toHaveBeenCalledTimes(1);
        expect(target.fill).toHaveBeenCalledTimes(1);
    });

    it('raises ELEMENT_AMBIGUOUS, never a raw strict-mode RUNTIME_ERROR, when nothing resolves it', async () => {
        const multi = makeMulti([makeEl(), makeEl()]);
        resolveElement.mockReturnValue(multi);
        generateAIResponse.mockResolvedValue(fillOn(ROLE_ONLY));

        const err = await run(page).catch((e) => e);

        expect(err.code).toBe('ELEMENT_AMBIGUOUS');
        expect(err.message).not.toMatch(/strict mode/i);
        expect(healSpy).toHaveBeenCalledTimes(1);
        expect(multi.fill).not.toHaveBeenCalled();
    });

    it('wraps a strict-mode violation that surfaces at act time as ELEMENT_AMBIGUOUS', async () => {
        const racy = makeEl();
        racy.fill = vi.fn().mockRejectedValue(new Error(STRICT));
        resolveElement.mockReturnValue(racy);
        generateAIResponse.mockResolvedValueOnce(fillOn(ROLE_ONLY));

        const err = await run(page).catch((e) => e);

        expect(err.code).toBe('ELEMENT_AMBIGUOUS');
    });
});

describe('Operations: inert or hidden single target', () => {
    let page;
    let healSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        page = makePage();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });

    afterEach(() => {
        healSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });

    for (const [label, opts] of [
        ['hidden', { visible: false }],
        ['disabled', { enabled: false }],
        ['read-only', { editable: false }],
        ['inert', { inert: true }],
    ]) {
        it(`never fills a ${label} target: goes to healing and fails`, async () => {
            const el = makeEl(opts);
            resolveElement.mockReturnValue(el);
            generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));

            const err = await run(page).catch((e) => e);

            expect(err).toBeInstanceOf(Error);
            expect(el.fill).not.toHaveBeenCalled();
            expect(healSpy).toHaveBeenCalledTimes(1);
        });
    }

    it('fills after healing relocates off a hidden target', async () => {
        const target = makeEl();
        resolveElement.mockReturnValue(makeEl({ visible: false }));
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));
        healSpy.mockResolvedValue({ action: 'relocate', descriptor: { role: 'textbox', name: 'Email 2' }, locator: target });

        await expect(run(page)).resolves.toBeUndefined();

        expect(target.fill).toHaveBeenCalledTimes(1);
    });

    it('does not require editable for a click', async () => {
        const el = makeEl({ editable: false });
        resolveElement.mockReturnValue(el);
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify({ elements: [{ role: 'button', name: 'Go' }], type: 'click' })));

        await run(page, { ...TASK, instructions: [{ name: 'click', prompt: 'click go' }] });

        expect(el.click).toHaveBeenCalledTimes(1);
        expect(healSpy).not.toHaveBeenCalled();
    });
});

describe('Operations: exact accessible name wins over substring matches', () => {
    let page;
    let healSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        page = makePage();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });

    afterEach(() => {
        healSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });

    const CONTINUE = { role: 'button', name: 'Continue' };
    const clickTask = { url: 'https://example.com/', instructions: [{ name: 'click', prompt: 'click Continue' }] };
    const clickOn = (d) => aiResp(JSON.stringify({ elements: [d], type: 'click' }));

    it('clicks the exact "Continue" button, not Continue with phone/Google/Apple', async () => {
        const [phone, google, apple, plain] = [makeEl(), makeEl(), makeEl(), makeEl()];
        resolveElement.mockReturnValue(makeMulti([phone, google, apple, plain]));
        page.getByRole = vi.fn((role, opts) => (opts?.exact ? plain : makeMulti([phone, google, apple, plain])));
        generateAIResponse.mockResolvedValueOnce(clickOn(CONTINUE));

        await new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' }).executeTask(clickTask);

        expect(page.getByRole).toHaveBeenCalledWith('button', { name: 'Continue', exact: true });
        expect(plain.click).toHaveBeenCalledTimes(1);
        for (const other of [phone, google, apple]) expect(other.click).not.toHaveBeenCalled();
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
    });

    it('falls back to substring matching when nothing matches exactly', async () => {
        const [a, b] = [makeEl({ visible: false }), makeEl()];
        resolveElement.mockReturnValue(makeMulti([a, b]));
        page.getByRole = vi.fn(() => ({ count: vi.fn().mockResolvedValue(0) }));
        generateAIResponse.mockResolvedValueOnce(clickOn(CONTINUE));

        await new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' }).executeTask(clickTask);

        expect(b.click).toHaveBeenCalledTimes(1);
        expect(a.click).not.toHaveBeenCalled();
    });
});

describe('Operations: visibility guard covers --mode dom', () => {
    it('never clicks a hidden decoy resolved by xpath; goes to healing', async () => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        const healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
        const decoy = makeEl({ visible: false });
        const page = makePage();
        page.locator = vi.fn().mockReturnValue(decoy);
        selectMode.mockReturnValue({ mode: 'dom', reason: 'forced' });
        const ops = new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'dom' });
        ops.domSimplifier = {
            xpaths: { 5: '//form[2]/button' },
            simplify: vi.fn().mockResolvedValue({}),
            injectAttributes: vi.fn().mockResolvedValue(undefined),
            extractPseudoButtons: vi.fn().mockResolvedValue([]),
            stringifySimplifiedDom: vi.fn().mockReturnValue('[5] button Go'),
            appendPseudoButtonsToSnapshot: vi.fn().mockImplementation((c) => c),
        };
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify({ elements: [{ x: 5 }], type: 'click' })));

        const err = await ops.executeTask({ url: 'https://example.com/', instructions: [{ name: 'click', prompt: 'click Go' }] }).catch((e) => e);

        expect(err).toBeInstanceOf(Error);
        expect(decoy.click).not.toHaveBeenCalled();
        expect(healSpy).toHaveBeenCalledTimes(1);
        selectMode.mockReturnValue({ mode: 'aria', reason: 'test' });
        healSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });
});

describe('Operations: the gate also guards the retry after a heal', () => {
    let page;
    let healSpy;
    let upsert;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        page = makePage();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal');
        upsert = vi.spyOn(augmentationEngine, 'upsertRule').mockResolvedValue(undefined);
    });

    afterEach(() => {
        healSpy.mockRestore();
        upsert.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });

    const removalRule = { id: 'remove-overlay', urlPattern: 'example\\.com', domMutations: { remove: ['.overlay'] } };

    it('never fills an inert single match after a removal heal, and persists no rule', async () => {
        const el = makeEl({ inert: true });
        resolveElement.mockReturnValue(el);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));
        healSpy.mockResolvedValue(removalRule);

        const err = await run(page).catch((e) => e);

        expect(err).toBeInstanceOf(Error);
        expect(healSpy).toHaveBeenCalledTimes(1);
        expect(el.fill).not.toHaveBeenCalled();
        expect(upsert).not.toHaveBeenCalled();
    });

    it('fills after a removal heal that really made the target usable, then persists the rule', async () => {
        const el = makeEl({ visible: false });
        resolveElement.mockReturnValue(el);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));
        healSpy.mockImplementation(async () => { el.isVisible.mockResolvedValue(true); return removalRule; });

        await expect(run(page)).resolves.toBeUndefined();

        expect(el.fill).toHaveBeenCalledTimes(1);
        expect(upsert).toHaveBeenCalledWith(removalRule);
    });

    it('commits the learning only after the retry succeeded', async () => {
        const commit = vi.spyOn(HealingService.prototype, 'commit').mockResolvedValue(undefined);
        const bad = makeEl({ inert: true });
        resolveElement.mockReturnValue(bad);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));
        healSpy.mockResolvedValue(removalRule);
        await run(makePage()).catch(() => {});
        expect(commit).not.toHaveBeenCalled(); // retry failed the gate

        const good = makeEl({ visible: false });
        resolveElement.mockReturnValue(good);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));
        healSpy.mockImplementation(async () => { good.isVisible.mockResolvedValue(true); return removalRule; });
        await run(makePage());
        expect(commit).toHaveBeenCalledWith(removalRule);
        commit.mockRestore();
    });

    it('never fills a read-only relocated target', async () => {
        const stale = makeEl({ visible: false });
        const ro = makeEl({ editable: false });
        resolveElement.mockReturnValue(stale);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));
        healSpy.mockResolvedValue({ action: 'relocate', descriptor: { role: 'textbox', name: 'Other' }, locator: ro });

        const err = await run(page).catch((e) => e);

        expect(err).toBeInstanceOf(Error);
        expect(ro.fill).not.toHaveBeenCalled();
    });
});

describe('Operations: key-driven widget (focusable, not editable)', () => {
    let page;
    let healSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        page = makePage();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });

    afterEach(() => {
        healSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });

    const NOT_INPUT = () => Promise.reject(new Error('Element is not an <input>, <textarea>, <select> or [contenteditable]'));
    const widget = (opts) => {
        const w = makeEl(opts);
        w.isEditable = vi.fn(NOT_INPUT);
        return w;
    };
    const typeOn = (d) => aiResp(JSON.stringify({ elements: [d], type: 'type', value: 'abc' }));
    const typeTask = { url: 'https://example.com/', instructions: [{ name: 'type', prompt: 'type abc into the widget' }] };

    it('types into a single <div tabindex=0> widget', async () => {
        const w = widget();
        resolveElement.mockReturnValue(w);
        generateAIResponse.mockResolvedValueOnce(typeOn({ role: 'application', name: 'Pad' }));

        await expect(run(page, typeTask)).resolves.toBeUndefined();

        expect(w.type).toHaveBeenCalledTimes(1);
        expect(w.isEditable).not.toHaveBeenCalled();
    });

    it('ambiguous key-driven widgets narrow to the usable one without throwing', async () => {
        const [hidden, usable] = [widget({ visible: false }), widget()];
        resolveElement.mockReturnValue(makeMulti([hidden, usable]));
        generateAIResponse.mockResolvedValueOnce(typeOn({ role: 'application' }));

        await expect(run(page, typeTask)).resolves.toBeUndefined();

        expect(usable.type).toHaveBeenCalledTimes(1);
        expect(hidden.type).not.toHaveBeenCalled();
    });

    it('ambiguous widgets all unusable reach the re-ask and ELEMENT_AMBIGUOUS, not a raw error', async () => {
        const [a, b] = [widget({ visible: false }), widget({ visible: false })];
        resolveElement.mockReturnValue(makeMulti([a, b]));
        generateAIResponse.mockResolvedValue(typeOn({ role: 'application' }));

        const err = await run(page, typeTask).catch((e) => e);

        expect(err.code).toBe('ELEMENT_AMBIGUOUS');
        expect(healSpy).toHaveBeenCalledTimes(1);
    });
});

describe('Operations: one heal budget per instruction', () => {
    let page;
    let healSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        page = makePage();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });

    afterEach(() => {
        healSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
        delete process.env.IBR_HEAL_BUDGET;
    });

    it('a spent budget means the healer is not called and the step fails', async () => {
        process.env.IBR_HEAL_BUDGET = '0';
        const el = makeEl({ visible: false });
        resolveElement.mockReturnValue(el);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Email' }));

        const err = await run(page).catch((e) => e);

        expect(err).toBeInstanceOf(Error);
        expect(healSpy).not.toHaveBeenCalled();
        expect(el.fill).not.toHaveBeenCalled();
    });

    it('the budget resets for the next instruction', async () => {
        process.env.IBR_HEAL_BUDGET = '1';
        const [a, b] = [makeEl({ visible: false }), makeEl({ visible: false })];
        resolveElement.mockReturnValueOnce(a).mockReturnValue(b);
        generateAIResponse.mockResolvedValue(fillOn({ role: 'textbox', name: 'Email' }));
        let healed = 0;
        healSpy.mockImplementation(async () => {
            (healed++ === 0 ? a : b).isVisible.mockResolvedValue(true);
            return { id: 'r', urlPattern: '.', domMutations: { remove: ['#x'] } };
        });
        const upsert = vi.spyOn(augmentationEngine, 'upsertRule').mockResolvedValue(undefined);
        const two = { url: 'https://example.com/', instructions: [
            { name: 'fill', prompt: 'enter hello in the field' },
            { name: 'fill', prompt: 'enter hello again in the field' },
        ] };

        await run(page, two);

        expect(healSpy).toHaveBeenCalledTimes(2); // one per instruction, budget 1 each
        expect(a.fill).toHaveBeenCalledTimes(1);
        expect(b.fill).toHaveBeenCalledTimes(1);
        upsert.mockRestore();
    });
});

describe('Operations: narrowing an ambiguous target is reported', () => {
    let healSpy;
    let relocatedSpy;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
        relocatedSpy = vi.spyOn(streamer, 'elementRelocated');
    });

    afterEach(() => {
        healSpy.mockRestore();
        relocatedSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });

    it('emits element.relocated via narrowing once the action succeeds', async () => {
        const [hidden, good] = [makeEl({ visible: false }), makeEl()];
        resolveElement.mockReturnValue(makeMulti([hidden, good]));
        generateAIResponse.mockResolvedValueOnce(fillOn(ROLE_ONLY));

        await run(makePage());

        expect(good.fill).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).toHaveBeenCalledTimes(1);
        expect(relocatedSpy).toHaveBeenCalledWith(expect.objectContaining({ via: 'narrowing', from: JSON.stringify(ROLE_ONLY) }));
    });

    it('does not emit it when the action on the narrowed target fails', async () => {
        const [hidden, good] = [makeEl({ visible: false }), makeEl()];
        good.fill.mockRejectedValue(new Error('detached'));
        resolveElement.mockReturnValue(makeMulti([hidden, good]));
        generateAIResponse.mockResolvedValueOnce(fillOn(ROLE_ONLY));

        await run(makePage()).catch(() => {});

        expect(relocatedSpy).not.toHaveBeenCalled();
    });
});

describe('Operations: a fill the page swallowed is a failure', () => {
    let healSpy;
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '50';
        generateAIResponse.mockReset();
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });
    afterEach(() => {
        healSpy.mockRestore();
        delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
    });

    const fillWith = (echo, value = 'hello world') => {
        const el = makeEl();
        el.inputValue = vi.fn().mockResolvedValueOnce('').mockResolvedValue(echo); // before the fill, then after
        resolveElement.mockReturnValue(el);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Q' }, value));
        return el;
    };

    it('an empty field after fill enters healing and fails, without echoing either value', async () => {
        fillWith('');
        const err = await run(makePage()).catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(healSpy).toHaveBeenCalledTimes(1);
        expect(err.message).not.toContain('hello world');
        expect(err.message).toMatch(/fill did not take/);
    });

    it('a matching field passes', async () => {
        fillWith('hello world');
        await expect(run(makePage())).resolves.toBeUndefined();
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('a masked echo (same digits, new separators) passes; a truncated one fails', async () => {
        fillWith('(555) 123-4567', '5551234567');
        await expect(run(makePage())).resolves.toBeUndefined();
        generateAIResponse.mockReset();
        fillWith('hello wo', 'hello world');
        await expect(run(makePage())).rejects.toThrow(/fill did not take/);
    });

    it('the value before the fill counts: unchanged and different fails', async () => {
        const el = makeEl();
        el.inputValue = vi.fn().mockResolvedValueOnce('old text').mockResolvedValueOnce('old text');
        resolveElement.mockReturnValue(el);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Q' }, 'new text'));
        await expect(run(makePage())).rejects.toThrow(/fill did not take/);
    });

    it('a field that is not an input (no value to read) is not judged', async () => {
        const el = makeEl();
        el.inputValue = vi.fn().mockRejectedValue(new Error('Node is not an <input>'));
        resolveElement.mockReturnValue(el);
        generateAIResponse.mockResolvedValueOnce(fillOn({ role: 'textbox', name: 'Q' }));
        await expect(run(makePage())).resolves.toBeUndefined();
    });

    it('a cut-short secret is registered for redaction even though the fill then fails', async () => {
        process.env.IBR_SECRET_PW = 'S3cretValue!x';
        try {
            const el = fillWith('S3cretVal', '{{secret:PW}}'); // the page cut it short
            const ops = new Operations({ aiProvider: { modelInstance: {} }, page: makePage() }, { mode: 'aria', secretEnv: true });
            ops.secretEnv = true;
            const register = vi.spyOn(ops.secretScope, 'register');
            const err = await ops.executeTask({ url: 'https://example.com/', instructions: [{ name: 'fill', prompt: 'enter {{secret:PW}} in the field' }] }).catch((e) => e);
            expect(err).toBeInstanceOf(Error);
            expect(err.message).toMatch(/fill did not take/);
            expect(register).toHaveBeenCalledWith('PW', 'S3cretVal');
            expect(String(err.message)).not.toContain('S3cretValue');
            expect(el.fill).toHaveBeenCalledTimes(1);
        } finally {
            delete process.env.IBR_SECRET_PW;
        }
    });

    it('a secret fill that did not take fails without leaking the secret', async () => {
        process.env.IBR_SECRET_PW = 'S3cretValue!x';
        try {
            const el = fillWith('', '{{secret:PW}}');
            const ops = new Operations({ aiProvider: { modelInstance: {} }, page: makePage() }, { mode: 'aria', secretEnv: true });
            ops.secretEnv = true;
            const err = await ops.executeTask({ url: 'https://example.com/', instructions: [{ name: 'fill', prompt: 'enter {{secret:PW}} in the field' }] }).catch((e) => e);
            expect(err).toBeInstanceOf(Error);
            expect(String(err.message)).not.toContain('S3cretValue');
            expect(String(err.message)).toMatch(/fill did not take/);
            expect(el.fill).toHaveBeenCalledTimes(1);
        } finally {
            delete process.env.IBR_SECRET_PW;
        }
    });
});
