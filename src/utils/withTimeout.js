/**
 * Race `promise` against a timer. Rejects with an Error named
 * 'TimeoutError' (code 'TIMEOUT') after `ms`; the timer never outlives the
 * race. Playwright's page.evaluate() has no timeout of its own, so a busy
 * or wedged page would otherwise block the caller forever.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label  what timed out, for the message
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, label) {
    let timer;
    const expired = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`${label} did not finish within ${ms} ms`);
            err.name = 'TimeoutError';
            err.code = 'TIMEOUT';
            reject(err);
        }, ms);
    });
    return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}
