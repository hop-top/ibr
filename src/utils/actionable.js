import { boundedCheck } from '../services/HealingService.js';

/** Action types that need a visible, enabled target; fill/type also editable. */
const EDITABLE_TYPES = new Set(['fill', 'type']);
const MAX_CANDIDATES = 20;
const POLL_MS = 250;

/** Default wait for a target to become actionable (env override for tests). */
function actionableTimeoutMs() {
    const v = Number(process.env.IBR_ACTIONABLE_TIMEOUT_MS);
    return Number.isFinite(v) && v >= 0 && process.env.IBR_ACTIONABLE_TIMEOUT_MS !== undefined ? v : 3000;
}

/**
 * Bounded actionability probe of ONE element: visible, enabled, not inside
 * an [inert] subtree, and editable for fill/type. A check the locator does
 * not offer is skipped.
 * @returns {Promise<{ok: boolean, reasons: string[]}>}
 */
export async function actionableState(locator, actionType) {
    const reasons = [];
    if (typeof locator.isVisible === 'function' && !(await boundedCheck((o) => locator.isVisible(o)))) {
        reasons.push('not visible');
    }
    if (typeof locator.isEnabled === 'function' && !(await boundedCheck((o) => locator.isEnabled(o)))) {
        reasons.push('disabled');
    }
    if (EDITABLE_TYPES.has(actionType) && typeof locator.isEditable === 'function'
        && !(await boundedCheck((o) => locator.isEditable(o)))) {
        reasons.push('not editable');
    }
    if (typeof locator.evaluate === 'function'
        && await boundedCheck((o) => locator.evaluate((el) => !!el.closest('[inert]'), undefined, o))) {
        reasons.push('inert');
    }
    return { ok: reasons.length === 0, reasons };
}

/**
 * Wait (bounded) for one element to become actionable.
 * @throws {Error} name 'TargetNotActionable' on timeout
 */
export async function waitActionable(locator, actionType) {
    const deadline = Date.now() + actionableTimeoutMs();
    let state = await actionableState(locator, actionType);
    while (!state.ok && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(1, deadline - Date.now()))));
        state = await actionableState(locator, actionType);
    }
    if (!state.ok) {
        const err = new Error(`target is not actionable (${state.reasons.join(', ')})`);
        err.name = 'TargetNotActionable';
        throw err;
    }
}

/** Candidate states of a multi-match locator (first MAX_CANDIDATES). */
export async function candidateStates(locator, count, actionType) {
    const out = [];
    for (let i = 0; i < Math.min(count, MAX_CANDIDATES); i++) {
        const cand = locator.nth(i);
        out.push({ index: i, locator: cand, ...(await actionableState(cand, actionType)) });
    }
    return out;
}

/** The single actionable candidate, or null when none or several. */
export async function narrowToActionable(locator, count, actionType) {
    const ok = (await candidateStates(locator, count, actionType)).filter((c) => c.ok);
    return ok.length === 1 ? ok[0].locator : null;
}

/** First actionable candidate (visibility-filtered replacement for .first()). */
export async function firstActionable(locator, count, actionType) {
    const ok = (await candidateStates(locator, count, actionType)).find((c) => c.ok);
    return ok ? ok.locator : null;
}

/** Short, value-free description of each candidate for a re-ask note. */
export async function describeCandidates(locator, count, actionType) {
    const states = await candidateStates(locator, count, actionType);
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
