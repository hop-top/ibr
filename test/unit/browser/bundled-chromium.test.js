/**
 * Tests for bundled-chromium.js: describing and installing the Chromium build
 * the bundled playwright-core pins (chromium-headless-shell only).
 *
 * The installer is faked; nothing here downloads or launches a browser. One
 * test loads the real playwright-core registry in a child process to pin the
 * contract ibr relies on (path layout, revision, PLAYWRIGHT_BROWSERS_PATH).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BUNDLED_BROWSER,
  describeBundledChromium,
  pullBundledChromium,
  isDownloadWorker,
  serveDownloadWorker,
} from '../../../src/browser/bundled-chromium.js';

const require = createRequire(import.meta.url);
const MODULE_PATH = fileURLToPath(new URL('../../../src/browser/bundled-chromium.js', import.meta.url));

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-bundled-chromium-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A fake playwright-core registry over a temp browsers dir. */
function fakeCore({ installed = false, installWrites = true } = {}) {
  const makeExe = (name, dirName, rel) => {
    const directory = path.join(root, dirName);
    return {
      name,
      revision: '1234',
      browserVersion: '151.0.7922.34',
      directory,
      executablePath: () => path.join(directory, ...rel),
    };
  };
  const shell = makeExe(BUNDLED_BROWSER, 'chromium_headless_shell-1234', ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell']);
  const full = makeExe('chromium', 'chromium-1234', ['chrome-mac-arm64', 'Google Chrome for Testing.app']);

  const writeInstall = (exe) => {
    fs.mkdirSync(path.dirname(exe.executablePath()), { recursive: true });
    fs.writeFileSync(exe.executablePath(), '');
    fs.writeFileSync(path.join(exe.directory, 'INSTALLATION_COMPLETE'), '');
  };
  if (installed) writeInstall(shell);

  const registry = {
    findExecutable: vi.fn((name) => ({ [BUNDLED_BROWSER]: shell, chromium: full })[name]),
    install: vi.fn(async (executables) => {
      if (installWrites) for (const exe of executables) writeInstall(exe);
    }),
    installDeps: vi.fn(async () => {}),
  };
  const core = {
    registry,
    playwrightVersion: '1.62.1',
    markerFilePath: (dir) => path.join(dir, 'INSTALLATION_COMPLETE'),
  };
  return { core, shell, full, loadRegistry: async () => core };
}

describe('describeBundledChromium', () => {
  it('reports the pinned headless-shell path, revision and versions without installing', async () => {
    const { core, shell, loadRegistry } = fakeCore();
    const info = await describeBundledChromium({ loadRegistry });
    expect(info).toEqual({
      browser: 'chromium-headless-shell',
      revision: '1234',
      browserVersion: '151.0.7922.34',
      playwrightVersion: '1.62.1',
      executablePath: shell.executablePath(),
      browsersPath: root,
      installed: false,
    });
    expect(core.registry.findExecutable).toHaveBeenCalledWith('chromium-headless-shell');
    expect(core.registry.install).not.toHaveBeenCalled();
  });

  it('is installed only when both the binary and the completion marker exist', async () => {
    const { shell, loadRegistry } = fakeCore();
    fs.mkdirSync(path.dirname(shell.executablePath()), { recursive: true });
    fs.writeFileSync(shell.executablePath(), '');
    expect((await describeBundledChromium({ loadRegistry })).installed).toBe(false);
    fs.writeFileSync(path.join(shell.directory, 'INSTALLATION_COMPLETE'), '');
    expect((await describeBundledChromium({ loadRegistry })).installed).toBe(true);
  });
});

describe('pullBundledChromium', () => {
  it('installs chromium-headless-shell and nothing else, keeping other cached builds', async () => {
    const { core, shell, loadRegistry } = fakeCore();
    const result = await pullBundledChromium({ loadRegistry });

    expect(core.registry.install).toHaveBeenCalledTimes(1);
    const [executables, options] = core.registry.install.mock.calls[0];
    expect(executables).toEqual([shell]);
    expect(options).toEqual({ gc: false });
    expect(result).toMatchObject({
      status: 'installed',
      browser: 'chromium-headless-shell',
      revision: '1234',
      executablePath: shell.executablePath(),
      installed: true,
    });
  });

  it('does nothing when the pinned revision is already installed', async () => {
    const { core, loadRegistry } = fakeCore({ installed: true });
    const result = await pullBundledChromium({ loadRegistry });
    expect(core.registry.install).not.toHaveBeenCalled();
    expect(core.registry.installDeps).not.toHaveBeenCalled();
    expect(result.status).toBe('present');
  });

  it('withDeps installs system dependencies for headless-shell before the browser', async () => {
    const { core, shell, loadRegistry } = fakeCore();
    const order = [];
    core.registry.installDeps.mockImplementation(async () => order.push('deps'));
    const install = core.registry.install.getMockImplementation();
    core.registry.install.mockImplementation(async (...a) => {
      order.push('install');
      return install(...a);
    });

    await pullBundledChromium({ loadRegistry, withDeps: true });

    expect(core.registry.installDeps).toHaveBeenCalledWith([shell], false);
    expect(order).toEqual(['deps', 'install']);
  });

  it('withDeps still installs dependencies when the browser is present', async () => {
    const { core, loadRegistry } = fakeCore({ installed: true });
    const result = await pullBundledChromium({ loadRegistry, withDeps: true });
    expect(core.registry.installDeps).toHaveBeenCalledTimes(1);
    expect(core.registry.install).not.toHaveBeenCalled();
    expect(result.status).toBe('present');
  });

  it('fails at the deps step without installing when dependencies fail', async () => {
    const { core, loadRegistry } = fakeCore();
    core.registry.installDeps.mockRejectedValue(new Error('apt-get failed'));
    await expect(pullBundledChromium({ loadRegistry, withDeps: true })).rejects.toMatchObject({
      step: 'deps',
      message: expect.stringContaining('apt-get failed'),
    });
    expect(core.registry.install).not.toHaveBeenCalled();
  });

  it('fails at the install step when the installer throws', async () => {
    const { core, loadRegistry } = fakeCore();
    core.registry.install.mockRejectedValue(new Error('Download failure, code=1'));
    await expect(pullBundledChromium({ loadRegistry })).rejects.toMatchObject({
      step: 'install',
      message: expect.stringContaining('Download failure'),
    });
  });

  it('fails at the install step when the installer returns but the build is absent', async () => {
    const { loadRegistry } = fakeCore({ installWrites: false });
    await expect(pullBundledChromium({ loadRegistry })).rejects.toMatchObject({ step: 'install' });
  });

  it('routes installer console output to stderr so stdout stays machine-readable', async () => {
    const { core, loadRegistry } = fakeCore();
    const install = core.registry.install.getMockImplementation();
    core.registry.install.mockImplementation(async (...a) => {
      console.log('Downloading Chrome Headless Shell');
      return install(...a);
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const originalLog = console.log;

    await pullBundledChromium({ loadRegistry });

    expect(stdout.mock.calls.join('')).not.toContain('Downloading');
    expect(stderr.mock.calls.join('')).toContain('Downloading Chrome Headless Shell');
    expect(console.log).toBe(originalLog);
  });
});

describe('isDownloadWorker', () => {
  const entry = path.join('/x', 'node_modules', 'playwright-core', 'lib', 'entry', 'oopBrowserDownload.js');

  it('matches a forked Playwright download worker with an IPC channel', () => {
    expect(isDownloadWorker(['/usr/local/bin/ibr', '/usr/local/bin/ibr', entry], true)).toBe(true);
    expect(isDownloadWorker(['/usr/local/bin/ibr', entry], true)).toBe(true);
    expect(isDownloadWorker(['C:\\ibr.exe', 'C:\\x\\lib\\entry\\oopBrowserDownload.js'], true)).toBe(true);
  });

  it('does not match without IPC or for ordinary arguments', () => {
    expect(isDownloadWorker(['/usr/local/bin/ibr', entry], false)).toBe(false);
    expect(isDownloadWorker(['/usr/local/bin/ibr', 'browser', 'pull'], true)).toBe(false);
    expect(isDownloadWorker(['/usr/local/bin/ibr', 'snap', 'https://x', entry], true)).toBe(false);
  });
});

describe('serveDownloadWorker', () => {
  const entry = '/b/lib/entry/oopBrowserDownload.js';
  const fakeLoad = () => {
    const runDownloadWorker = vi.fn();
    return { runDownloadWorker, loadRegistry: vi.fn(async () => ({ runDownloadWorker })) };
  };

  it('in the standalone binary, hands a forked download worker to Playwright', async () => {
    const { runDownloadWorker, loadRegistry } = fakeLoad();
    const served = await serveDownloadWorker({ sea: true, argv: ['/bin/ibr', '/bin/ibr', entry], hasIpc: true, loadRegistry });
    expect(served).toBe(true);
    expect(runDownloadWorker).toHaveBeenCalledTimes(1);
  });

  it('does nothing outside the standalone binary or for ordinary runs', async () => {
    const { runDownloadWorker, loadRegistry } = fakeLoad();
    expect(await serveDownloadWorker({ sea: false, argv: ['/bin/ibr', entry], hasIpc: true, loadRegistry })).toBe(false);
    expect(await serveDownloadWorker({ sea: true, argv: ['/bin/ibr', 'browser', 'pull'], hasIpc: true, loadRegistry })).toBe(false);
    expect(loadRegistry).not.toHaveBeenCalled();
    expect(runDownloadWorker).not.toHaveBeenCalled();
  });
});

describe('real playwright-core registry', () => {
  it('resolves headless-shell under PLAYWRIGHT_BROWSERS_PATH at the pinned revision', () => {
    const coreDir = path.dirname(require.resolve('playwright-core/package.json'));
    const browsersJson = JSON.parse(fs.readFileSync(path.join(coreDir, 'browsers.json'), 'utf8'));
    const pinned = browsersJson.browsers.find((b) => b.name === 'chromium-headless-shell');
    const { version: playwrightVersion } = require('playwright/package.json');

    const script = `import { describeBundledChromium } from ${JSON.stringify(pathToFileURL(MODULE_PATH).href)};
      process.stdout.write(JSON.stringify(await describeBundledChromium()));`;
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: root },
      encoding: 'utf8',
      timeout: 20000,
    });
    expect(out.status, out.stderr).toBe(0);
    const info = JSON.parse(out.stdout);

    expect(info.browser).toBe('chromium-headless-shell');
    expect(info.revision).toBe(pinned.revision);
    expect(info.browserVersion).toBe(pinned.browserVersion);
    expect(info.playwrightVersion).toBe(playwrightVersion);
    expect(info.browsersPath).toBe(root);
    expect(info.executablePath.startsWith(path.join(root, `chromium_headless_shell-${pinned.revision}`))).toBe(true);
    expect(info.installed).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('the playwright-core ibr imports is the one playwright depends on', () => {
    const core = require('playwright-core/package.json');
    const pw = require('playwright/package.json');
    expect(core.version).toBe(pw.version);
    expect(pw.dependencies['playwright-core']).toBe(core.version);
    const own = require('../../../package.json');
    expect(own.dependencies['playwright-core']).toBe(own.dependencies.playwright);
  });
});
