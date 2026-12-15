/**
 * Read a millisecond setting from the environment. Unset, empty,
 * non-numeric, non-finite or negative values fall back to `def`.
 * `0` is a real value unless `allowZero` is false (then it falls back too).
 * @param {string} name
 * @param {number} def
 * @param {{allowZero?: boolean, env?: object}} [opts]
 * @returns {number}
 */
export function readMsEnv(name, def, { allowZero = true, env = process.env } = {}) {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === '') return def;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0) return def;
    if (v === 0 && !allowZero) return def;
    return v;
}

/**
 * Read a non-negative integer setting from the environment; unset, junk or
 * negative values fall back to `def`, `0` is kept.
 */
export function readIntEnv(name, def, { env = process.env } = {}) {
    const v = readMsEnv(name, def, { env });
    return Number.isInteger(v) ? v : Math.floor(v);
}
