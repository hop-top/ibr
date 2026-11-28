/**
 * Camoufox launcher — `firefox-launch` kind backends.
 *
 * Camoufox (patched Firefox with fingerprint spoofing) is driven in-process
 * through the user's own `camoufox` npm install. ibr never depends on it:
 * the module is loaded lazily and every failure reads as "not installed".
 *
 * Install check never downloads: Camoufox's NewBrowser self-downloads the
 * browser (and may delete a legacy cache dir) when no `executable_path` is
 * given, and fetches its fingerprint model when that is missing. So:
 *   - installed = Node >= 22.15, module loads, a build binary exists, and
 *     the fingerprint model dir exists;
 *   - launch() always passes a resolved `executable_path`;
 *   - stdout writes during NewBrowser go to stderr (camoufox prints notices
 *     such as "Skipping unknown patch" with process.stdout.write).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';

import { firefox } from 'playwright';

const MIN_NODE = [22, 15];

const PULL_HINT =
  'Install it with `npm i -g camoufox && camoufox fetch` (or `ibr browser pull camoufox`).';

// Literal import('camoufox') so bundlers see the site (the SEA build keeps it
// external and rewrites it); other specifiers are resolved file URLs.
const defaultImporter = (spec) => (spec === 'camoufox' ? import('camoufox') : import(spec));

function nodeSupported(version) {
  const [major, minor] = String(version).split('.').map((n) => parseInt(n, 10) || 0);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

function exists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * Binary path inside a Camoufox build dir, per OS.
 * @param {string} [platform]
 */
export function launchFileFor(platform = os.platform()) {
  if (platform === 'darwin') return path.join('Camoufox.app', 'Contents', 'MacOS', 'camoufox');
  if (platform === 'win32') return 'camoufox.exe';
  return 'camoufox-bin';
}

/**
 * Camoufox fingerprint `os` for the host (fingerprint OS = host OS).
 * @param {string} [platform]
 */
export function hostFingerprintOs(platform = os.platform()) {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

/** node_modules dirs that may hold camoufox beside ibr as invoked. */
function anchorsFromArgv(argv1) {
  if (!argv1) return [];
  const binDir = path.dirname(argv1);
  const anchors = [];
  if (path.basename(binDir) === '.bin') anchors.push(path.dirname(binDir));
  anchors.push(path.join(path.dirname(binDir), 'lib', 'node_modules'));
  return anchors;
}

/**
 * Global npm `node_modules` dirs where `npm i -g camoufox` may have landed,
 * for ibr run from a checkout (not a sibling of the global install). Derived
 * without spawning npm: the node binary's prefix (as invoked and resolved),
 * an npm prefix from env, then per-platform defaults.
 */
export function globalNodeModulesRoots({
  execPath = process.execPath,
  env = process.env,
  platform = os.platform(),
  realpath = fs.realpathSync,
} = {}) {
  const roots = [];
  // Target platform's separators, not the host's (tests run cross-platform).
  const p = platform === 'win32' ? path.win32 : path.posix;
  const fromPrefix = (prefix) =>
    platform === 'win32' ? p.join(prefix, 'node_modules') : p.join(prefix, 'lib', 'node_modules');
  const fromBinary = (bin) =>
    fromPrefix(platform === 'win32' ? p.dirname(bin) : p.dirname(p.dirname(bin)));

  if (execPath) {
    roots.push(fromBinary(execPath));
    try { roots.push(fromBinary(realpath(execPath))); } catch { /* unresolved only */ }
  }
  for (const prefix of [env.npm_config_prefix, env.NPM_CONFIG_PREFIX]) {
    if (prefix) roots.push(fromPrefix(prefix));
  }
  if (platform === 'win32') {
    if (env.APPDATA) roots.push(p.join(env.APPDATA, 'npm', 'node_modules'));
  } else {
    if (platform === 'darwin') roots.push('/opt/homebrew/lib/node_modules');
    roots.push('/usr/local/lib/node_modules', '/usr/lib/node_modules');
  }
  return [...new Set(roots)];
}

const defaultResolveBare =(spec) => createRequire(import.meta.url).resolve(spec);

function resolveFrom(anchorDir, request) {
  return createRequire(path.join(anchorDir, 'noop.js')).resolve(request);
}

/** Nearest ancestor dir of `file` whose package.json is named camoufox. */
function packageDirOf(file) {
  let dir = path.dirname(file);
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && pkg.name === 'camoufox') return { packageDir: dir, packageJson: pkg };
    } catch {
      // keep walking
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Load the user-installed camoufox module and locate its package dir.
 *
 * Order: CAMOUFOX_MODULE_PATH (package dir), bare `import('camoufox')`,
 * then the node_modules dir containing ibr's unresolved bin path
 * (covers `npm link`ed ibr beside a global camoufox), then global npm
 * roots (covers ibr run from a checkout).
 * @param {string[]} [opts.globalRoots]  global node_modules dirs to try last
 *
 * @param {object}   [opts]
 * @param {object}   [opts.env]
 * @param {Function} [opts.importer]     (specifier) => Promise<module>
 * @param {Function} [opts.resolveBare]  (specifier) => file path of a bare import
 * @param {string}   [opts.nodeVersion]
 * @param {string}   [opts.argv1]
 * @returns {Promise<{module: object, packageDir: string|null, packageJson: object|null}|null>}
 */
export async function locateCamoufox({
  env = process.env,
  importer = defaultImporter,
  resolveBare = defaultResolveBare,
  nodeVersion = process.versions.node,
  argv1 = process.argv[1],
  globalRoots = globalNodeModulesRoots({ env }),
} = {}) {
  if (!nodeSupported(nodeVersion)) return null;

  const byFile = (resolveFile) => async () => {
    const file = resolveFile();
    return { mod: await importer(pathToFileURL(file).href), file };
  };
  const attempts = [];
  if (env.CAMOUFOX_MODULE_PATH) {
    const dir = path.resolve(env.CAMOUFOX_MODULE_PATH);
    attempts.push(byFile(() => resolveFrom(dir, dir)));
  }
  attempts.push(async () => {
    const mod = await importer('camoufox');
    let file = null;
    try { file = resolveBare('camoufox'); } catch { /* package dir unknown */ }
    return { mod, file };
  });
  for (const anchor of [...anchorsFromArgv(argv1), ...globalRoots]) {
    attempts.push(byFile(() => resolveFrom(anchor, 'camoufox')));
  }

  for (const attempt of attempts) {
    try {
      const { mod, file } = await attempt();
      if (mod && typeof mod.NewBrowser === 'function') {
        const pkg = file ? packageDirOf(file) : null;
        return { module: mod, packageDir: pkg?.packageDir ?? null, packageJson: pkg?.packageJson ?? null };
      }
    } catch {
      // try next layout
    }
  }
  return null;
}

/**
 * Load the user-installed camoufox module, or null. See locateCamoufox().
 * @returns {Promise<object|null>}
 */
export async function loadCamoufox(opts = {}) {
  return (await locateCamoufox(opts))?.module ?? null;
}

function listedBuildBinary(mod, platform) {
  let builds;
  try {
    builds = mod.listInstalled();
  } catch {
    return null; // CamoufoxNotInstalled or anything else: not installed
  }
  if (!Array.isArray(builds) || builds.length === 0) return null;
  const ordered = [...builds.filter((b) => b && b.isActive), ...builds.filter((b) => b && !b.isActive)];
  for (const build of ordered) {
    if (!build.path) continue;
    const bin = path.join(build.path, launchFileFor(platform));
    if (exists(bin)) return bin;
  }
  return null;
}

/**
 * Inspect the Camoufox install without side effects (no download, no
 * installedVerStr(), which can write camoufox's config.json).
 *
 * @param {object} [env]
 * @param {object} [opts]  executablePath plus loadCamoufox() deps and platform
 * @returns {Promise<{installed: boolean, reason?: string, executablePath?: string, module?: object}>}
 */
export async function inspectInstall(env = process.env, opts = {}) {
  const { executablePath, platform = os.platform(), nodeVersion = process.versions.node } = opts;
  if (!nodeSupported(nodeVersion)) {
    return { installed: false, reason: `Camoufox needs Node >= ${MIN_NODE.join('.')} (running ${nodeVersion}).` };
  }
  const mod = await loadCamoufox({ ...opts, env, nodeVersion });
  if (!mod) return { installed: false, reason: 'The camoufox package is not installed or not resolvable.' };

  const bin = [executablePath, env.CAMOUFOX_EXECUTABLE_PATH].find(exists) ?? listedBuildBinary(mod, platform);
  if (!bin) return { installed: false, reason: 'No Camoufox browser build is installed.', module: mod };

  const modelDir = env.CAMOUFOX_FPGEN_DATA || (mod.INSTALL_DIR ? path.join(mod.INSTALL_DIR, 'fpgen') : null);
  if (!exists(modelDir)) {
    return { installed: false, reason: 'The Camoufox fingerprint model is not installed.', module: mod };
  }
  return { installed: true, executablePath: bin, module: mod };
}

/**
 * Is Camoufox usable right now? Never downloads.
 * @param {object} [env]
 * @param {object} [opts]
 * @returns {Promise<boolean>}
 */
export async function probeInstalled(env = process.env, opts = {}) {
  try {
    return (await inspectInstall(env, opts)).installed;
  } catch {
    return false;
  }
}

/**
 * Install state for reporting (`ibr browser which` / `list`). Never downloads;
 * reads the version with installedVerStr() only once a build is known to be
 * present.
 *
 * @param {object} [env]
 * @param {object} [opts]  as inspectInstall()
 * @returns {Promise<{installed: boolean, version: string|null, executablePath: string|null, installDir: string|null, reason?: string}>}
 */
export async function describeInstall(env = process.env, opts = {}) {
  let info;
  try {
    info = await inspectInstall(env, opts);
  } catch (err) {
    info = { installed: false, reason: err.message };
  }
  const installDir = info.module?.INSTALL_DIR ?? null;
  if (!info.installed) {
    return { installed: false, version: null, executablePath: null, installDir, reason: info.reason };
  }
  let version = null;
  try {
    version = info.module.installedVerStr() ?? null;
  } catch {
    version = null;
  }
  return { installed: true, version, executablePath: info.executablePath, installDir };
}

function notInstalledError(reason) {
  const err = new Error(`Camoufox is not available: ${reason} ${PULL_HINT}`);
  err.code = 'BROWSER_NOT_FOUND';
  return err;
}

async function withStdoutToStderr(fn) {
  const original = process.stdout.write;
  process.stdout.write = (...args) => process.stderr.write(...args);
  try {
    return await fn();
  } finally {
    process.stdout.write = original;
  }
}

/**
 * Launch Camoufox via NewBrowser(firefox, ...) using ibr's own Playwright.
 *
 * @param {object} args
 * @param {string} [args.executablePath]  explicit binary (BROWSER_EXECUTABLE_PATH)
 * @param {object} [args.launchOptions]   headless (default true) / slowMo / timeout used; args dropped
 * @param {object} [args.env]
 * @returns {Promise<{browser: import('playwright').Browser, context: null, close: () => Promise<void>}>}
 */
export async function launch({ executablePath, launchOptions = {}, env = process.env, ...deps } = {}) {
  const platform = deps.platform ?? os.platform();
  const info = await inspectInstall(env, {
    ...deps,
    platform,
    executablePath: executablePath ?? launchOptions.executablePath,
  });
  if (!info.installed) throw notInstalledError(info.reason);

  // camoufox reads a missing headless as headed (for its host GPU probe
  // launch too); ibr's default is headless, as with Playwright's Chromium.
  const opts = { headless: launchOptions.headless ?? true };
  for (const key of ['slowMo', 'timeout']) {
    if (launchOptions[key] !== undefined) opts[key] = launchOptions[key];
  }
  opts.executable_path = info.executablePath;
  opts.os = hostFingerprintOs(platform);
  // Opt-in: skips camoufox's host GPU probe launch (first launch per process
  // ~2 s instead of 8-14 s) at the cost of a randomised canvas signal.
  if (env.CAMOUFOX_CANVAS_NOISE?.toLowerCase() === 'true') opts.canvas_noise = true;

  const browser = await withStdoutToStderr(() => info.module.NewBrowser(firefox, opts));

  return {
    browser,
    context: null,
    close: async () => {
      try { await browser.close(); } catch { /* already closed */ }
    },
  };
}
