/**
 * Lifecycle dispatch tests for resolver.js (T-0030).
 *
 * Covers:
 *   - chain step 2 (BROWSER_CDP_URL / LIGHTPANDA_WS) connect-only
 *   - LIGHTPANDA_WS deprecation NDJSON emission
 *   - BROWSER_EXECUTABLE_PATH + BROWSER_CHANNEL=lightpanda special case
 *   - cdp-server ibr-owned spawn happy path (close kills child)
 *   - cdp-server connect failure → spawnHandle.kill called, error propagated
 *   - chromium-launch dispatch ownership tag (regression)
 *   - firefox-launch (camoufox) dispatch; BROWSER_ARGS scoped to Chromium
 *   - handle.kind set from the record on every backend
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';

const launchMock = vi.fn();
const connectMock = vi.fn();
const spawnMock = vi.fn();
const camoufoxLaunchMock = vi.fn();

vi.mock('../../../src/browser/launchers/playwright-launch.js', () => ({
  launch: (...args) => launchMock(...args),
}));

vi.mock('../../../src/browser/launchers/playwright-connect.js', () => ({
  connect: (...args) => connectMock(...args),
}));

vi.mock('../../../src/browser/launchers/lightpanda-spawner.js', () => ({
  spawn: (...args) => spawnMock(...args),
}));

vi.mock('../../../src/browser/launchers/camoufox-launch.js', () => ({
  launch: (...args) => camoufoxLaunchMock(...args),
}));

import { resolve } from '../../../src/browser/resolver.js';
import { infraManager } from '../../../src/browser/resolvers/InfraManager.js';

let stderrSpy;
let platformSpy;
let originalInfraConfig;
let originalInfraInitialized;
let originalInfraIndices;

beforeEach(() => {
  launchMock.mockReset();
  connectMock.mockReset();
  spawnMock.mockReset();
  camoufoxLaunchMock.mockReset();
  camoufoxLaunchMock.mockResolvedValue({
    browser: { close: vi.fn() },
    context: null,
    close: vi.fn(),
  });

  launchMock.mockResolvedValue({
    browser: { close: vi.fn() },
    context: null,
    close: vi.fn(),
  });

  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  // Force darwin so tests asserting darwin-specific probe paths
  // (e.g. /opt/homebrew/bin/lightpanda) behave identically across CI hosts.
  platformSpy = vi.spyOn(os, 'platform').mockReturnValue('darwin');

  originalInfraConfig = infraManager.config;
  originalInfraInitialized = infraManager.initialized;
  originalInfraIndices = infraManager.indices;
  infraManager.config = {
    providers: {},
    routing: { default: 'local', policies: [] },
  };
  infraManager.initialized = true;
  infraManager.indices = {};
});

afterEach(() => {
  stderrSpy.mockRestore();
  platformSpy.mockRestore();
  infraManager.config = originalInfraConfig;
  infraManager.initialized = originalInfraInitialized;
  infraManager.indices = originalInfraIndices;
});

function ndjsonLines() {
  return stderrSpy.mock.calls
    .map((c) => c[0])
    .filter((s) => typeof s === 'string')
    .flatMap((s) => s.split('\n').filter(Boolean))
    .map((s) => {
      try { return JSON.parse(s); } catch { return null; }
    })
    .filter(Boolean);
}

// ── chromium-launch ownership tag (regression) ───────────────────────────────
describe('dispatch — chromium-launch', () => {
  it('tags handle with ownership=launch', async () => {
    const handle = await resolve({ BROWSER_EXECUTABLE_PATH: '/opt/brave' }, {});
    expect(launchMock).toHaveBeenCalledOnce();
    expect(handle.ownership).toBe('launch');
    expect(handle.kind).toBe('chromium-launch');
  });

  it('appends BROWSER_ARGS to Chromium launch args', async () => {
    await resolve(
      { BROWSER_EXECUTABLE_PATH: '/opt/brave', BROWSER_ARGS: '--a  --b' },
      { args: ['--x'] },
    );
    expect(launchMock.mock.calls[0][0].launchOptions.args).toEqual(['--x', '--a', '--b']);
  });
});

// ── firefox-launch (camoufox) ────────────────────────────────────────────────
describe('dispatch — chromium-launch signal handling', () => {
  it('passes handleSIGINT/SIGTERM/SIGHUP to launch() (caller owns shutdown)', async () => {
    await resolve(
      { BROWSER_EXECUTABLE_PATH: '/opt/brave' },
      { headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false },
    );
    expect(launchMock.mock.calls[0][0].launchOptions).toMatchObject({
      headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    });
  });
});

describe('dispatch — firefox-launch', () => {
  it('BROWSER_CHANNEL=camoufox launches via camoufox-launch, ownership=launch, kind=firefox-launch', async () => {
    const env = { BROWSER_CHANNEL: 'camoufox' };
    const handle = await resolve(env, { headless: true, slowMo: 3 });

    expect(launchMock).not.toHaveBeenCalled();
    expect(camoufoxLaunchMock).toHaveBeenCalledOnce();
    expect(camoufoxLaunchMock).toHaveBeenCalledWith({
      executablePath: undefined,
      launchOptions: { headless: true, slowMo: 3 },
      env,
    });
    expect(handle.ownership).toBe('launch');
    expect(handle.kind).toBe('firefox-launch');

    const resolved = ndjsonLines().find((e) => e.event === 'browser.resolved');
    expect(resolved).toMatchObject({ channel: 'camoufox', kind: 'firefox-launch', source: 'probe' });
  });

  it('BROWSER_CHANNEL=camoufox + BROWSER_EXECUTABLE_PATH passes the path through', async () => {
    await resolve({ BROWSER_CHANNEL: 'camoufox', BROWSER_EXECUTABLE_PATH: '/opt/cf/camoufox-bin' }, {});
    expect(camoufoxLaunchMock.mock.calls[0][0].executablePath).toBe('/opt/cf/camoufox-bin');
  });

  it('BROWSER_ARGS never reaches Camoufox', async () => {
    await resolve({ BROWSER_CHANNEL: 'camoufox', BROWSER_ARGS: '--no-sandbox --disable-gpu' }, {});
    const { launchOptions } = camoufoxLaunchMock.mock.calls[0][0];
    expect(launchOptions.args).toBeUndefined();
  });

  it('launch errors propagate (no silent Chromium retry)', async () => {
    camoufoxLaunchMock.mockRejectedValue(Object.assign(new Error('Camoufox is not available'), { code: 'BROWSER_NOT_FOUND' }));
    await expect(resolve({ BROWSER_CHANNEL: 'camoufox' }, {})).rejects.toMatchObject({ code: 'BROWSER_NOT_FOUND' });
    expect(launchMock).not.toHaveBeenCalled();
  });
});

// ── connect-only via BROWSER_CDP_URL ─────────────────────────────────────────
describe('dispatch — cdp-server connect-only (BROWSER_CDP_URL)', () => {
  it('calls playwright-connect.connect with the URL and tags ownership', async () => {
    const closeFn = vi.fn();
    connectMock.mockResolvedValue({
      browser: { close: vi.fn() },
      context: { id: 'ctx' },
      close: closeFn,
    });

    const handle = await resolve(
      { BROWSER_CDP_URL: 'ws://127.0.0.1:9222' },
      { viewport: { width: 800, height: 600 } },
    );

    expect(connectMock).toHaveBeenCalledOnce();
    expect(connectMock).toHaveBeenCalledWith({
      wsEndpoint: 'ws://127.0.0.1:9222',
      contextOptions: { viewport: { width: 800, height: 600 } },
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(handle.ownership).toBe('connect-user');
    expect(handle.kind).toBe('cdp-server');

    // close() must NOT kill anything (no spawnHandle in connect-only mode)
    await handle.close();
    expect(closeFn).toHaveBeenCalledOnce();

    const evts = ndjsonLines();
    const resolved = evts.find((e) => e.event === 'browser.resolved');
    expect(resolved).toBeTruthy();
    expect(resolved.kind).toBe('cdp-server');
    expect(resolved.source).toBe('cdp-url');
    expect(resolved.wsEndpoint).toBe('ws://127.0.0.1:9222');
    // A bare CDP endpoint is not known to be a lightpanda.
    expect(resolved.channel).toBe('cdp');
  });

  it('LIGHTPANDA_WS alone emits deprecation event and connects', async () => {
    connectMock.mockResolvedValue({
      browser: { close: vi.fn() },
      context: null,
      close: vi.fn(),
    });

    await resolve({ LIGHTPANDA_WS: 'ws://127.0.0.1:9333' }, {});

    expect(connectMock).toHaveBeenCalledWith({
      wsEndpoint: 'ws://127.0.0.1:9333',
      contextOptions: {},
    });

    const evts = ndjsonLines();
    const dep = evts.find((e) => e.event === 'browser.deprecation');
    expect(dep).toEqual({
      event: 'browser.deprecation',
      env: 'LIGHTPANDA_WS',
      use: 'BROWSER_CDP_URL',
    });
    expect(evts.find((e) => e.event === 'browser.resolved').channel).toBe('cdp');
  });

  it('BROWSER_CDP_URL wins over LIGHTPANDA_WS, no deprecation emitted', async () => {
    connectMock.mockResolvedValue({
      browser: { close: vi.fn() },
      context: null,
      close: vi.fn(),
    });

    await resolve(
      {
        BROWSER_CDP_URL: 'ws://127.0.0.1:1111',
        LIGHTPANDA_WS: 'ws://127.0.0.1:2222',
      },
      {},
    );

    expect(connectMock).toHaveBeenCalledWith({
      wsEndpoint: 'ws://127.0.0.1:1111',
      contextOptions: {},
    });
    const evts = ndjsonLines();
    expect(evts.find((e) => e.event === 'browser.deprecation')).toBeUndefined();
  });
});

// ── cloud-server routing via InfraManager ───────────────────────────────────
describe('dispatch — cloud-server routing', () => {
  it('proactive routing connects to the resolved provider endpoint', async () => {
    const closeFn = vi.fn();
    connectMock.mockResolvedValue({
      browser: { close: vi.fn() },
      context: null,
      close: closeFn,
    });
    infraManager.config = {
      providers: {
        browserless: {
          accounts: [{ name: 'test-browserless', key: 'token-123' }],
        },
      },
      routing: {
        default: 'local',
        policies: [
          {
            urlPattern: 'scrape-me\\.com',
            providers: ['browserless'],
            stage: 'proactive',
          },
        ],
      },
    };

    const handle = await resolve({ TARGET_URL: 'https://scrape-me.com' }, {});

    expect(connectMock).toHaveBeenCalledOnce();
    expect(connectMock).toHaveBeenCalledWith({
      wsEndpoint: 'wss://chrome.browserless.io?token=token-123',
      contextOptions: {},
    });
    expect(handle.browser).toBeTruthy();
    expect(handle.kind).toBe('cloud-server');

    await handle.close();
    expect(closeFn).toHaveBeenCalledOnce();
  });

  it('explicit provider override connects to the provider endpoint', async () => {
    const closeFn = vi.fn();
    connectMock.mockResolvedValue({
      browser: { close: vi.fn() },
      context: null,
      close: closeFn,
    });
    infraManager.config = {
      providers: {
        'browser-use': {
          accounts: [{ name: 'test-browser-use', key: 'api-key-123' }],
        },
      },
      routing: {
        default: 'local',
        policies: [],
      },
    };

    const handle = await resolve({}, { BROWSER_CHANNEL: 'browser-use' });

    expect(connectMock).toHaveBeenCalledOnce();
    expect(connectMock).toHaveBeenCalledWith({
      wsEndpoint: 'wss://cloud.browser-use.com/connect?api_key=api-key-123',
      contextOptions: {},
    });
    expect(handle.browser).toBeTruthy();

    await handle.close();
    expect(closeFn).toHaveBeenCalledOnce();
  });
});

// ── BROWSER_EXECUTABLE_PATH + BROWSER_CHANNEL=lightpanda → ibr-owned spawn ──
describe('dispatch — exec-path with channel=lightpanda', () => {
  it('treats exec-path as a lightpanda spawn target (cdp-server)', async () => {
    spawnMock.mockResolvedValue({
      wsEndpoint: 'ws://127.0.0.1:55555',
      kill: vi.fn(),
      proc: { pid: 99 },
      pid: 99,
      ringBuffer: { tail: () => '' },
      startupMs: 5,
    });
    const closeFn = vi.fn();
    connectMock.mockResolvedValue({
      browser: { close: vi.fn() },
      context: null,
      close: closeFn,
    });

    const handle = await resolve(
      {
        BROWSER_EXECUTABLE_PATH: '/opt/lightpanda',
        BROWSER_CHANNEL: 'lightpanda',
      },
      {},
    );

    expect(spawnMock).toHaveBeenCalledOnce();
    expect(spawnMock.mock.calls[0][0].binPath).toBe('/opt/lightpanda');
    expect(connectMock).toHaveBeenCalledWith({
      wsEndpoint: 'ws://127.0.0.1:55555',
      contextOptions: {},
    });
    expect(handle.ownership).toBe('spawn-ibr');
    expect(handle.spawnHandle).toBeTruthy();
  });
});

// ── ibr-owned spawn via local probe hit ──────────────────────────────────────
describe('dispatch — cdp-server ibr-owned spawn (probe hit)', () => {
  let existsSpy;

  beforeEach(() => {
    existsSpy = vi.spyOn(fs, 'existsSync');
  });

  afterEach(() => {
    existsSpy.mockRestore();
  });

  it('probe → spawn → connect; close() invokes both close + kill', async () => {
    // Make ONE of the probe paths match.
    existsSpy.mockImplementation((p) => p === '/opt/homebrew/bin/lightpanda');

    const killFn = vi.fn();
    spawnMock.mockResolvedValue({
      wsEndpoint: 'ws://127.0.0.1:44444',
      kill: killFn,
      proc: { pid: 12 },
      pid: 12,
      ringBuffer: { tail: () => '' },
      startupMs: 10,
    });
    const connectedClose = vi.fn();
    connectMock.mockResolvedValue({
      browser: { close: vi.fn() },
      context: null,
      close: connectedClose,
    });

    const handle = await resolve(
      { BROWSER_CHANNEL: 'lightpanda', OBEY_ROBOTS: 'true' },
      { ignoreHTTPSErrors: true },
    );

    expect(spawnMock).toHaveBeenCalledOnce();
    const spawnArgs = spawnMock.mock.calls[0][0];
    expect(spawnArgs.binPath).toBe('/opt/homebrew/bin/lightpanda');
    expect(spawnArgs.obeyRobots).toBe(true);

    expect(connectMock).toHaveBeenCalledWith({
      wsEndpoint: 'ws://127.0.0.1:44444',
      contextOptions: { ignoreHTTPSErrors: true },
    });

    expect(handle.ownership).toBe('spawn-ibr');
    expect(handle.spawnHandle).toBeTruthy();
    expect(handle.kind).toBe('cdp-server');

    await handle.close();
    expect(connectedClose).toHaveBeenCalledOnce();
    expect(killFn).toHaveBeenCalledOnce();
  });

  it('connect failure after spawn calls spawnHandle.kill and propagates error', async () => {
    existsSpy.mockImplementation((p) => p === '/opt/homebrew/bin/lightpanda');

    const killFn = vi.fn();
    spawnMock.mockResolvedValue({
      wsEndpoint: 'ws://127.0.0.1:44444',
      kill: killFn,
      proc: { pid: 13 },
      pid: 13,
      ringBuffer: { tail: () => '' },
      startupMs: 10,
    });
    connectMock.mockRejectedValue(new Error('handshake failed'));

    await expect(
      resolve({ BROWSER_CHANNEL: 'lightpanda' }, {}),
    ).rejects.toThrow(/handshake failed/);

    expect(spawnMock).toHaveBeenCalledOnce();
    expect(killFn).toHaveBeenCalledOnce();
  });
});
