/**
 * filterAriaInteractive — keeps only role + non-empty name lines.
 * Fixture captured from real Chromium via Playwright locator.ariaSnapshot().
 */

import { describe, it, expect } from 'vitest';
import { filterAriaInteractive } from '../../src/commands/snap.js';

const SNAPSHOT = [
  '- heading "Title" [level=1]',
  '- navigation "Main \\"nav\\"":',
  '  - link "Home":',
  '    - /url: /x',
  '- button "Submit"',
  '- button "Say \\"hi\\""',
  '- checkbox "Agree" [checked]',
  '- checkbox "It\'s"',
  '- list:',
  '  - listitem: One',
  '- button "Off" [disabled]',
  '- img',
].join('\n');

describe('filterAriaInteractive', () => {
  it('keeps double-quoted named roles, incl. nested, escaped quotes, attributes', () => {
    expect(filterAriaInteractive(SNAPSHOT).split('\n')).toEqual([
      '- heading "Title" [level=1]',
      '- navigation "Main \\"nav\\"":',
      '  - link "Home":',
      '- button "Submit"',
      '- button "Say \\"hi\\""',
      '- checkbox "Agree" [checked]',
      '- checkbox "It\'s"',
      '- button "Off" [disabled]',
    ]);
  });

  it('drops role-only, text, and property lines', () => {
    const out = filterAriaInteractive(SNAPSHOT);
    expect(out).not.toContain('- list:');
    expect(out).not.toContain('listitem');
    expect(out).not.toContain('/url');
    expect(out).not.toMatch(/^- img$/m);
  });

  it('drops empty/whitespace names', () => {
    expect(filterAriaInteractive('- button ""\n- button "  "')).toBe('');
  });
});
