/**
 * Unit tests for src/commands/browser/list.js
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const registryMock = vi.hoisted(() => ({
  listEntries: vi.fn(),
  getEntry: vi.fn(),
  NATIVE_CHANNELS: new Set(['chrome', 'msedge']),
  canonicalizeChannel: (s) => s,
}));

const cacheMock = vi.hoisted(() => ({
  listVersions: vi.fn(),
}));

vi.mock('../../../../src/browser/registry.js', () => registryMock);
const launcherMock = vi.hoisted(() => ({
  describeInstall: vi.fn(),
}));

vi.mock('../../../../src/browser/cache.js', () => cacheMock);
vi.mock('../../../../src/browser/launchers/camoufox-launch.js', () => launcherMock);

let listCmd;
let stdoutSpy;
let stderrSpy;

beforeEach(async () => {
  vi.resetModules();
  registryMock.listEntries.mockReset();
  registryMock.getEntry.mockReset();
  cacheMock.listVersions.mockReset();
  launcherMock.describeInstall.mockReset().mockResolvedValue({
    installed: false,
    version: null,
    executablePath: null,
    installDir: null,
    reason: 'No Camoufox browser build is installed.',
  });
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  listCmd = await import('../../../../src/commands/browser/list.js');
});

afterEach(() => {
  vi.restoreAllMocks();
});

function setupRegistry(entries) {
  registryMock.listEntries.mockReturnValue(entries.map((e) => e.id));
  registryMock.getEntry.mockImplementation((id) => entries.find((e) => e.id === id) || null);
}

describe('browser list', () => {
  it('renders a text table by default', async () => {
    setupRegistry([
      {
        id: 'lightpanda',
        kind: 'cdp-server',
        downloadable: true,
        localProbe: { [process.platform]: ['/a', '/b'] },
      },
      {
        id: 'chrome',
        kind: 'chromium-launch',
        nativeChannel: 'chrome',
        downloadable: false,
        localProbe: { [process.platform]: [] },
      },
    ]);
    cacheMock.listVersions.mockImplementation(async (id) =>
      id === 'lightpanda' ? [{ version: '0.2.8' }, { version: '0.2.7' }] : [],
    );

    const code = await listCmd.run([]);
    expect(code).toBe(0);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('ID');
    expect(out).toContain('Kind');
    expect(out).toContain('lightpanda');
    expect(out).toContain('cdp-server');
    expect(out).toContain('yes');
    expect(out).toContain('0.2.8,0.2.7');
    expect(out).toContain('chrome');
    expect(out).toContain('native');
  });

  it('emits JSON with --json', async () => {
    setupRegistry([
      {
        id: 'lightpanda',
        kind: 'cdp-server',
        downloadable: true,
        localProbe: { [process.platform]: ['/a'] },
      },
    ]);
    cacheMock.listVersions.mockResolvedValue([{ version: '0.2.8' }]);

    const code = await listCmd.run(['--json']);
    expect(code).toBe(0);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    const parsed = JSON.parse(out);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]).toMatchObject({
      id: 'lightpanda',
      kind: 'cdp-server',
      downloadable: true,
      cachedVersions: ['0.2.8'],
    });
  });

  it('prints help with --help and exits 0', async () => {
    const code = await listCmd.run(['--help']);
    expect(code).toBe(0);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('Usage: ibr browser list');
  });

  it('survives cache.listVersions errors', async () => {
    setupRegistry([
      {
        id: 'brave',
        kind: 'chromium-launch',
        downloadable: false,
        localProbe: { [process.platform]: ['/x'] },
      },
    ]);
    cacheMock.listVersions.mockRejectedValue(new Error('boom'));
    const code = await listCmd.run([]);
    expect(code).toBe(0);
    const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
    expect(out).toContain('brave');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  describe('installer entries (camoufox)', () => {
    const camoufox = {
      id: 'camoufox',
      kind: 'firefox-launch',
      downloadable: false,
      installer: 'camoufox',
      launcher: 'camoufox-launch',
    };

    it('shows "not installed" when Camoufox is missing', async () => {
      setupRegistry([camoufox]);
      cacheMock.listVersions.mockResolvedValue([]);
      await listCmd.run([]);
      const out = stdoutSpy.mock.calls.map((c) => c[0]).join('');
      expect(out).toMatch(/camoufox\s+firefox-launch\s+no\s+installer\s+not installed/);
    });

    it('shows the installed version, and JSON carries installer + installed', async () => {
      launcherMock.describeInstall.mockResolvedValue({
        installed: true,
        version: '158.0.1-beta.41',
        executablePath: '/cache/camoufox/bin',
        installDir: '/cache/camoufox',
      });
      setupRegistry([camoufox]);
      cacheMock.listVersions.mockResolvedValue([]);

      await listCmd.run([]);
      const text = stdoutSpy.mock.calls.map((c) => c[0]).join('');
      expect(text).toMatch(/camoufox\s+firefox-launch\s+no\s+installer\s+158\.0\.1-beta\.41/);

      stdoutSpy.mockClear();
      await listCmd.run(['--json']);
      const rows = JSON.parse(stdoutSpy.mock.calls.map((c) => c[0]).join(''));
      expect(rows[0]).toMatchObject({
        id: 'camoufox',
        installer: 'camoufox',
        installed: { version: '158.0.1-beta.41', executablePath: '/cache/camoufox/bin' },
      });
    });

    it('does not inspect Camoufox when no installer entry is listed', async () => {
      setupRegistry([{ id: 'lightpanda', kind: 'cdp-server', downloadable: true, localProbe: [] }]);
      cacheMock.listVersions.mockResolvedValue([]);
      await listCmd.run([]);
      expect(launcherMock.describeInstall).not.toHaveBeenCalled();
    });
  });
});
