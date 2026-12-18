/**
 * Unit tests for `ibr browser pull playwright-chromium` (installer: 'playwright').
 *
 * The bundled playwright-core installer is mocked: these tests pin which build
 * is asked for, the idempotent skip, the version check, --with-deps, the JSON
 * events and the exit codes. Nothing downloads.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const entry = {
  id: 'playwright-chromium',
  kind: 'chromium-launch',
  bundled: true,
  downloadable: false,
  installer: 'playwright',
  launcher: 'playwright-launch',
};

const registryMock = vi.hoisted(() => ({
  listEntries: vi.fn(() => ['playwright-chromium']),
  getEntry: vi.fn(),
  canonicalizeChannel: vi.fn((s) => s),
}));

const bundledMock = vi.hoisted(() => ({
  describeBundledChromium: vi.fn(),
  pullBundledChromium: vi.fn(),
}));

const acquirerMock = vi.hoisted(() => ({ acquire: vi.fn() }));

vi.mock('../../../../src/browser/registry.js', () => registryMock);
vi.mock('../../../../src/browser/bundled-chromium.js', () => bundledMock);
vi.mock('../../../../src/browser/acquirer.js', () => acquirerMock);

const INFO = {
  browser: 'chromium-headless-shell',
  revision: '1234',
  browserVersion: '151.0.7922.34',
  playwrightVersion: '1.62.1',
  executablePath: '/pw/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  browsersPath: '/pw',
};

function pullError(step, message) {
  return Object.assign(new Error(message), { step });
}

let pullCmd;
let stdoutSpy;
let stderrSpy;

const stdout = () => stdoutSpy.mock.calls.map((c) => c[0]).join('');
const stderr = () => stderrSpy.mock.calls.map((c) => c[0]).join('');

beforeEach(async () => {
  vi.resetModules();
  registryMock.getEntry.mockReset().mockImplementation((id) => (id === entry.id ? entry : null));
  bundledMock.describeBundledChromium.mockReset().mockResolvedValue({ ...INFO, installed: false });
  bundledMock.pullBundledChromium.mockReset().mockResolvedValue({ ...INFO, installed: true, status: 'installed' });
  acquirerMock.acquire.mockReset();
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  pullCmd = await import('../../../../src/commands/browser/pull.js');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('browser pull playwright-chromium', () => {
  it('installs the pinned build through playwright-core, not the downloader', async () => {
    const code = await pullCmd.run(['playwright-chromium']);
    expect(code).toBe(0);
    expect(bundledMock.pullBundledChromium).toHaveBeenCalledWith({ withDeps: false });
    expect(acquirerMock.acquire).not.toHaveBeenCalled();
    expect(stdout()).toContain('pulled playwright-chromium (chromium-headless-shell r1234, Chromium 151.0.7922.34)');
    expect(stdout()).toContain(INFO.executablePath);
  });

  it('--json emits a complete event with path and revision', async () => {
    const code = await pullCmd.run(['playwright-chromium', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout().trim())).toEqual({
      event: 'browser.pull.complete',
      channel: 'playwright-chromium',
      source: 'playwright',
      browser: 'chromium-headless-shell',
      version: '151.0.7922.34',
      revision: '1234',
      playwrightVersion: '1.62.1',
      executablePath: INFO.executablePath,
      browsersPath: '/pw',
      message: expect.stringContaining('pulled playwright-chromium'),
    });
  });

  it('a second pull with the revision present is a skipped event and exit 0', async () => {
    bundledMock.pullBundledChromium.mockResolvedValue({ ...INFO, installed: true, status: 'present' });
    const code = await pullCmd.run(['playwright-chromium', '--json']);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout().trim());
    expect(parsed).toMatchObject({
      event: 'browser.pull.skipped',
      channel: 'playwright-chromium',
      revision: '1234',
      executablePath: INFO.executablePath,
    });
    expect(parsed.message).toContain('already installed');
  });

  it('passes --with-deps through', async () => {
    await pullCmd.run(['playwright-chromium', '--with-deps']);
    expect(bundledMock.pullBundledChromium).toHaveBeenCalledWith({ withDeps: true });
  });

  it.each(['stable', 'latest', '1234', '151.0.7922.34'])('accepts version %s (the pin)', async (v) => {
    const code = await pullCmd.run(['playwright-chromium', v]);
    expect(code).toBe(0);
    expect(bundledMock.pullBundledChromium).toHaveBeenCalled();
  });

  it('refuses any other version with exit 2 and installs nothing', async () => {
    const code = await pullCmd.run(['playwright-chromium', '1200']);
    expect(code).toBe(2);
    expect(bundledMock.pullBundledChromium).not.toHaveBeenCalled();
    expect(stderr()).toContain('only the build this ibr pins');
    expect(stderr()).toContain('r1234');
  });

  it('refuses an unknown flag with exit 2', async () => {
    const code = await pullCmd.run(['playwright-chromium', '--force']);
    expect(code).toBe(2);
    expect(bundledMock.pullBundledChromium).not.toHaveBeenCalled();
    expect(stderr()).toContain('unknown flag "--force"');
  });

  it('exit 3 when the download fails', async () => {
    bundledMock.pullBundledChromium.mockRejectedValue(pullError('install', 'Download failure, code=1'));
    const code = await pullCmd.run(['playwright-chromium']);
    expect(code).toBe(3);
    expect(stderr()).toContain('failed to install chromium-headless-shell');
    expect(stderr()).toContain('Download failure, code=1');
  });

  it('exit 3 when system dependencies fail, naming that step', async () => {
    bundledMock.pullBundledChromium.mockRejectedValue(pullError('deps', 'apt-get failed'));
    const code = await pullCmd.run(['playwright-chromium', '--with-deps']);
    expect(code).toBe(3);
    expect(stderr()).toContain('failed to install system dependencies');
    expect(stderr()).toContain('apt-get failed');
  });

  it('exit 3 when the bundled installer cannot be loaded', async () => {
    bundledMock.describeBundledChromium.mockRejectedValue(new Error('Cannot find module playwright-core'));
    const code = await pullCmd.run(['playwright-chromium']);
    expect(code).toBe(3);
    expect(stderr()).toContain('Cannot find module playwright-core');
  });

  it('lists playwright-chromium among the pullable channels', async () => {
    const code = await pullCmd.run([]);
    expect(code).toBe(2);
    expect(stderr()).toContain('playwright-chromium');
  });
});
