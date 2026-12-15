/**
 * actionable.js: the wait budget, hard states, unknown states, candidates.
 * Fake locators and timers; no browser.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/utils/logger.js');

import {
    actionableState, waitActionable, actionableTimeoutMs, HARD_STATE_TIMEOUT_MS,
    narrowToActionable, describeCandidates, candidateStates,
} from '../../src/utils/actionable.js';
import { readMsEnv } from '../../src/utils/envMs.js';

/** Locator whose state is read from a mutable `s` bag. */
function loc(s = {}) {
    const l = {
        s: { visible: true, enabled: true, editable: true, inert: false, count: 1, ...s },
        count: vi.fn(async () => l.s.count),
        isVisible: vi.fn(async () => l.s.visible),
        isEnabled: vi.fn(async () => l.s.enabled),
        isEditable: vi.fn(async () => {
            if (l.s.editableThrows) throw new Error('Error: Element is not an <input>, <textarea>, <select> or [contenteditable]');
            return l.s.editable;
        }),
        evaluate: vi.fn(async (fn) => {
            const src = fn.toString();
            if (src.includes(':modal')) return !!l.s.outsideModal;
            return src.includes('inert') ? l.s.inert : { tag: 'div' };
        }),
    };
    return l;
}

const settle = async (p, ms) => {
    let out; let err;
    p.then((v) => { out = v; }, (e) => { err = e; });
    await vi.advanceTimersByTimeAsync(ms);
    return { out, err, done: out !== undefined || err !== undefined };
};

describe('waitActionable budget', () => {
    beforeEach(() => { vi.useFakeTimers(); delete process.env.IBR_ACTIONABLE_TIMEOUT_MS; process.env.BROWSER_TIMEOUT = '30000'; });
    afterEach(() => { vi.useRealTimers(); process.env.BROWSER_TIMEOUT = '5000'; });

    it('a button that enables at 5s is acted on (not failed at 3s)', async () => {
        const b = loc({ enabled: false });
        setTimeout(() => { b.s.enabled = true; }, 5000);
        const p = waitActionable(b, 'click');
        const r = await settle(p.then(() => 'ok'), 6000);
        expect(r.err).toBeUndefined();
        expect(r.out).toBe('ok');
    });

    it('a target that never enables fails at the action budget, not before', async () => {
        const b = loc({ enabled: false });
        const p = waitActionable(b, 'click');
        const at10 = await settle(p.catch((e) => e), 10_000);
        expect(at10.done).toBe(false);
        const end = await settle(Promise.resolve(), 21_000);
        void end;
        const err = await p.catch((e) => e);
        expect(err.name).toBe('TargetNotActionable');
        expect(err.message).toMatch(/disabled/);
    });

    it('an inert target fails fast (~3s) even with a 30s budget', async () => {
        const b = loc({ inert: true });
        const r = await settle(waitActionable(b, 'click').catch((e) => e), HARD_STATE_TIMEOUT_MS + 600);
        expect(r.out?.name).toBe('TargetNotActionable');
        expect(r.out.message).toMatch(/inert/);
    });

    it('a read-only field fails fast for fill', async () => {
        const b = loc({ editable: false });
        const r = await settle(waitActionable(b, 'fill').catch((e) => e), HARD_STATE_TIMEOUT_MS + 600);
        expect(r.out?.name).toBe('TargetNotActionable');
        expect(r.out.message).toMatch(/not editable/);
    });

    it('a disabled field (not editable because disabled) keeps waiting for fill', async () => {
        const b = loc({ enabled: false, editable: false });
        setTimeout(() => { b.s.enabled = true; b.s.editable = true; }, 5000);
        const r = await settle(waitActionable(b, 'fill').then(() => 'ok'), 6000);
        expect(r.out).toBe('ok');
    });
});

describe('press', () => {
    it('needs the element attached, not visible or enabled', async () => {
        expect(await actionableState(loc({ visible: false, enabled: false }), 'press')).toMatchObject({ ok: true });
        expect(await actionableState(loc({ visible: false }), 'click')).toMatchObject({ ok: false });
    });

    it('still fails for a detached, inert or modal-blocked element', async () => {
        expect(await actionableState(loc({ count: 0 }), 'press')).toMatchObject({ ok: false, reasons: ['detached'] });
        expect(await actionableState(loc({ inert: true }), 'press')).toMatchObject({ ok: false, hard: true });
        expect(await actionableState(loc({ outsideModal: true }), 'press')).toMatchObject({ ok: false, hard: true });
    });
});

describe('open modal', () => {
    it('a target outside an open modal is a hard "not actionable" state', async () => {
        const behind = loc({ outsideModal: true });
        expect(await actionableState(behind, 'fill')).toMatchObject({ ok: false, hard: true, reasons: ['outside the open modal'] });
        expect(await actionableState(loc(), 'fill')).toMatchObject({ ok: true });
    });
});

describe('actionableState never throws', () => {
    it('type on a focusable non-editable element (isEditable throws) is usable', async () => {
        const widget = loc({ editableThrows: true });
        const st = await actionableState(widget, 'type');
        expect(st).toMatchObject({ ok: true, reasons: [] });
        expect(widget.isEditable).not.toHaveBeenCalled();
    });

    it('fill: a throwing editable check is unknown, not a failure and not an exception', async () => {
        const widget = loc({ editableThrows: true });
        await expect(actionableState(widget, 'fill')).resolves.toMatchObject({ ok: true });
    });

    it('any non-timeout error from a check is treated as unknown', async () => {
        const w = loc();
        w.isVisible = vi.fn(async () => { throw new Error('boom'); });
        w.evaluate = vi.fn(async () => { throw new Error('boom'); });
        await expect(actionableState(w, 'click')).resolves.toMatchObject({ ok: true });
    });
});

describe('detached element', () => {
    it('is labelled "detached" after one cheap probe, not by three timed-out checks', async () => {
        vi.useFakeTimers();
        try {
            const gone = loc({ count: 0 });
            gone.isEnabled = vi.fn(() => new Promise(() => {}));
            const r = await settle(actionableState(gone, 'click'), 50);
            expect(r.out).toMatchObject({ ok: false, reasons: ['detached'] });
            expect(gone.isEnabled).not.toHaveBeenCalled();
        } finally { vi.useRealTimers(); }
    });
});

describe('candidates beyond the shown cap', () => {
    const many = (n, usableAt) => {
        const els = Array.from({ length: n }, (_, i) => loc({ visible: usableAt.includes(i) }));
        return { els, multi: { nth: (i) => els[i], count: async () => n } };
    };

    it('narrowToActionable finds the single usable candidate past index 20', async () => {
        const { multi } = many(40, [33]);
        const one = await narrowToActionable(multi, 40, 'click');
        expect(one).not.toBeNull();
    });

    it('lists at most 20 candidates but still surfaces a usable one beyond them', async () => {
        const { multi } = many(40, [33]);
        const text = await describeCandidates(multi, 40, 'click');
        const lines = text.split('\n');
        expect(lines.some((l) => l.startsWith('34. ') && l.includes('[usable]'))).toBe(true);
        expect(lines.filter((l) => /^\d+\. /.test(l)).length).toBe(21);
        expect(text).toMatch(/19 more matches not listed/);
    });

    it('candidateStates still honours an explicit limit', async () => {
        const { multi } = many(40, []);
        expect((await candidateStates(multi, 40, 'click')).length).toBe(20);
    });
});

describe('env parsing', () => {
    it('rejects negatives and junk, treats 0 explicitly', () => {
        expect(readMsEnv('X', 7, { env: {} })).toBe(7);
        expect(readMsEnv('X', 7, { env: { X: '-5' } })).toBe(7);
        expect(readMsEnv('X', 7, { env: { X: 'abc' } })).toBe(7);
        expect(readMsEnv('X', 7, { env: { X: '' } })).toBe(7);
        expect(readMsEnv('X', 7, { env: { X: '0' } })).toBe(0);
        expect(readMsEnv('X', 7, { env: { X: '0' }, allowZero: false })).toBe(7);
        expect(readMsEnv('X', 7, { env: { X: '250' } })).toBe(250);
    });

    it('the action budget follows BROWSER_TIMEOUT unless overridden', () => {
        const prev = { b: process.env.BROWSER_TIMEOUT, a: process.env.IBR_ACTIONABLE_TIMEOUT_MS };
        try {
            delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
            delete process.env.BROWSER_TIMEOUT;
            expect(actionableTimeoutMs()).toBe(30000);
            process.env.BROWSER_TIMEOUT = '12000';
            expect(actionableTimeoutMs()).toBe(12000);
            process.env.IBR_ACTIONABLE_TIMEOUT_MS = '0';
            expect(actionableTimeoutMs()).toBe(0);
            process.env.IBR_ACTIONABLE_TIMEOUT_MS = '-1';
            expect(actionableTimeoutMs()).toBe(12000);
        } finally {
            for (const [k, v] of [['BROWSER_TIMEOUT', prev.b], ['IBR_ACTIONABLE_TIMEOUT_MS', prev.a]]) {
                if (v === undefined) delete process.env[k]; else process.env[k] = v;
            }
        }
    });
});
