/**
 * The startup update check makes a network request, so it runs only for an
 * interactive human: IBR_NO_UPDATE_CHECK=1, CI, or a non-TTY stdout skip it
 * without touching the network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createUpgrader, resetUpgradeTestState, updateCheckDisabled } from '../../src/utils/upgrader.js';

let tmpDir;
let fetchMock;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-upgrade-gate-'));
  process.env.XDG_STATE_HOME = tmpDir;
  resetUpgradeTestState();
  fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ version: '1.0.0' }) });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.XDG_STATE_HOME;
});

const up = () => createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' });

describe('update check gate', () => {
  it('fetches on an interactive TTY with no opt-out', async () => {
    await up().notifyIfAvailable('1.0.0', { env: {}, isTTY: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  for (const value of ['1', 'true', 'yes']) {
    it(`IBR_NO_UPDATE_CHECK=${value} skips the fetch`, async () => {
      await up().notifyIfAvailable('1.0.0', { env: { IBR_NO_UPDATE_CHECK: value }, isTTY: true });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it('IBR_NO_UPDATE_CHECK=0 does not opt out', async () => {
    await up().notifyIfAvailable('1.0.0', { env: { IBR_NO_UPDATE_CHECK: '0' }, isTTY: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('CI skips the fetch', async () => {
    await up().notifyIfAvailable('1.0.0', { env: { CI: 'true' }, isTTY: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a non-TTY stdout skips the fetch', async () => {
    await up().notifyIfAvailable('1.0.0', { env: {}, isTTY: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('defaults to the real process: a piped stdout (this test run) skips the fetch', async () => {
    expect(process.stdout.isTTY).not.toBe(true);
    await up().notifyIfAvailable('1.0.0');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the switch name follows the binary', () => {
    expect(updateCheckDisabled('tool', { TOOL_NO_UPDATE_CHECK: '1' }, true)).toBe(true);
    expect(updateCheckDisabled('tool', { IBR_NO_UPDATE_CHECK: '1' }, true)).toBe(false);
  });
});
