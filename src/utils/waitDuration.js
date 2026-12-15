const UNIT_MS = [
    [/^(?:ms|msecs?|milliseconds?)$/i, 1],
    [/^(?:minutes?|mins?)$/i, 60_000],
    [/^(?:seconds?|secs?|s)$/i, 1000],
];

/**
 * Duration of a timed wait prompt, in ms, or null when the prompt is a
 * condition. A prompt starting with a number is timed: "5", "for 5 sec.",
 * "500ms", "1 minute", "2.5 seconds". A bare number means seconds.
 * @param {string} prompt
 * @returns {number|null}
 */
export function parseWaitDuration(prompt) {
    const m = /^(?:for\s+)?(\d+(?:\.\d+)?)\s*([a-z]+)?\.?(?:\s|$)/i.exec(String(prompt ?? '').trim());
    if (!m) return null;
    const amount = Number(m[1]);
    const unit = m[2] ? UNIT_MS.find(([re]) => re.test(m[2])) : null;
    return Math.round(amount * (unit ? unit[1] : 1000));
}

/**
 * A step planned as `click` whose prompt is really a wait ("wait for the
 * results page to load", "wait 3 seconds"). Returns the wait prompt (the
 * duration for a timed wait, else the whole phrase as the condition) or null.
 * @param {string} prompt
 * @returns {string|null}
 */
export function waitPromptOf(prompt) {
    const m = /^\s*wait\s+(?:(?:for|until|till|while)\s+)?(\S[\s\S]*)$/i.exec(String(prompt ?? ''));
    if (!m) return null;
    const rest = m[1].trim();
    if (!rest) return null;
    return /^\d/.test(rest) ? rest : String(prompt).trim();
}
