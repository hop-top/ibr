import { boundedCheck } from './boundedCheck.js';
import { readMsEnv } from './envMs.js';

/** Action types that need a visible, enabled target; fill also editable. */
const EDITABLE_TYPES = new Set(['fill']);
/** Candidates listed to the model; usable ones past it are still found. */
const MAX_CANDIDATES = 20;
/** Upper bound of candidates probed for usability. */
const MAX_SCAN = 100;
const POLL_MS = 250;
/** Hard states (inert subtree, read-only fill) fail after this long. */
export const HARD_STATE_TIMEOUT_MS = 3000;

/**
 * Budget for a visible/enabled target to become actionable: the normal
 * action budget (BROWSER_TIMEOUT, 30 s default), overridable with
 * IBR_ACTIONABLE_TIMEOUT_MS (0 = check once).
 */
export function actionableTimeoutMs() {
    const def = readMsEnv('BROWSER_TIMEOUT', 30000, { allowZero: false });
    return readMsEnv('IBR_ACTIONABLE_TIMEOUT_MS', def);
}

/** Run one check; a non-timeout error means the state is unknown (undefined). */
async function probe(check) {
    try {
        return await boundedCheck(check);
    } catch {
        return undefined;
    }
}

/**
 * Bounded actionability probe of ONE element: visible, enabled, not inside
 * an [inert] subtree or outside an open modal, and editable for fill. A check the locator does not
 * offer, or that errors (other than timing out), is skipped as unknown;
 * this never throws.
 * `hard` marks states that waiting rarely changes (inert, read-only fill).
 * @returns {Promise<{ok: boolean, hard: boolean, reasons: string[]}>}
 */
export async function actionableState(locator, actionType) {
    const reasons = [];
    let hard = false;
    if (typeof locator.count === 'function') {
        const n = await probe((o) => locator.count(o));
        if (n === 0) return { ok: false, hard: false, reasons: ['detached'] };
    }
    // A key press goes to the focused element: it needs the element attached
    // (and not inert / behind a modal, below), not visible or enabled.
    const pointer = actionType !== 'press';
    const visible = pointer && typeof locator.isVisible === 'function' ? await probe((o) => locator.isVisible(o)) : undefined;
    if (visible === false) reasons.push('not visible');
    const enabled = pointer && typeof locator.isEnabled === 'function' ? await probe((o) => locator.isEnabled(o)) : undefined;
    if (enabled === false) reasons.push('disabled');
    if (EDITABLE_TYPES.has(actionType) && typeof locator.isEditable === 'function') {
        const editable = await probe((o) => locator.isEditable(o));
        if (editable === false) {
            reasons.push('not editable');
            // Enabled yet not editable: read-only, which waiting won't fix.
            if (enabled === true) hard = true;
        }
    }
    if (typeof locator.evaluate === 'function'
        && await probe((o) => locator.evaluate((el) => !!el.closest('[inert]'), undefined, o)) === true) {
        reasons.push('inert');
        hard = true;
    }
    // An open modal (<dialog>.showModal(), fullscreen) makes everything
    // outside it unreachable; the page does not mark that as [inert].
    if (typeof locator.evaluate === 'function'
        && await probe((o) => locator.evaluate((el) => {
            let modals = [];
            try { modals = [...document.querySelectorAll(':modal')]; } catch { return false; }
            if (!modals.length) return false;
            // contains() stops at a shadow root: climb through the hosts.
            const inside = (modal) => {
                for (let n = el; n; ) {
                    if (modal.contains(n)) return true;
                    const root = n.getRootNode();
                    n = root instanceof ShadowRoot ? root.host : null;
                }
                return false;
            };
            return !modals.some(inside);
        }, undefined, o)) === true) {
        reasons.push('outside the open modal');
        hard = true;
    }
    return { ok: reasons.length === 0, hard, reasons };
}

/**
 * Wait for one element to become actionable. Hard states fail after
 * HARD_STATE_TIMEOUT_MS; visible/enabled/editable wait up to the action
 * budget so slow pages behave as under Playwright's own auto-wait.
 * @throws {Error} name 'TargetNotActionable' on timeout
 */
export async function waitActionable(locator, actionType) {
    const budget = actionableTimeoutMs();
    const hardLimit = Math.min(HARD_STATE_TIMEOUT_MS, budget);
    const start = Date.now();
    let state = await actionableState(locator, actionType);
    for (;;) {
        if (state.ok) return;
        const elapsed = Date.now() - start;
        if (elapsed >= budget || (state.hard && elapsed >= hardLimit)) break;
        const limit = state.hard ? hardLimit : budget;
        await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(1, limit - elapsed))));
        state = await actionableState(locator, actionType);
    }
    const err = new Error(`target is not actionable (${state.reasons.join(', ')})`);
    err.name = 'TargetNotActionable';
    throw err;
}

/**
 * Candidate states of a multi-match locator: the first `limit` (default
 * MAX_CANDIDATES) candidates, each probed.
 */
export async function candidateStates(locator, count, actionType, limit = MAX_CANDIDATES) {
    const out = [];
    for (let i = 0; i < Math.min(count, limit); i++) {
        const cand = locator.nth(i);
        out.push({ index: i, locator: cand, ...(await actionableState(cand, actionType)) });
    }
    return out;
}

/** The single actionable candidate (scans up to MAX_SCAN), or null when none or several. */
export async function narrowToActionable(locator, count, actionType) {
    const ok = (await candidateStates(locator, count, actionType, MAX_SCAN)).filter((c) => c.ok);
    return ok.length === 1 ? ok[0].locator : null;
}

/** First actionable candidate (visibility-filtered replacement for .first()). */
export async function firstActionable(locator, count, actionType) {
    const max = Math.min(count, MAX_SCAN);
    for (let i = 0; i < max; i++) {
        const cand = locator.nth(i);
        if ((await actionableState(cand, actionType)).ok) return cand;
    }
    return null;
}

/**
 * Short, value-free description of candidates for a re-ask note. Lists the
 * first MAX_CANDIDATES plus any usable ones found beyond them (up to
 * MAX_SCAN probed), and says how many were left out.
 */
export async function describeCandidates(locator, count, actionType) {
    const all = await candidateStates(locator, count, actionType, MAX_SCAN);
    const head = all.slice(0, MAX_CANDIDATES);
    const extraUsable = all.slice(MAX_CANDIDATES).filter((c) => c.ok).slice(0, 5);
    const states = [...head, ...extraUsable];
    const lines = [];
    for (const c of states) {
        let info = {};
        try {
            info = await boundedCheck((o) => c.locator.evaluate((el) => ({
                tag: el.tagName.toLowerCase(),
                type: el.getAttribute('type'),
                id: el.id || null,
                name: el.getAttribute('name'),
                label: el.getAttribute('aria-label'),
                placeholder: el.getAttribute('placeholder'),
                text: /^(input|textarea|select)$/i.test(el.tagName) ? '' : (el.innerText || '').trim().slice(0, 60),
            }), undefined, o)) || {};
        } catch { info = {}; }
        const attrs = Object.entries(info).filter(([, v]) => v).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
        lines.push(`${c.index + 1}. ${attrs || 'element'} [${c.ok ? 'usable' : c.reasons.join(', ')}]`);
    }
    const omitted = count - states.length;
    if (omitted > 0) lines.push(`(${omitted} more matches not listed)`);
    return lines.join('\n');
}

/**
 * Among several matches of a role+name descriptor, prefer those whose
 * accessible name equals the requested one exactly; substring matching
 * (Playwright's default) only applies when nothing matches exactly.
 * Returns the exact locator, or null to keep the substring locator.
 */
export async function exactNameLocator(page, descriptor) {
    if (!descriptor?.role || !descriptor?.name || typeof page?.getByRole !== 'function') return null;
    try {
        const exact = page.getByRole(descriptor.role, { name: descriptor.name, exact: true });
        return (await exact.count()) > 0 ? exact : null;
    } catch {
        return null;
    }
}
