/**
 * Implicit default: Camoufox when installed, else bundled Chromium (silent).
 * probeInstalled is always mocked so the result never depends on the host.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'os';

const launchMock = vi.fn();
const camoufoxLaunchMock = vi.fn();
const probeInstalledMock = vi.fn();
const fallbackCandidatesMock = vi.fn();

vi.mock('../../../src/browser/launchers/playwright-launch.js', () => ({
  launch: (...args) => launchMock(...args),
}));

vi.mock('../../../src/browser/launchers/camoufox-launch.js', () => ({
  launch: (...args) => camoufoxLaunchMock(...args),
  probeInstalled: (...args) => probeInstalledMock(...args),
}));

vi.mock('../../../src/browser/chromium-fallback.js', async () => {
  const actual = await vi.importActual('../../../src/browser/chromium-fallback.js');
  return {
    ...actual,
    buildFallbackCandidates: (...args) => fallbackCandidatesMock(...args),
  };
});

import {
  resolve,
  resolveRecord,
  resolveProbeOnly,
  applyDefaultPolicy,
} from '../../../src/browser/resolver.js';
import { MISSING_DEFAULT_POLICY } from '../../../src/browser/default-policy.js';

let stderrSpy;
let platformSpy;

const okHandle = () => ({ browser: { close: vi.fn() }, context: null, close: vi.fn() });

function missingBuildError() {
  return new Error(
    "browserType.launch: Executable doesn't exist at /cache/ms-playwright/chromium_headless_shell-1234/x",
  );
}

function ndjson() {
  return stderrSpy.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === 'string')
    .flatMap((s) => s.split('\n').filter(Boolean))
    .map((s) => {
      try { return JSON.parse(s); } catch { return null; }
    })
    .filter(Boolean);
}

beforeEach(() => {
  launchMock.mockReset().mockResolvedValue(okHandle());
  camoufoxLaunchMock.mockReset().mockResolvedValue(okHandle());
  probeInstalledMock.mockReset();
  fallbackCandidatesMock.mockReset().mockReturnValue([]);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  platformSpy = vi.spyOn(os, 'platform').mockReturnValue('darwin');
});

afterEach(() => {
  stderrSpy.mockRestore();
  platformSpy.mockRestore();
});

describe('default policy — switch point', () => {
  it('missing-default policy is fallback', () => {
    expect(MISSING_DEFAULT_POLICY).toBe('fallback');
  });

  it('resolveRecord({}) yields the Camoufox default without probing', () => {
    const { record, channelId } = resolveRecord({});
    expect(record).toEqual({
      kind: 'firefox-launch',
      source: 'default',
      version: null,
      executablePath: null,
      channel: 'camoufox',
    });
    expect(channelId).toBe('camoufox');
    expect(probeInstalledMock).not.toHaveBeenCalled();
  });
});

describe('default policy — resolve({})', () => {
  it('installed: launches Camoufox; browser.resolved reports channel camoufox', async () => {
    probeInstalledMock.mockResolvedValue(true);
    const env = {};

    const handle = await resolve(env, { headless: true });

    expect(probeInstalledMock).toHaveBeenCalledWith(env);
    expect(camoufoxLaunchMock).toHaveBeenCalledOnce();
    expect(launchMock).not.toHaveBeenCalled();
    expect(handle.kind).toBe('firefox-launch');

    const events = ndjson();
    expect(events).toEqual([
      { event: 'browser.resolved', channel: 'camoufox', source: 'default', version: null, kind: 'firefox-launch' },
    ]);
  });

  it('missing: silently swaps in bundled Chromium; browser.resolved reports channel null', async () => {
    probeInstalledMock.mockResolvedValue(false);

    const handle = await resolve({}, { slowMo: 10 });

    expect(camoufoxLaunchMock).not.toHaveBeenCalled();
    expect(launchMock).toHaveBeenCalledWith({
      executablePath: undefined,
      channel: undefined,
      launchOptions: { slowMo: 10 },
    });
    expect(handle.kind).toBe('chromium-launch');

    // No warning, no new event: only browser.resolved, describing what ran.
    expect(stderrSpy).toHaveBeenCalledOnce();
    expect(ndjson()).toEqual([
      { event: 'browser.resolved', channel: null, source: 'default', version: null, kind: 'chromium-launch' },
    ]);
  });

  it('module unresolvable: the real install check reads false and Chromium runs', async () => {
    const actual = await vi.importActual('../../../src/browser/launchers/camoufox-launch.js');
    const absent = async () => {
      throw Object.assign(new Error("Cannot find package 'camoufox'"), { code: 'ERR_MODULE_NOT_FOUND' });
    };
    probeInstalledMock.mockImplementation((env) =>
      actual.probeInstalled(env, { importer: absent, argv1: undefined, nodeVersion: '22.15.0' }),
    );

    await resolve({}, {});

    expect(camoufoxLaunchMock).not.toHaveBeenCalled();
    expect(launchMock).toHaveBeenCalledOnce();
  });

  it('probe throwing counts as not installed', async () => {
    probeInstalledMock.mockRejectedValue(new Error('probe blew up'));
    await resolve({}, {});
    expect(launchMock).toHaveBeenCalledOnce();
    expect(camoufoxLaunchMock).not.toHaveBeenCalled();
  });

  it('installed but launch fails: error surfaces, no silent Chromium retry', async () => {
    probeInstalledMock.mockResolvedValue(true);
    camoufoxLaunchMock.mockRejectedValue(missingBuildError());

    await expect(resolve({}, {})).rejects.toThrow(/Executable doesn't exist/);
    expect(launchMock).not.toHaveBeenCalled();
    expect(fallbackCandidatesMock).not.toHaveBeenCalled();
  });

  it('missing + bundled missing -> system chrome (pinned-build rescue composes)', async () => {
    probeInstalledMock.mockResolvedValue(false);
    launchMock.mockReset()
      .mockRejectedValueOnce(missingBuildError())
      .mockResolvedValueOnce(okHandle());
    fallbackCandidatesMock.mockReturnValue([{ source: 'system-channel', channel: 'chrome' }]);

    const handle = await resolve({}, {});

    expect(camoufoxLaunchMock).not.toHaveBeenCalled();
    expect(launchMock).toHaveBeenCalledTimes(2);
    expect(launchMock.mock.calls[1][0].channel).toBe('chrome');
    expect(handle).toBeTruthy();
    expect(ndjson().find((e) => e.event === 'browser.fallback')).toBeTruthy();
  });
});

describe('default policy — explicit choices are untouched', () => {
  it('explicit camoufox, not installed -> BROWSER_NOT_FOUND, no Chromium', async () => {
    probeInstalledMock.mockResolvedValue(false);
    camoufoxLaunchMock.mockRejectedValue(
      Object.assign(new Error('Camoufox is not available'), { code: 'BROWSER_NOT_FOUND' }),
    );

    await expect(resolve({ BROWSER_CHANNEL: 'camoufox' }, {})).rejects.toMatchObject({ code: 'BROWSER_NOT_FOUND' });
    expect(probeInstalledMock).not.toHaveBeenCalled();
    expect(launchMock).not.toHaveBeenCalled();
    expect(fallbackCandidatesMock).not.toHaveBeenCalled();
  });

  it('explicit playwright-chromium never probes Camoufox', async () => {
    await resolve({ BROWSER_CHANNEL: 'playwright-chromium' }, {});
    expect(probeInstalledMock).not.toHaveBeenCalled();
    expect(launchMock).toHaveBeenCalledOnce();
  });

  it('applyDefaultPolicy passes non-default records through unchanged', async () => {
    const explicit = { record: { kind: 'firefox-launch', source: 'probe', channel: 'camoufox' }, channelId: 'camoufox' };
    expect(await applyDefaultPolicy(explicit, {})).toBe(explicit);
    const chromium = { record: { kind: 'chromium-launch', source: 'default', bundled: true }, channelId: null };
    expect(await applyDefaultPolicy(chromium, {})).toBe(chromium);
    expect(probeInstalledMock).not.toHaveBeenCalled();
  });

  it('applyDefaultPolicy swap record is bundled Chromium with channelId null', async () => {
    probeInstalledMock.mockResolvedValue(false);
    const out = await applyDefaultPolicy(resolveRecord({}), {});
    expect(out).toEqual({
      record: {
        kind: 'chromium-launch',
        source: 'default',
        version: null,
        executablePath: null,
        channel: null,
        bundled: true,
      },
      channelId: null,
    });
  });
});

describe('resolveProbeOnly — firefox-launch', () => {
  it('returns {} for camoufox (not a chromium.launch option set)', () => {
    expect(resolveProbeOnly('camoufox')).toEqual({});
  });
});
