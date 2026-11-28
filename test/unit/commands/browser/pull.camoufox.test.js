/**
 * Unit tests for `ibr browser pull camoufox` (installer: 'camoufox').
 *
 * camoufox is user-installed; ibr delegates the download to the package's own
 * fetch bin and never to its downloader.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';

const camoufoxEntry = {
  id: 'camoufox',
  kind: 'firefox-launch',
  downloadable: false,
  installer: 'camoufox',
  launcher: 'camoufox-launch',
};

const registryMock = vi.hoisted(() => ({
  listEntries: vi.fn(() => ['lightpanda', 'camoufox']),
  getEntry: vi.fn(),
  canonicalizeChannel: vi.fn((s) => s),
  NATIVE_CHANNELS: new Set(),
}));
const acquirerMock = vi.hoisted(() => ({ acquire: vi.fn() }));
const launcherMock = vi.hoisted(() => ({ locateCamoufox: vi.fn(), describeInstall: vi.fn() }));
const seaMock = vi.hoisted(() => ({ isSea: vi.fn(() => false) }));
const cpMock = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('../../../../src/browser/registry.js', () => registryMock);
vi.mock('../../../../src/browser/acquirer.js', () => acquirerMock);
vi.mock('../../../../src/browser/launchers/camoufox-launch.js', () => launcherMock);
vi.mock('node:sea', () => seaMock);
vi.mock('child_process', () => cpMock);

let pullCmd;
let stdoutSpy;
let stderrSpy;
let tmp;

function fakeChild(exitCode = 0) {
  const child = new EventEmitter();
  setImmediate(() => child.emit('close', exitCode, null));
  return child;
}

function located({ installDir } = {}) {
  const packageDir = path.join(tmp, 'node_modules', 'camoufox');
  return {
    module: { INSTALL_DIR: installDir ?? path.join(tmp, 'cache', 'camoufox') },
    packageDir,
    packageJson: { name: 'camoufox', bin: { camoufox: 'dist/__main__.js' } },
  };
}

const out = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
const err = () => stderrSpy.mock.calls.map((c) => String(c[0])).join('');

beforeEach(async () => {
  vi.resetModules();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-pull-camoufox-'));
  registryMock.getEntry.mockReset().mockImplementation((id) => (id === 'camoufox' ? camoufoxEntry : null));
  acquirerMock.acquire.mockReset();
  launcherMock.locateCamoufox.mockReset();
  launcherMock.describeInstall.mockReset().mockResolvedValue({
    installed: true,
    version: '158.0.1-beta.41',
    executablePath: '/cache/camoufox/bin',
    installDir: '/cache/camoufox',
  });
  seaMock.isSea.mockReset().mockReturnValue(false);
  cpMock.spawn.mockReset().mockImplementation(() => fakeChild(0));
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  pullCmd = await import('../../../../src/commands/browser/pull.js');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('browser pull camoufox', () => {
  it('runs the package fetch bin via process.execPath with stdout sent to stderr', async () => {
    launcherMock.locateCamoufox.mockResolvedValue(located());

    const code = await pullCmd.run(['camoufox']);

    expect(code).toBe(0);
    expect(acquirerMock.acquire).not.toHaveBeenCalled();
    expect(cpMock.spawn).toHaveBeenCalledOnce();
    const [cmd, args, opts] = cpMock.spawn.mock.calls[0];
    expect(cmd).toBe(process.execPath);
    expect(args).toEqual([path.join(tmp, 'node_modules', 'camoufox', 'dist', '__main__.js'), 'fetch']);
    expect(opts.stdio).toEqual(['inherit', 2, 2]);
    expect(out()).toContain('pulled camoufox@158.0.1-beta.41');
  });

  it('passes an explicit version through to camoufox fetch', async () => {
    launcherMock.locateCamoufox.mockResolvedValue(located());
    await pullCmd.run(['camoufox', 'official/158.0.1-beta.41']);
    expect(cpMock.spawn.mock.calls[0][1].slice(1)).toEqual(['fetch', 'official/158.0.1-beta.41']);
  });

  it('accepts a string bin field', async () => {
    const loc = located();
    loc.packageJson.bin = 'dist/cli.js';
    launcherMock.locateCamoufox.mockResolvedValue(loc);
    await pullCmd.run(['camoufox']);
    expect(cpMock.spawn.mock.calls[0][1][0]).toBe(path.join(loc.packageDir, 'dist', 'cli.js'));
  });

  it('--json emits a browser.pull.complete line', async () => {
    launcherMock.locateCamoufox.mockResolvedValue(located());
    await pullCmd.run(['camoufox', '--json']);
    expect(JSON.parse(out().trim())).toMatchObject({
      event: 'browser.pull.complete',
      channel: 'camoufox',
      version: '158.0.1-beta.41',
      source: 'camoufox-fetch',
      executablePath: '/cache/camoufox/bin',
    });
  });

  it('exits non-zero with both install commands when the module is not resolvable', async () => {
    launcherMock.locateCamoufox.mockResolvedValue(null);
    const code = await pullCmd.run(['camoufox']);
    expect(code).toBe(3);
    expect(cpMock.spawn).not.toHaveBeenCalled();
    expect(err()).toContain('npm i -g camoufox');
    expect(err()).toContain('camoufox fetch');
    expect(out()).toBe('');
  });

  it('does not spawn from a SEA binary; prints the install commands and exits non-zero', async () => {
    seaMock.isSea.mockReturnValue(true);
    launcherMock.locateCamoufox.mockResolvedValue(located());
    const code = await pullCmd.run(['camoufox']);
    expect(code).toBe(3);
    expect(cpMock.spawn).not.toHaveBeenCalled();
    expect(launcherMock.locateCamoufox).not.toHaveBeenCalled();
    expect(err()).toContain('npm i -g camoufox');
    expect(err()).toContain('camoufox fetch');
  });

  it('refuses when the install dir is non-empty and lacks .0.5_FLAG, and leaves it alone', async () => {
    const installDir = path.join(tmp, 'cache', 'camoufox');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'legacy.txt'), 'x');
    launcherMock.locateCamoufox.mockResolvedValue(located({ installDir }));

    const code = await pullCmd.run(['camoufox']);

    expect(code).toBe(3);
    expect(cpMock.spawn).not.toHaveBeenCalled();
    expect(err()).toContain(installDir);
    expect(err()).toContain('.0.5_FLAG');
    expect(fs.existsSync(path.join(installDir, 'legacy.txt'))).toBe(true);
  });

  it('spawns when the install dir carries .0.5_FLAG', async () => {
    const installDir = path.join(tmp, 'cache', 'camoufox');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'config.json'), '{}');
    fs.writeFileSync(path.join(installDir, '.0.5_FLAG'), '');
    launcherMock.locateCamoufox.mockResolvedValue(located({ installDir }));
    expect(await pullCmd.run(['camoufox'])).toBe(0);
    expect(cpMock.spawn).toHaveBeenCalledOnce();
  });

  it('spawns when the install dir is empty or absent', async () => {
    const installDir = path.join(tmp, 'cache', 'camoufox');
    fs.mkdirSync(installDir, { recursive: true });
    launcherMock.locateCamoufox.mockResolvedValue(located({ installDir }));
    expect(await pullCmd.run(['camoufox'])).toBe(0);
    launcherMock.locateCamoufox.mockResolvedValue(located({ installDir: path.join(tmp, 'absent') }));
    expect(await pullCmd.run(['camoufox'])).toBe(0);
    expect(cpMock.spawn).toHaveBeenCalledTimes(2);
  });

  it('exits 3 when camoufox fetch fails', async () => {
    launcherMock.locateCamoufox.mockResolvedValue(located());
    cpMock.spawn.mockImplementation(() => fakeChild(1));
    const code = await pullCmd.run(['camoufox']);
    expect(code).toBe(3);
    expect(err()).toContain('camoufox fetch');
    expect(out()).toBe('');
  });

  it('exits 3 when the package has no bin', async () => {
    const loc = located();
    loc.packageJson.bin = undefined;
    launcherMock.locateCamoufox.mockResolvedValue(loc);
    expect(await pullCmd.run(['camoufox'])).toBe(3);
    expect(cpMock.spawn).not.toHaveBeenCalled();
  });
});
