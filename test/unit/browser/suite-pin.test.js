import { describe, it, expect } from 'vitest';

import { resolveRecord } from '../../../src/browser/resolver.js';

// The suite runs on Playwright's bundled Chromium whatever else the host has
// installed: spawned ibr processes and daemons inherit this env.
describe('test suite browser pin', () => {
  it('vitest env selects playwright-chromium', () => {
    expect(process.env.BROWSER_CHANNEL).toBe('playwright-chromium');
  });

  it('the pinned env resolves to bundled chromium-launch', () => {
    const { record } = resolveRecord({ BROWSER_CHANNEL: process.env.BROWSER_CHANNEL });
    expect(record.kind).toBe('chromium-launch');
    expect(record.bundled).toBe(true);
  });
});
