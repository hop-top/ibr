import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

const { firefoxStub } = vi.hoisted(() => ({ firefoxStub: { name: () => 'firefox' } }));
vi.mock('playwright', () => ({ firefox: firefoxStub }));

import {
  loadCamoufox,
  probeInstalled,
  inspectInstall,
  launch,
  hostFingerprintOs,
  launchFileFor,
  locateCamoufox,
  describeInstall,
  globalNodeModulesRoots,
} from '../../../../src/browser/launchers/camoufox-launch.js';

const NODE_OK = '22.15.0';

let tmp;

function mkdirp(...parts) {
  const p = path.join(...parts);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function touch(p) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '');
  return p;
}

/** A camoufox cache dir with one build (darwin layout) and the fpgen model. */
function makeInstall({ fpgen = true, platform = 'darwin' } = {}) {
  const installDir = mkdirp(tmp, 'cache', 'camoufox');
  const buildDir = mkdirp(installDir, 'browsers', 'official', '158.0.1-beta.41-9038f86d');
  const bin = touch(path.join(buildDir, launchFileFor(platform)));
  if (fpgen) touch(path.join(installDir, 'fpgen', 'values.dat'));
  return { installDir, buildDir, bin };
}

function fakeModule({ installDir, builds = [], listThrows = null, browser } = {}) {
  return {
    INSTALL_DIR: installDir ?? path.join(tmp, 'nowhere'),
    listInstalled: vi.fn(() => {
      if (listThrows) throw listThrows;
      return builds;
    }),
    installedVerStr: vi.fn(() => '158.0.1-beta.41'),
    NewBrowser: vi.fn(async () => browser ?? { close: vi.fn().mockResolvedValue() }),
  };
}

function importerFor(mod) {
  return vi.fn(async (spec) => {
    if (spec === 'camoufox') return mod;
    throw Object.assign(new Error(`Cannot find package '${spec}'`), { code: 'ERR_MODULE_NOT_FOUND' });
  });
}

const absentImporter = () =>
  vi.fn(async (spec) => {
    throw Object.assign(new Error(`Cannot find package '${spec}'`), { code: 'ERR_MODULE_NOT_FOUND' });
  });

beforeEach(() => {
  // realpath: module resolution reports real paths (/private/var on macOS).
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-camoufox-test-')));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── loadCamoufox ────────────────────────────────────────────────────────────
describe('loadCamoufox()', () => {
  it('returns null on Node < 22.15 without importing', async () => {
    const importer = importerFor(fakeModule());
    expect(await loadCamoufox({ env: {}, importer, nodeVersion: '22.14.0' })).toBeNull();
    expect(await loadCamoufox({ env: {}, importer, nodeVersion: '20.20.2' })).toBeNull();
    expect(importer).not.toHaveBeenCalled();
  });

  it('accepts Node 22.15+ and later majors', async () => {
    const mod = fakeModule();
    expect(await loadCamoufox({ env: {}, importer: importerFor(mod), nodeVersion: '22.15.0' })).toBe(mod);
    expect(await loadCamoufox({ env: {}, importer: importerFor(mod), nodeVersion: '26.13.1' })).toBe(mod);
  });

  it('tries CAMOUFOX_MODULE_PATH first, importing the package main by file URL', async () => {
    const pkgDir = mkdirp(tmp, 'custom', 'camoufox');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'camoufox', main: 'dist/index.js' }));
    const main = touch(path.join(pkgDir, 'dist', 'index.js'));
    const mod = fakeModule();
    const importer = vi.fn(async (spec) => {
      if (spec === pathToFileURL(main).href) return mod;
      throw new Error(`unexpected ${spec}`);
    });

    const got = await loadCamoufox({ env: { CAMOUFOX_MODULE_PATH: pkgDir }, importer, nodeVersion: NODE_OK });
    expect(got).toBe(mod);
    expect(importer).toHaveBeenCalledTimes(1);
    expect(importer.mock.calls[0][0]).toBe(pathToFileURL(main).href);
  });

  it('falls back to a bare import when CAMOUFOX_MODULE_PATH does not resolve', async () => {
    const mod = fakeModule();
    const importer = importerFor(mod);
    const got = await loadCamoufox({
      env: { CAMOUFOX_MODULE_PATH: path.join(tmp, 'missing') },
      importer,
      nodeVersion: NODE_OK,
    });
    expect(got).toBe(mod);
    expect(importer).toHaveBeenCalledWith('camoufox');
  });

  it('falls back to <prefix>/lib/node_modules derived from the unresolved bin path', async () => {
    const prefix = mkdirp(tmp, 'prefix');
    const pkgDir = mkdirp(prefix, 'lib', 'node_modules', 'camoufox');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'camoufox', main: 'dist/index.js' }));
    const main = touch(path.join(pkgDir, 'dist', 'index.js'));
    const mod = fakeModule();
    const importer = vi.fn(async (spec) => {
      if (spec === pathToFileURL(main).href) return mod;
      throw Object.assign(new Error('not found'), { code: 'ERR_MODULE_NOT_FOUND' });
    });

    const got = await loadCamoufox({
      env: {},
      importer,
      nodeVersion: NODE_OK,
      argv1: path.join(prefix, 'bin', 'ibr'),
    });
    expect(got).toBe(mod);
    expect(importer.mock.calls.map((c) => c[0])).toEqual(['camoufox', pathToFileURL(main).href]);
  });

  it('falls back to the node_modules dir holding a local .bin shim', async () => {
    const nm = mkdirp(tmp, 'proj', 'node_modules');
    const pkgDir = mkdirp(nm, 'camoufox');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'camoufox', main: 'dist/index.js' }));
    const main = touch(path.join(pkgDir, 'dist', 'index.js'));
    const mod = fakeModule();
    const importer = vi.fn(async (spec) => {
      if (spec === pathToFileURL(main).href) return mod;
      throw Object.assign(new Error('not found'), { code: 'ERR_MODULE_NOT_FOUND' });
    });

    const got = await loadCamoufox({
      env: {},
      importer,
      nodeVersion: NODE_OK,
      argv1: path.join(nm, '.bin', 'ibr'),
    });
    expect(got).toBe(mod);
  });

  it('falls back to a global npm root when ibr runs from a checkout', async () => {
    const root = mkdirp(tmp, 'global', 'lib', 'node_modules');
    const pkgDir = mkdirp(root, 'camoufox');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'camoufox', main: 'dist/index.js' }));
    const main = touch(path.join(pkgDir, 'dist', 'index.js'));
    const mod = fakeModule();
    const importer = vi.fn(async (spec) => {
      if (spec === pathToFileURL(main).href) return mod;
      throw Object.assign(new Error('not found'), { code: 'ERR_MODULE_NOT_FOUND' });
    });

    const got = await locateCamoufox({
      env: {},
      importer,
      nodeVersion: NODE_OK,
      argv1: path.join(tmp, 'checkout', 'src', 'index.js'),
      globalRoots: [path.join(tmp, 'empty-root'), root],
    });
    expect(got.module).toBe(mod);
    expect(got.packageDir).toBe(pkgDir);
  });

  it('derives global npm roots from the node binary, npm prefix env and platform defaults', () => {
    const roots = globalNodeModulesRoots({
      execPath: '/opt/tools/node/22.15.0/bin/node',
      env: { npm_config_prefix: '/custom/prefix' },
      platform: 'darwin',
      realpath: (p) => p,
    });
    expect(roots).toContain('/opt/tools/node/22.15.0/lib/node_modules');
    expect(roots).toContain('/custom/prefix/lib/node_modules');
    expect(roots).toContain('/opt/homebrew/lib/node_modules');
    expect(roots).toContain('/usr/local/lib/node_modules');
    expect(new Set(roots).size).toBe(roots.length);

    const win = globalNodeModulesRoots({
      execPath: 'C:\\node\\node.exe',
      env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
      platform: 'win32',
      realpath: (p) => p,
    });
    expect(win).toContain('C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules');
    expect(win).toContain('C:\\node\\node_modules');
  });

  it('returns null when the module is absent everywhere', async () => {
    const importer = absentImporter();
    const got = await loadCamoufox({
      env: {},
      importer,
      nodeVersion: NODE_OK,
      argv1: path.join(tmp, 'prefix', 'bin', 'ibr'),
    });
    expect(got).toBeNull();
  });

  it('returns null when argv1 is missing', async () => {
    const got = await loadCamoufox({ env: {}, importer: absentImporter(), nodeVersion: NODE_OK, argv1: undefined });
    expect(got).toBeNull();
  });
});

// ── probeInstalled / inspectInstall ─────────────────────────────────────────
describe('probeInstalled()', () => {
  it('true when a listed build has its binary and the fpgen model exists', async () => {
    const { installDir, buildDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    const ok = await probeInstalled({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(ok).toBe(true);
  });

  it('never calls installedVerStr() (it can write config.json)', async () => {
    const { installDir, buildDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    await probeInstalled({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(mod.installedVerStr).not.toHaveBeenCalled();
    expect(mod.NewBrowser).not.toHaveBeenCalled();
  });

  it('false on Node < 22.15 and never imports', async () => {
    const { installDir, buildDir } = makeInstall();
    const importer = importerFor(fakeModule({ installDir, builds: [{ path: buildDir }] }));
    const ok = await probeInstalled({}, { importer, nodeVersion: '22.14.0', platform: 'darwin' });
    expect(ok).toBe(false);
    expect(importer).not.toHaveBeenCalled();
  });

  it('false when the module is unresolvable', async () => {
    makeInstall();
    const ok = await probeInstalled({}, { importer: absentImporter(), nodeVersion: NODE_OK, argv1: undefined });
    expect(ok).toBe(false);
  });

  it('false when no build is installed', async () => {
    const { installDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [] });
    expect(await probeInstalled({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' })).toBe(false);
  });

  it('false when listInstalled throws CamoufoxNotInstalled (or anything)', async () => {
    const { installDir } = makeInstall();
    const notInstalled = Object.assign(new Error('not installed'), { name: 'CamoufoxNotInstalled' });
    const mod1 = fakeModule({ installDir, listThrows: notInstalled });
    const mod2 = fakeModule({ installDir, listThrows: new TypeError('boom') });
    expect(await probeInstalled({}, { importer: importerFor(mod1), nodeVersion: NODE_OK })).toBe(false);
    expect(await probeInstalled({}, { importer: importerFor(mod2), nodeVersion: NODE_OK })).toBe(false);
  });

  it('false when the listed build lacks its binary', async () => {
    const { installDir } = makeInstall();
    const emptyBuild = mkdirp(installDir, 'browsers', 'official', 'empty');
    const mod = fakeModule({ installDir, builds: [{ path: emptyBuild, isActive: true }] });
    expect(await probeInstalled({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' })).toBe(false);
  });

  it('false when the fpgen model dir is missing (launch would fetch it)', async () => {
    const { installDir, buildDir } = makeInstall({ fpgen: false });
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    expect(await probeInstalled({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' })).toBe(false);
  });

  it('honours CAMOUFOX_FPGEN_DATA for the model dir', async () => {
    const { installDir, buildDir } = makeInstall({ fpgen: false });
    const model = mkdirp(tmp, 'model');
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    const ok = await probeInstalled(
      { CAMOUFOX_FPGEN_DATA: model },
      { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' },
    );
    expect(ok).toBe(true);
  });

  it('true with an existing CAMOUFOX_EXECUTABLE_PATH even when no build is listed', async () => {
    const { installDir } = makeInstall();
    const bin = touch(path.join(tmp, 'elsewhere', 'camoufox-bin'));
    const mod = fakeModule({ installDir, builds: [] });
    const ok = await probeInstalled(
      { CAMOUFOX_EXECUTABLE_PATH: bin },
      { importer: importerFor(mod), nodeVersion: NODE_OK },
    );
    expect(ok).toBe(true);
  });

  it('true with an existing explicit executablePath', async () => {
    const { installDir } = makeInstall();
    const bin = touch(path.join(tmp, 'explicit', 'camoufox-bin'));
    const mod = fakeModule({ installDir, builds: [] });
    const ok = await probeInstalled({}, { executablePath: bin, importer: importerFor(mod), nodeVersion: NODE_OK });
    expect(ok).toBe(true);
  });

  it('inspectInstall prefers the active build', async () => {
    const { installDir, buildDir } = makeInstall();
    const other = mkdirp(installDir, 'browsers', 'official', 'other');
    touch(path.join(other, launchFileFor('darwin')));
    const mod = fakeModule({
      installDir,
      builds: [{ path: other, isActive: false }, { path: buildDir, isActive: true }],
    });
    const info = await inspectInstall({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(info.installed).toBe(true);
    expect(info.executablePath).toBe(path.join(buildDir, launchFileFor('darwin')));
  });
});

describe('platform helpers', () => {
  it('launchFileFor maps each OS to the camoufox binary inside a build dir', () => {
    expect(launchFileFor('darwin')).toBe(path.join('Camoufox.app', 'Contents', 'MacOS', 'camoufox'));
    expect(launchFileFor('linux')).toBe('camoufox-bin');
    expect(launchFileFor('win32')).toBe('camoufox.exe');
  });

  it('hostFingerprintOs maps node platforms to camoufox os names', () => {
    expect(hostFingerprintOs('darwin')).toBe('macos');
    expect(hostFingerprintOs('win32')).toBe('windows');
    expect(hostFingerprintOs('linux')).toBe('linux');
    expect(hostFingerprintOs('freebsd')).toBe('linux');
  });
});

// ── launch ──────────────────────────────────────────────────────────────────
describe('launch()', () => {
  it('throws BROWSER_NOT_FOUND with the pull hint and never calls NewBrowser when not installed', async () => {
    const { installDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [] });
    const err = await launch({ env: {}, importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('BROWSER_NOT_FOUND');
    expect(err.message).toContain('ibr browser pull camoufox');
    expect(mod.NewBrowser).not.toHaveBeenCalled();
  });

  it('throws BROWSER_NOT_FOUND when the module is absent', async () => {
    const err = await launch({ env: {}, importer: absentImporter(), nodeVersion: NODE_OK, argv1: undefined })
      .catch((e) => e);
    expect(err.code).toBe('BROWSER_NOT_FOUND');
    expect(err.message).toContain('ibr browser pull camoufox');
  });

  it('throws BROWSER_NOT_FOUND on Node < 22.15', async () => {
    const { installDir, buildDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    const err = await launch({ env: {}, importer: importerFor(mod), nodeVersion: '22.14.0', platform: 'darwin' })
      .catch((e) => e);
    expect(err.code).toBe('BROWSER_NOT_FOUND');
    expect(err.message).toMatch(/22\.15/);
    expect(mod.NewBrowser).not.toHaveBeenCalled();
  });

  it('calls NewBrowser(firefox, ...) with a resolved executable_path, host os and launch keys; args dropped', async () => {
    const { installDir, buildDir } = makeInstall({ platform: 'linux' });
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    await launch({
      env: {},
      launchOptions: { headless: true, slowMo: 5, timeout: 1000, args: ['--no-sandbox'], channel: 'x' },
      importer: importerFor(mod),
      nodeVersion: NODE_OK,
      platform: 'linux',
    });
    expect(mod.NewBrowser).toHaveBeenCalledTimes(1);
    const [pw, opts] = mod.NewBrowser.mock.calls[0];
    expect(pw).toBe(firefoxStub);
    expect(opts).toEqual({
      headless: true,
      slowMo: 5,
      timeout: 1000,
      executable_path: path.join(buildDir, 'camoufox-bin'),
      os: 'linux',
    });
  });

  it('omits undefined slowMo/timeout and defaults headless to true', async () => {
    const { installDir, buildDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    await launch({ env: {}, importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(mod.NewBrowser.mock.calls[0][1]).toEqual({
      headless: true,
      executable_path: path.join(buildDir, launchFileFor('darwin')),
      os: 'macos',
    });
  });

  // Upstream fingerprint defaults unless the user opts into the faster start.
  it('passes canvas_noise only when CAMOUFOX_CANVAS_NOISE is true', async () => {
    const { installDir, buildDir } = makeInstall();
    const run = async (env) => {
      const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
      await launch({ env, importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
      return mod.NewBrowser.mock.calls[0][1];
    };
    expect(await run({ CAMOUFOX_CANVAS_NOISE: 'true' })).toMatchObject({ canvas_noise: true });
    expect(await run({ CAMOUFOX_CANVAS_NOISE: 'TRUE' })).toMatchObject({ canvas_noise: true });
    for (const env of [{}, { CAMOUFOX_CANVAS_NOISE: 'false' }, { CAMOUFOX_CANVAS_NOISE: '' }, { CAMOUFOX_CANVAS_NOISE: '1' }]) {
      expect(await run(env)).not.toHaveProperty('canvas_noise');
    }
  });

  // camoufox treats a missing headless as headed (`headless ??= false`), for its
  // host GPU probe launch too: an omitted value must never reach NewBrowser.
  it('passes headless: true when launchOptions carries headless undefined', async () => {
    const { installDir, buildDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    await launch({
      env: {},
      launchOptions: { headless: undefined, timeout: 30000 },
      importer: importerFor(mod),
      nodeVersion: NODE_OK,
      platform: 'darwin',
    });
    expect(mod.NewBrowser.mock.calls[0][1].headless).toBe(true);
  });

  it('keeps an explicit headless: false (interactive runs)', async () => {
    const { installDir, buildDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    await launch({
      env: {},
      launchOptions: { headless: false },
      importer: importerFor(mod),
      nodeVersion: NODE_OK,
      platform: 'darwin',
    });
    expect(mod.NewBrowser.mock.calls[0][1].headless).toBe(false);
  });

  it('prefers explicit executablePath, then CAMOUFOX_EXECUTABLE_PATH, then the listed build', async () => {
    const { installDir, buildDir } = makeInstall();
    const envBin = touch(path.join(tmp, 'env', 'camoufox'));
    const explicitBin = touch(path.join(tmp, 'explicit', 'camoufox'));
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    const deps = { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' };

    await launch({ env: { CAMOUFOX_EXECUTABLE_PATH: envBin }, executablePath: explicitBin, ...deps });
    await launch({ env: { CAMOUFOX_EXECUTABLE_PATH: envBin }, ...deps });
    await launch({ env: { CAMOUFOX_EXECUTABLE_PATH: path.join(tmp, 'gone') }, ...deps });

    const paths = mod.NewBrowser.mock.calls.map((c) => c[1].executable_path);
    expect(paths).toEqual([explicitBin, envBin, path.join(buildDir, launchFileFor('darwin'))]);
  });

  describe('stdout guard', () => {
    let stdoutSpy;
    let stderrSpy;

    beforeEach(() => {
      stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });

    afterEach(() => {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    });

    it('redirects stdout writes made during NewBrowser to stderr and restores stdout', async () => {
      const { installDir, buildDir } = makeInstall();
      const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
      const writeBefore = process.stdout.write;
      mod.NewBrowser.mockImplementation(async () => {
        process.stdout.write('Skipping unknown patch foo : bar\n');
        return { close: vi.fn() };
      });

      await launch({ env: {}, importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });

      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(stderrSpy).toHaveBeenCalledWith('Skipping unknown patch foo : bar\n');
      expect(process.stdout.write).toBe(writeBefore);
    });

    it('restores stdout when NewBrowser throws', async () => {
      const { installDir, buildDir } = makeInstall();
      const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
      const writeBefore = process.stdout.write;
      mod.NewBrowser.mockImplementation(async () => {
        process.stdout.write('Cleaning old data...\n');
        throw new Error('launch failed');
      });

      await expect(
        launch({ env: {}, importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' }),
      ).rejects.toThrow('launch failed');
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(process.stdout.write).toBe(writeBefore);
    });
  });

  it('returns a BrowserHandle { browser, context: null, close } whose close swallows errors', async () => {
    const { installDir, buildDir } = makeInstall();
    const browser = { close: vi.fn().mockRejectedValue(new Error('already closed')) };
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }], browser });
    const handle = await launch({ env: {}, importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(handle.browser).toBe(browser);
    expect(handle.context).toBeNull();
    await expect(handle.close()).resolves.toBeUndefined();
    expect(browser.close).toHaveBeenCalledOnce();
  });
});

// ── locateCamoufox / describeInstall ────────────────────────────────────────
function makePackage(dir) {
  const pkgDir = mkdirp(dir);
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'camoufox', main: 'dist/index.js', bin: { camoufox: 'dist/__main__.js' } }),
  );
  const main = touch(path.join(pkgDir, 'dist', 'index.js'));
  return { pkgDir, main };
}

describe('locateCamoufox()', () => {
  it('returns the module and its package dir for CAMOUFOX_MODULE_PATH', async () => {
    const { pkgDir, main } = makePackage(path.join(tmp, 'custom', 'camoufox'));
    const mod = fakeModule();
    const importer = vi.fn(async (spec) => {
      if (spec === pathToFileURL(main).href) return mod;
      throw new Error(`unexpected ${spec}`);
    });
    const got = await locateCamoufox({ env: { CAMOUFOX_MODULE_PATH: pkgDir }, importer, nodeVersion: NODE_OK });
    expect(got.module).toBe(mod);
    expect(got.packageDir).toBe(pkgDir);
    expect(got.packageJson.bin).toEqual({ camoufox: 'dist/__main__.js' });
  });

  it('derives the package dir of a bare import from the injected resolver', async () => {
    const { pkgDir, main } = makePackage(path.join(tmp, 'nm', 'camoufox'));
    const mod = fakeModule();
    const got = await locateCamoufox({
      env: {},
      importer: importerFor(mod),
      resolveBare: () => main,
      nodeVersion: NODE_OK,
      argv1: undefined,
    });
    expect(got.module).toBe(mod);
    expect(got.packageDir).toBe(pkgDir);
  });

  it('returns null when the module is absent', async () => {
    const got = await locateCamoufox({ env: {}, importer: absentImporter(), nodeVersion: NODE_OK, argv1: undefined });
    expect(got).toBeNull();
  });
});

describe('describeInstall()', () => {
  it('reports version (installedVerStr), binary path and install dir when installed', async () => {
    const { installDir, buildDir, bin } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    const got = await describeInstall({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(got).toEqual({ installed: true, version: '158.0.1-beta.41', executablePath: bin, installDir });
    expect(mod.installedVerStr).toHaveBeenCalledOnce();
  });

  it('reports not installed with a reason and never calls installedVerStr', async () => {
    const mod = fakeModule({ builds: [] });
    const got = await describeInstall({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(got.installed).toBe(false);
    expect(got.version).toBeNull();
    expect(got.reason).toMatch(/No Camoufox browser build/);
    expect(mod.installedVerStr).not.toHaveBeenCalled();
  });

  it('keeps installed=true with version null when installedVerStr throws', async () => {
    const { installDir, buildDir } = makeInstall();
    const mod = fakeModule({ installDir, builds: [{ path: buildDir, isActive: true }] });
    mod.installedVerStr.mockImplementation(() => { throw new Error('boom'); });
    const got = await describeInstall({}, { importer: importerFor(mod), nodeVersion: NODE_OK, platform: 'darwin' });
    expect(got.installed).toBe(true);
    expect(got.version).toBeNull();
  });

  it('reports the module as absent', async () => {
    const got = await describeInstall({}, { importer: absentImporter(), nodeVersion: NODE_OK, argv1: undefined });
    expect(got).toMatchObject({ installed: false, version: null, executablePath: null });
    expect(got.reason).toMatch(/not installed or not resolvable/);
  });
});
