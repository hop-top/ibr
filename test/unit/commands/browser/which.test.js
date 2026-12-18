/**
 * Unit tests for src/commands/browser/which.js
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const resolverMock = vi.hoisted(() => ({
  resolveRecord: vi.fn(),
  applyDefaultPolicy: vi.fn(async (resolution) => resolution),
}));

const launcherMock = vi.hoisted(() => ({
  describeInstall: vi.fn(),
}));

const bundledMock = vi.hoisted(() => ({
  describeBundledChromium: vi.fn(),
}));

vi.mock('../../../../src/browser/resolver.js', () => resolverMock);
vi.mock('../../../../src/browser/launchers/camoufox-launch.js', () => launcherMock);
vi.mock('../../../../src/browser/bundled-chromium.js', () => bundledMock);

const BUNDLED = {
  browser: 'chromium-headless-shell',
  revision: '1234',
  browserVersion: '151.0.7922.34',
  playwrightVersion: '1.62.1',
  executablePath: '/pw/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  browsersPath: '/pw',
  installed: true,
};

const NOT_INSTALLED = {
  installed: false,
  version: null,
  executablePath: null,
  installDir: null,
  reason: 'The camoufox package is not installed or not resolvable.',
};

let whichCmd;
let stdoutSpy;
let origEnv;

beforeEach(async () => {
  vi.resetModules();
  resolverMock.resolveRecord.mockReset();
  resolverMock.applyDefaultPolicy.mockReset().mockImplementation(async (resolution) => resolution);
  launcherMock.describeInstall.mockReset().mockResolvedValue(NOT_INSTALLED);
  bundledMock.describeBundledChromium.mockReset().mockResolvedValue(BUNDLED);
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  whichCmd = await import('../../../../src/commands/browser/which.js');
  origEnv = { ...process.env };
  delete process.env.BROWSER_CHANNEL;
  delete process.env.BROWSER_CDP_URL;
  delete process.env.LIGHTPANDA_WS;
  delete process.env.BROWSER_EXECUTABLE_PATH;
  delete process.env.BROWSER_VERSION;
  delete process.env.BROWSER_DOWNLOAD_URL;
});

afterEach(() => {
  process.env = origEnv;
  vi.restoreAllMocks();
});

describe('browser which', () => {
  it('prints help with --help', async () => {
    const code = await whichCmd.run(['--help']);
    expect(code).toBe(0);
    expect(stdoutSpy.mock.calls.join('')).toContain('Usage: ibr browser which');
    expect(resolverMock.resolveRecord).not.toHaveBeenCalled();
  });

  it('prints text record with channel/kind/source/path', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: {
        kind: 'cdp-server',
        source: 'cache',
        version: '0.2.8',
        executablePath: '/cache/lightpanda/0.2.8/bin/lightpanda',
        channel: 'lightpanda',
      },
      channelId: 'lightpanda',
    });
    process.env.BROWSER_CHANNEL = 'lightpanda';
    const code = await whichCmd.run([]);
    expect(code).toBe(0);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('channel: lightpanda');
    expect(out).toContain('kind: cdp-server');
    expect(out).toContain('source: cache');
    expect(out).toContain('version: 0.2.8');
    expect(out).toContain('executablePath: /cache/lightpanda/0.2.8/bin/lightpanda');
    expect(out).toContain('BROWSER_CHANNEL=lightpanda');
  });

  it('handles wsEndpoint records', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: {
        kind: 'cdp-server',
        source: 'cdp-url',
        version: null,
        wsEndpoint: 'ws://localhost:9222',
        channel: 'lightpanda',
      },
      channelId: 'lightpanda',
    });
    process.env.BROWSER_CDP_URL = 'ws://localhost:9222';
    await whichCmd.run([]);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('wsEndpoint: ws://localhost:9222');
    expect(out).toContain('BROWSER_CDP_URL=ws://localhost:9222');
  });

  it('handles __needs_acquire__ sentinel', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: {
        kind: '__needs_acquire__',
        entry: { id: 'lightpanda', kind: 'cdp-server', downloadable: true },
        channelId: 'lightpanda',
      },
      channelId: 'lightpanda',
    });
    process.env.BROWSER_CHANNEL = 'lightpanda';
    const code = await whichCmd.run([]);
    expect(code).toBe(0);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('would download via acquirer');
    expect(out).toContain('registry.id: lightpanda');
  });

  it('--json emits JSON document', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: {
        kind: 'chromium-launch',
        source: 'default',
        version: null,
        executablePath: null,
        channel: null,
      },
      channelId: null,
    });
    const code = await whichCmd.run(['--json']);
    expect(code).toBe(0);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    const parsed = JSON.parse(out);
    expect(parsed).toHaveProperty('record');
    expect(parsed).toHaveProperty('env');
    expect(parsed.record.kind).toBe('chromium-launch');
  });

  it('reports "(none)" when no relevant env set', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: {
        kind: 'chromium-launch',
        source: 'default',
        version: null,
      },
      channelId: null,
    });
    await whichCmd.run([]);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('channel: (none)');
    expect(out).toContain('none of BROWSER_CHANNEL');
  });

  it('reports what the default policy resolves to (Camoufox missing -> bundled Chromium)', async () => {
    const camoufoxDefault = {
      record: { kind: 'firefox-launch', source: 'default', version: null, executablePath: null, channel: 'camoufox' },
      channelId: 'camoufox',
    };
    resolverMock.resolveRecord.mockReturnValue(camoufoxDefault);
    resolverMock.applyDefaultPolicy.mockResolvedValue({
      record: { kind: 'chromium-launch', source: 'default', version: null, executablePath: null, channel: null, bundled: true },
      channelId: null,
    });

    await whichCmd.run(['--json']);

    expect(resolverMock.applyDefaultPolicy).toHaveBeenCalledWith(camoufoxDefault, process.env);
    const parsed = JSON.parse(stdoutSpy.mock.calls.map((c) => c[0]).join(''));
    expect(parsed.channel).toBeNull();
    expect(parsed.record.kind).toBe('chromium-launch');
  });

  it('reports the Camoufox default when the policy keeps it', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: { kind: 'firefox-launch', source: 'default', version: null, executablePath: null, channel: 'camoufox' },
      channelId: 'camoufox',
    });
    await whichCmd.run([]);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('channel: camoufox');
    expect(out).toContain('kind: firefox-launch');
    expect(out).toContain('source: default');
  });

  it('reports Camoufox as not installed, with the reason, in text output', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: { kind: 'chromium-launch', source: 'default', version: null, bundled: true },
      channelId: null,
    });
    await whichCmd.run([]);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('camoufox: not installed (The camoufox package is not installed or not resolvable.)');
  });

  it('reports the installed Camoufox version and binary in text output', async () => {
    launcherMock.describeInstall.mockResolvedValue({
      installed: true,
      version: '158.0.1-beta.41',
      executablePath: '/cache/camoufox/bin/camoufox',
      installDir: '/cache/camoufox',
    });
    resolverMock.resolveRecord.mockReturnValue({
      record: { kind: 'firefox-launch', source: 'default', version: null, executablePath: null, channel: 'camoufox' },
      channelId: 'camoufox',
    });
    await whichCmd.run([]);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('camoufox: 158.0.1-beta.41 (/cache/camoufox/bin/camoufox)');
    expect(launcherMock.describeInstall).toHaveBeenCalledWith(process.env);
  });

  it('--json carries the Camoufox install state', async () => {
    launcherMock.describeInstall.mockResolvedValue({
      installed: true,
      version: '158.0.1-beta.41',
      executablePath: '/cache/camoufox/bin/camoufox',
      installDir: '/cache/camoufox',
    });
    resolverMock.resolveRecord.mockReturnValue({
      record: { kind: 'firefox-launch', source: 'default', version: null, executablePath: null, channel: 'camoufox' },
      channelId: 'camoufox',
    });
    await whichCmd.run(['--json']);
    const parsed = JSON.parse(stdoutSpy.mock.calls.map((c) => c[0]).join(''));
    expect(parsed.camoufox).toEqual({
      installed: true,
      version: '158.0.1-beta.41',
      executablePath: '/cache/camoufox/bin/camoufox',
    });
  });

  it('--json reports camoufox installed=false with the reason', async () => {
    resolverMock.resolveRecord.mockReturnValue({
      record: { kind: 'chromium-launch', source: 'default', version: null, bundled: true },
      channelId: null,
    });
    await whichCmd.run(['--json']);
    const parsed = JSON.parse(stdoutSpy.mock.calls.map((c) => c[0]).join(''));
    expect(parsed.camoufox).toEqual({
      installed: false,
      version: null,
      executablePath: null,
      reason: 'The camoufox package is not installed or not resolvable.',
    });
  });

  describe('bundled Chromium', () => {
    const bundledRecord = {
      kind: 'chromium-launch', source: 'probe', version: null, channel: null, executablePath: null, bundled: true,
    };

    it('--json reports the pinned build path, revision and install state', async () => {
      resolverMock.resolveRecord.mockReturnValue({ record: bundledRecord, channelId: 'playwright-chromium' });
      const code = await whichCmd.run(['--json']);
      expect(code).toBe(0);
      const parsed = JSON.parse(stdoutSpy.mock.calls.map((c) => c[0]).join(''));
      expect(parsed.record).toMatchObject({
        kind: 'chromium-launch',
        bundled: true,
        browser: 'chromium-headless-shell',
        executablePath: BUNDLED.executablePath,
        revision: '1234',
        version: '151.0.7922.34',
        playwrightVersion: '1.62.1',
        browsersPath: '/pw',
        installed: true,
      });
    });

    it('reports the path even when the build is not installed yet', async () => {
      bundledMock.describeBundledChromium.mockResolvedValue({ ...BUNDLED, installed: false });
      resolverMock.resolveRecord.mockReturnValue({ record: bundledRecord, channelId: 'playwright-chromium' });
      await whichCmd.run(['--json']);
      const parsed = JSON.parse(stdoutSpy.mock.calls.map((c) => c[0]).join(''));
      expect(parsed.record.executablePath).toBe(BUNDLED.executablePath);
      expect(parsed.record.installed).toBe(false);
    });

    it('text output carries path, revision and install state', async () => {
      resolverMock.resolveRecord.mockReturnValue({ record: bundledRecord, channelId: 'playwright-chromium' });
      await whichCmd.run([]);
      const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
      expect(out).toContain(`executablePath: ${BUNDLED.executablePath}`);
      expect(out).toContain('revision: 1234');
      expect(out).toContain('version: 151.0.7922.34');
      expect(out).toContain('installed: true');
    });

    it('does not look up the bundled build for other browsers', async () => {
      resolverMock.resolveRecord.mockReturnValue({
        record: { kind: 'firefox-launch', source: 'default', version: null, executablePath: null, channel: 'camoufox' },
        channelId: 'camoufox',
      });
      await whichCmd.run(['--json']);
      expect(bundledMock.describeBundledChromium).not.toHaveBeenCalled();
    });

    it('still answers when the bundled build cannot be described', async () => {
      bundledMock.describeBundledChromium.mockRejectedValue(new Error('no registry'));
      resolverMock.resolveRecord.mockReturnValue({ record: bundledRecord, channelId: 'playwright-chromium' });
      const code = await whichCmd.run(['--json']);
      expect(code).toBe(0);
      const parsed = JSON.parse(stdoutSpy.mock.calls.map((c) => c[0]).join(''));
      expect(parsed.record.executablePath).toBeNull();
      expect(parsed.record.error).toContain('no registry');
    });
  });
});
