/**
 * Playwright's pinned Chromium build: describe it and install it.
 *
 * `BROWSER_CHANNEL=playwright-chromium` (and the default without Camoufox)
 * launches headless through Playwright, which runs `chromium-headless-shell`
 * at the exact revision the bundled playwright-core pins. That plain binary is
 * the only build this module installs: the full Chromium (Chrome for Testing)
 * is a signed macOS .app bundle, and a hard-killed headless run of one leaves
 * a multi-GB code-sign clone in the per-user temp dir; headless-shell does not.
 *
 * The installer is playwright-core's own registry, loaded in-process from
 * `playwright-core/lib/coreBundle` (a subpath in its package `exports`, but
 * not documented API). The `playwright` pin is exact and the contract test in
 * test/unit/browser/bundled-chromium.test.js loads the real registry, so a
 * Playwright bump that changes it fails there first. In-process (rather than
 * running playwright-core's CLI as a child) is what works from the standalone
 * binary: there `process.execPath` is ibr, so neither `node cli.js` nor a
 * second copy of playwright-core is available. Playwright forks
 * `process.execPath` for its download worker either way; isDownloadWorker()
 * lets the standalone binary serve that fork.
 *
 * The registry reads PLAYWRIGHT_BROWSERS_PATH itself, when first loaded.
 */

import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';

/** Playwright's name for the build ibr installs. */
export const BUNDLED_BROWSER = 'chromium-headless-shell';

const WORKER_ENTRY = ['lib', 'entry', 'oopBrowserDownload.js'];

/**
 * Load the bundled playwright-core registry.
 * @returns {Promise<{registry: object, playwrightVersion: string,
 *   markerFilePath: (dir: string) => string, runDownloadWorker: () => void}>}
 */
export async function loadPlaywrightRegistry() {
  const mod = await import('playwright-core/lib/coreBundle');
  const core = mod.default ?? mod;
  return {
    registry: core.registry.registry,
    playwrightVersion: core.getPlaywrightVersion(),
    markerFilePath: core.registry.browserDirectoryToMarkerFilePath,
    runDownloadWorker: core.registry.runOopDownloadBrowserMain,
  };
}

function findShell(core) {
  const exe = core.registry.findExecutable(BUNDLED_BROWSER);
  if (!exe) throw new Error(`playwright-core ${core.playwrightVersion} does not know "${BUNDLED_BROWSER}"`);
  return exe;
}

function describeExe(core, exe) {
  const executablePath = exe.executablePath();
  return {
    browser: BUNDLED_BROWSER,
    revision: exe.revision,
    browserVersion: exe.browserVersion,
    playwrightVersion: core.playwrightVersion,
    executablePath,
    browsersPath: path.dirname(exe.directory),
    installed: fs.existsSync(executablePath) && fs.existsSync(core.markerFilePath(exe.directory)),
  };
}

/**
 * Describe the pinned build without installing or launching anything.
 *
 * @param {object} [opts]
 * @param {() => Promise<object>} [opts.loadRegistry]
 * @returns {Promise<{browser: string, revision: string, browserVersion: string,
 *   playwrightVersion: string, executablePath: string, browsersPath: string,
 *   installed: boolean}>}
 */
export async function describeBundledChromium({ loadRegistry = loadPlaywrightRegistry } = {}) {
  const core = await loadRegistry();
  return describeExe(core, findShell(core));
}

function pullError(step, err) {
  const e = new Error(err?.message ?? String(err), { cause: err });
  e.step = step;
  return e;
}

/** Run fn with console.log sent to stderr: the installer logs progress there. */
async function withLogOnStderr(fn) {
  const original = console.log;
  console.log = (...args) => process.stderr.write(format(...args) + '\n');
  try {
    return await fn();
  } finally {
    console.log = original;
  }
}

/**
 * Install the pinned build if it is absent; a present build is left alone.
 * Other cached browsers are never removed (Playwright's cache GC is off).
 *
 * @param {object} [opts]
 * @param {boolean} [opts.withDeps]  also install system dependencies (Linux,
 *   Windows; Playwright skips macOS), whether or not the build was present
 * @param {() => Promise<object>} [opts.loadRegistry]
 * @returns {Promise<object>} describeBundledChromium() fields plus
 *   status: 'present' | 'installed'
 * @throws {Error & {step: 'deps' | 'install'}}
 */
export async function pullBundledChromium({ withDeps = false, loadRegistry = loadPlaywrightRegistry } = {}) {
  const core = await loadRegistry();
  const exe = findShell(core);

  if (withDeps) {
    try {
      await withLogOnStderr(() => core.registry.installDeps([exe], false));
    } catch (err) {
      throw pullError('deps', err);
    }
  }

  const before = describeExe(core, exe);
  if (before.installed) return { ...before, status: 'present' };

  try {
    await withLogOnStderr(() => core.registry.install([exe], { gc: false }));
  } catch (err) {
    throw pullError('install', err);
  }

  const after = describeExe(core, exe);
  if (!after.installed) {
    throw pullError('install', new Error(`installer finished but ${after.executablePath} is missing`));
  }
  return { ...after, status: 'installed' };
}

/**
 * Is this process Playwright's download worker, forked from the standalone
 * binary? Playwright forks `process.execPath` with its worker script path and
 * an IPC channel; in the standalone binary that path names ibr itself.
 *
 * @param {string[]} argv
 * @param {boolean} hasIpc
 * @returns {boolean}
 */
export function isDownloadWorker(argv, hasIpc) {
  if (!hasIpc) return false;
  return argv.slice(1, 3).some((arg) => {
    const parts = String(arg).split(/[\\/]/);
    return parts.slice(-WORKER_ENTRY.length).join('/') === WORKER_ENTRY.join('/');
  });
}

/**
 * In the standalone binary, serve Playwright's download worker fork: run the
 * worker loop and report true so the caller skips the normal CLI.
 *
 * @param {object} [opts]
 * @param {boolean} opts.sea  running as the standalone binary
 * @param {string[]} [opts.argv]
 * @param {boolean} [opts.hasIpc]
 * @param {() => Promise<object>} [opts.loadRegistry]
 * @returns {Promise<boolean>}
 */
export async function serveDownloadWorker({
  sea,
  argv = process.argv,
  hasIpc = typeof process.send === 'function',
  loadRegistry = loadPlaywrightRegistry,
} = {}) {
  if (!sea || !isDownloadWorker(argv, hasIpc)) return false;
  (await loadRegistry()).runDownloadWorker();
  return true;
}
