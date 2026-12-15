/**
 * Whether a field kept what was filled into it. Judged on the value read back
 * AFTER the fill, with the one read BEFORE it for context:
 *  - empty after (for a non-empty value) fails;
 *  - unchanged from before while differing from the target fails;
 *  - equal to the target (NFC, so a decomposed "café" matches) passes;
 *  - otherwise, a mask that only inserted, removed or reordered separators
 *    (a phone mask, "2026-12-15" -> "12/15/2026") passes when both hold the
 *    same letters and digits. A value with none can only pass by equality, and
 *    a truncated or extended value does not pass.
 * This cannot tell that the right value went into the WRONG field.
 */
export function fillTook(before, after, wanted) {
    const nfc = (x) => String(x ?? '').normalize('NFC');
    const a = nfc(after);
    const w = nfc(wanted);
    if (w === '') return true;
    if (a === '') return false;
    if (a === w) return true;
    if (typeof before === 'string' && nfc(before) === a) return false;
    const chars = (x) => [...x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')].sort().join('');
    const cw = chars(w);
    return cw !== '' && cw === chars(a);
}
