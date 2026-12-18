/**
 * When `@hop/upgrade` is importable, createUpgrader delegates notify and
 * upgrade to its native upgrader instead of the built-in fetch fallback.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const nativeUpgrader = {
  notifyIfAvailable: vi.fn(async () => 'notified'),
  runUpgradeCLI: vi.fn(async () => 'upgraded'),
};
const externalCreateUpgrader = vi.fn(() => nativeUpgrader);
vi.mock('@hop/upgrade', () => ({ createUpgrader: externalCreateUpgrader }));

const { createUpgrader } = await import('../../src/utils/upgrader.js');

let tmpDir;
beforeEach(() => {
  // Never read a real snooze state from the developer's home.
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-upgrade-ext-'));
  process.env.XDG_STATE_HOME = tmpDir;
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.XDG_STATE_HOME;
});

describe('createUpgrader with @hop/upgrade installed', () => {
  it('delegates notifyIfAvailable without fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const up = createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' });

    await expect(up.notifyIfAvailable('1.0.0', { env: {}, isTTY: true })).resolves.toBe('notified');

    expect(externalCreateUpgrader).toHaveBeenCalledWith({ binary: 'ibr', githubRepo: 'hop-top/ibr' });
    expect(nativeUpgrader.notifyIfAvailable).toHaveBeenCalledWith('1.0.0');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('delegates runUpgradeCLI with its options', async () => {
    const up = createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' });
    await expect(up.runUpgradeCLI('1.0.0', { auto: true })).resolves.toBe('upgraded');
    expect(nativeUpgrader.runUpgradeCLI).toHaveBeenCalledWith('1.0.0', { auto: true });
  });
});
