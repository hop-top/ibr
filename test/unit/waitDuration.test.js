import { describe, it, expect } from 'vitest';
import { parseWaitDuration, waitPromptOf } from '../../src/utils/waitDuration.js';
import { parseConditionVerdict } from '../../src/utils/prompts.js';

describe('parseWaitDuration', () => {
    it.each([
        ['5', 5000], ['for 5', 5000], ['500ms', 500], ['500 ms', 500], ['1 minute', 60000],
        ['5 sec.', 5000], ['2.5 seconds', 2500], ['90s', 90000], ['3 mins', 180000], ['0', 0],
        ['2 hours', 7_200_000], ['3 m', 180_000], ['1h', 3_600_000],
    ])('%s -> %i ms', (prompt, ms) => {
        expect(parseWaitDuration(prompt)).toBe(ms);
    });

    it.each(['', 'until the spinner disappears', 'the results appear', 'for the modal to close', '10 results are shown', '3 items loaded'])('%j is a condition', (p) => {
        expect(parseWaitDuration(p)).toBeNull();
    });
});

describe('waitPromptOf (a click step that reads like a wait)', () => {
    it('keeps a condition whole and reduces a duration', () => {
        expect(waitPromptOf('wait for the search results page to load')).toBe('wait for the search results page to load');
        expect(waitPromptOf('wait 3 seconds')).toBe('3 seconds');
        expect(waitPromptOf('Wait until the modal closes')).toBe('Wait until the modal closes');
    });

    it('leaves real clicks alone', () => {
        for (const p of ['click wait', 'waiting list', 'wait', 'wait list', 'Wait list button', 'click the Wait button', '']) expect(waitPromptOf(p)).toBeNull();
    });
});

describe('parseConditionVerdict', () => {
    it.each([
        ['{"holds": true}', true], ['{"holds": false}', false], ['```json\n{"holds":true}\n```', true],
        ['yes', true], ['no', false], ['', false], ['maybe', false], ['{"holds":"yes"}', true],
    ])('%j -> %s', (out, v) => {
        expect(parseConditionVerdict(out)).toBe(v);
    });
});
