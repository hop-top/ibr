import { describe, it, expect } from 'vitest';
import { fillTook } from '../../src/utils/fillTook.js';

describe('fillTook(before, after, wanted)', () => {
    it.each([
        ['', 'hello', 'hello', true],
        ['', '', 'hello', false],
        ['old', 'old', 'new', false], // unchanged and different
        ['cba', 'cba', 'abc', false], // same letters but the field did not change
        ['', 'John', 'John Smith', false], // truncated
        ['', '5', '5000', false],
        ['', 'foo', 'foobar@x.com', false],
        ['', '***', 'abc***', false], // non-empty is not enough
        ['', '***', '***', true], // equal, no letters or digits
        ['', '12/15/2026', '2026-12-15', true], // date mask reordering
        ['', '(555) 123-4567', '5551234567', true], // phone mask
        ['', 'cafe\u0301', 'caf\u00e9', true], // NFD vs NFC
        ['', 'caf\u00e9', 'cafe\u0301', true],
        ['x', '', '', true], // nothing to fill
    ])('(%j, %j, %j) -> %s', (before, after, wanted, ok) => {
        expect(fillTook(before, after, wanted)).toBe(ok);
    });
});
