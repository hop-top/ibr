const UNIT_MS = [
    [/^(?:ms|msecs?|milliseconds?)$/i, 1],
    [/^(?:hours?|hrs?|h)$/i, 3_600_000],
    [/^(?:minutes?|mins?|m)$/i, 60_000],
    [/^(?:seconds?|secs?|s)$/i, 1000],
];

/**
 * Duration of a timed wait prompt, in ms, or null when the prompt is a
 * condition. A prompt starting with a number and a known unit (ms, s, m, h
 * and their long forms) or no unit is timed: "5", "for 5 sec.", "500ms",
 * "1 minute", "2.5 seconds". A bare number means seconds. A number followed
 * by any other word ("10 results are shown") is a condition.
 * @param {string} prompt
 * @returns {number|null}
 */
export function parseWaitDuration(prompt) {
    const m = /^(?:for\s+)?(\d+(?:\.\d+)?)\s*([a-z]+)?\.?(?:\s|$)/i.exec(String(prompt ?? '').trim());
    if (!m) return null;
    const amount = Number(m[1]);
    const unit = m[2] ? UNIT_MS.find(([re]) => re.test(m[2])) : null;
    if (m[2] && !unit) return null;
    return Math.round(amount * (unit ? unit[1] : 1000));
}

/**
 * Whether a step planned as `click` reads like a wait: "wait" followed by a
 * duration ("wait 3 seconds") or by for/until/till/while and a condition
 * ("wait for the results page to load"). "Wait list" is not one. Returns the
 * wait prompt (the duration, or the whole phrase as the condition) or null.
 * This only says the prompt is wait-shaped; the caller routes it to a wait
 * only when the model finds nothing to click.
 * @param {string} prompt
 * @returns {string|null}
 */
export function waitPromptOf(prompt) {
    const m = /^\s*wait\s+(\S[\s\S]*)$/i.exec(String(prompt ?? ''));
    if (!m) return null;
    const rest = m[1].trim();
    if (parseWaitDuration(rest) !== null) return rest;
    return /^(?:for|until|till|while)\s+\S/i.test(rest) ? String(prompt).trim() : null;
}
