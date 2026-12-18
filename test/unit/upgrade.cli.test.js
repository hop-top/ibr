/**
 * createUpgrader notify / upgrade CLI paths and isNewer edge cases.
 *
 * `@hop/upgrade` is not installed, so the built-in fallback (fetch the
 * release JSON, print to stdout/stderr) is what runs here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  createUpgrader,
  isNewer,
  checkForUpdate,
  resetUpgradeTestState,
} from '../../src/utils/upgrader.js';

// The check runs only on an interactive terminal with no opt-out.
const ON_TTY = { env: {}, isTTY: true };

const RELEASE_URL = 'https://raw.githubusercontent.com/hop-top/ibr/main/upgrade.json';

function releaseResponse(payload, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => payload };
}

let tmpDir;
let stdout;
let stderr;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-upgrade-cli-'));
  process.env.XDG_STATE_HOME = tmpDir;
  resetUpgradeTestState();
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.XDG_STATE_HOME;
});

function written(spy) {
  return spy.mock.calls.map(([chunk]) => String(chunk)).join('');
}

describe('isNewer — edge cases', () => {
  it('treats missing version segments as zero', () => {
    expect(isNewer('1.0', '1.0.1')).toBe(true);
    expect(isNewer('1.0.0', '1.0')).toBe(false);
  });

  it('returns false for non-numeric versions', () => {
    expect(isNewer('1.x.0', '1.1.0')).toBe(false);
    expect(isNewer('1.0.0', 'latest')).toBe(false);
    expect(isNewer('1.0.0', undefined)).toBe(false);
  });

  it('orders numeric pre-release identifiers numerically', () => {
    expect(isNewer('1.0.0-rc.2', '1.0.0-rc.10')).toBe(true);
    expect(isNewer('1.0.0-rc.10', '1.0.0-rc.2')).toBe(false);
  });

  it('ranks numeric identifiers below alphanumeric ones', () => {
    expect(isNewer('1.0.0-1', '1.0.0-alpha')).toBe(true);
    expect(isNewer('1.0.0-alpha', '1.0.0-1')).toBe(false);
  });

  it('orders alphanumeric identifiers lexically', () => {
    expect(isNewer('1.0.0-alpha', '1.0.0-beta')).toBe(true);
    expect(isNewer('1.0.0-beta', '1.0.0-alpha')).toBe(false);
  });

  it('ranks a longer pre-release above its prefix', () => {
    expect(isNewer('1.0.0-alpha', '1.0.0-alpha.1')).toBe(true);
    expect(isNewer('1.0.0-alpha.1', '1.0.0-alpha')).toBe(false);
  });

  it('equal pre-releases are not newer', () => {
    expect(isNewer('1.0.0-beta.3', '1.0.0-beta.3')).toBe(false);
  });
});

describe('checkForUpdate — failures and sparse payloads', () => {
  it('requires a releaseUrl', async () => {
    await expect(checkForUpdate('ibr', '1.0.0', {})).rejects.toThrow('requires a releaseUrl');
  });

  it('rejects on a non-OK response with the status code', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(releaseResponse({}, { ok: false, status: 503 }));
    await expect(checkForUpdate('ibr', '1.0.0', { releaseUrl: 'http://fake', fetchImpl }))
      .rejects.toThrow('HTTP 503');
  });

  it('sends a user-agent with the binary and version, "dev" when unknown', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(releaseResponse({ version: '1.0.0' }));
    await checkForUpdate('ibr', undefined, { releaseUrl: 'http://fake', fetchImpl });
    expect(fetchImpl.mock.calls[0][1].headers['user-agent']).toBe('ibr/dev');
  });

  it('normalises a payload with no version, url or notes', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(releaseResponse({}));
    const r = await checkForUpdate('ibr', '1.0.0', { releaseUrl: 'http://fake', fetchImpl });
    expect(r).toEqual({ updateAvail: false, latest: null, url: null, notes: '' });
  });

  it('refetches once the cache entry is older than cacheTtlMs', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(releaseResponse({ version: '2.0.0' }));
    const opts = { releaseUrl: 'http://fake', fetchImpl, cacheTtlMs: -1 };
    await checkForUpdate('ibr', '1.0.0', opts);
    await checkForUpdate('ibr', '1.0.0', opts);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('createUpgrader().generatePreamble', () => {
  const { generatePreamble } = createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' });

  it('defaults to the "occasionally" wording', () => {
    expect(generatePreamble()).toBe([
      'Keep ibr current occasionally.',
      'Run `ibr upgrade` to check for a newer release.',
      'Run `ibr upgrade --auto` to install automatically when supported.',
      '',
    ].join('\n'));
  });

  it('words each level', () => {
    expect(generatePreamble('always')).toContain('Keep ibr current before every run.');
    expect(generatePreamble('never')).toContain('Keep ibr current manually when you want to update.');
    expect(generatePreamble('once')).toContain('Keep ibr current occasionally.');
  });
});

describe('createUpgrader().notifyIfAvailable', () => {
  it('prints one stderr hint when a newer release exists', async () => {
    const fetchMock = vi.fn().mockResolvedValue(releaseResponse({ version: '2.0.0' }));
    vi.stubGlobal('fetch', fetchMock);
    const up = createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' });

    await up.notifyIfAvailable('1.0.0', ON_TTY);

    expect(fetchMock.mock.calls[0][0]).toBe(RELEASE_URL);
    expect(written(stderr)).toBe(
      'ibr: update available 1.0.0 -> 2.0.0. Run "ibr upgrade" for details.\n'
    );
  });

  it('stays silent when up to date', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(releaseResponse({ version: '1.0.0' })));
    await createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' }).notifyIfAvailable('1.0.0', ON_TTY);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('skips the network entirely while snoozed', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const up = createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' });
    up.snooze(60_000);

    await up.notifyIfAvailable('1.0.0', ON_TTY);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it('swallows fetch failures so startup never blocks', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(
      createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' }).notifyIfAvailable('1.0.0', ON_TTY)
    ).resolves.toBeUndefined();
    expect(stderr).not.toHaveBeenCalled();
  });
});

describe('createUpgrader().runUpgradeCLI', () => {
  it('reports up to date on stdout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(releaseResponse({ version: '1.0.0' })));
    await createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' }).runUpgradeCLI('1.0.0');
    expect(written(stdout)).toBe('ibr is up to date (v1.0.0).\n');
  });

  it('prints nothing when up to date and quiet', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(releaseResponse({ version: '1.0.0' })));
    await createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' })
      .runUpgradeCLI('1.0.0', { quiet: true });
    expect(stdout).not.toHaveBeenCalled();
  });

  it('prints the update, notes and url', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(releaseResponse({
      version: '2.0.0', notes: 'Faster', url: 'https://example.com/ibr',
    })));
    await createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' }).runUpgradeCLI('1.0.0');
    expect(written(stdout)).toBe(
      'Update available for ibr: v1.0.0 -> v2.0.0\nFaster\nhttps://example.com/ibr\n'
    );
    expect(stderr).not.toHaveBeenCalled();
  });

  it('omits missing notes and url lines', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(releaseResponse({ version: '2.0.0' })));
    await createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' }).runUpgradeCLI('1.0.0');
    expect(written(stdout)).toBe('Update available for ibr: v1.0.0 -> v2.0.0\n');
  });

  it('explains on stderr that --auto needs @hop/upgrade', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(releaseResponse({ version: '2.0.0' })));
    await createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' })
      .runUpgradeCLI('1.0.0', { auto: true });
    expect(written(stderr)).toContain('@hop/upgrade is not installed');
  });

  it('propagates release fetch failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(releaseResponse({}, { ok: false, status: 404 })));
    await expect(
      createUpgrader({ binary: 'ibr', githubRepo: 'hop-top/ibr' }).runUpgradeCLI('1.0.0')
    ).rejects.toThrow('HTTP 404');
  });
});
