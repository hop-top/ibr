/**
 * `ibr browser pull [channel] [version]` — pre-warm browser cache.
 *
 * Behavior:
 *   - Looks up registry entry for `channel`. If missing or not downloadable,
 *     prints an error listing downloadable entries and exits with code 4 / 2.
 *   - Delegates to acquirer.acquire(entry, { env, version }) which runs the
 *     probe → cache → download chain. If a local probe satisfies the request
 *     we report it ("local install found; nothing to pull") rather than
 *     forcing a download (a future --force flag may override this).
 *   - Entries with `installer: 'camoufox'` skip ibr's downloader: the
 *     user-installed camoufox package's own fetch bin runs instead, with its
 *     stdout sent to stderr. Without the package (or from a SEA binary) the
 *     command prints the install commands and exits 3.
 *   - `installer: 'playwright'` (playwright-chromium) installs the
 *     chromium-headless-shell revision the bundled playwright-core pins, and
 *     only that build, into PLAYWRIGHT_BROWSERS_PATH (or Playwright's default
 *     cache). Present already: nothing is done. `--with-deps` also installs
 *     the system packages it needs (Linux; Playwright's own deps installer).
 *
 * Exit codes:
 *   0  success (installed, or already present)
 *   2  bad args (missing channel, unknown flag, channel not pullable,
 *      a playwright-chromium version other than the pin)
 *   3  download / install / system-dependency failure
 *   4  unknown registry entry
 *
 * Implemented by: T-0032
 * Track: adopt-lightpanda
 */

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { isSea } from 'node:sea';

import * as registry from '../../browser/registry.js';
import * as acquirer from '../../browser/acquirer.js';
import { describeBundledChromium, pullBundledChromium } from '../../browser/bundled-chromium.js';

const HELP = [
  'Usage: ibr browser pull <channel> [version] [--json] [--with-deps]',
  '',
  'Pre-warm the browser cache for the given registry channel.',
  '',
  'Arguments:',
  '  channel    Registry id (e.g. "lightpanda", "camoufox", "playwright-chromium").',
  '             Must be downloadable or have its own installer (camoufox runs',
  '             `camoufox fetch`; playwright-chromium uses the bundled Playwright).',
  '  version    "stable" (default), "nightly", "latest", or exact version',
  '             (camoufox: a camoufox fetch spec such as official/158.0.1-beta.41;',
  '             playwright-chromium: only its pinned revision or Chromium version)',
  '',
  'Flags:',
  '  --json       Emit a JSON result line on success',
  '  --with-deps  playwright-chromium: also install system dependencies (Linux)',
  '',
  'playwright-chromium installs chromium-headless-shell at the revision the',
  "bundled Playwright pins, into PLAYWRIGHT_BROWSERS_PATH or Playwright's default",
  'cache. When that revision is already installed nothing is done (exit 0).',
  '',
  'Exit codes: 0 done or already present, 2 bad arguments, 3 install failed,',
  '4 unknown channel.',
  '',
].join('\n');

const KNOWN_FLAGS = new Set(['--json', '--with-deps']);

function downloadableIds() {
  return registry
    .listEntries()
    .map((id) => registry.getEntry(id))
    .filter((e) => e && (e.downloadable || e.installer))
    .map((e) => e.id);
}

const CAMOUFOX_INSTALL = 'Install Camoufox with:\n  npm i -g camoufox\n  camoufox fetch\n';

function camoufoxBinPath(located) {
  const { packageDir, packageJson } = located;
  const bin = packageJson?.bin;
  const rel = typeof bin === 'string' ? bin : bin?.camoufox;
  return packageDir && rel ? path.join(packageDir, rel) : null;
}

/** camoufox fetch deletes a non-empty install dir that lacks its compat flag. */
function legacyInstallDir(installDir) {
  if (!installDir) return false;
  try {
    return fs.readdirSync(installDir).length > 0 && !fs.existsSync(path.join(installDir, '.0.5_FLAG'));
  } catch {
    return false;
  }
}

function runChild(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['inherit', 2, 2] });
    child.on('error', () => resolve(1));
    child.on('close', (code, signal) => resolve(signal ? 1 : code ?? 1));
  });
}

/**
 * `ibr browser pull camoufox`: delegate to the camoufox package's fetch bin.
 * @returns {Promise<number>}
 */
async function pullViaCamoufox(channelId, version, json) {
  if (isSea()) {
    process.stderr.write(
      `ibr browser pull: ${channelId} cannot be installed from the standalone binary. ${CAMOUFOX_INSTALL}`,
    );
    return 3;
  }

  const launcher = await import('../../browser/launchers/camoufox-launch.js');
  const located = await launcher.locateCamoufox();
  if (!located) {
    process.stderr.write(
      `ibr browser pull: the camoufox package is not installed (or needs Node >= 22.15). ${CAMOUFOX_INSTALL}`,
    );
    return 3;
  }

  const bin = camoufoxBinPath(located);
  if (!bin) {
    process.stderr.write(`ibr browser pull: cannot locate the camoufox fetch command. ${CAMOUFOX_INSTALL}`);
    return 3;
  }

  const installDir = located.module.INSTALL_DIR;
  if (legacyInstallDir(installDir)) {
    process.stderr.write(
      `ibr browser pull: ${installDir} holds data from an older Camoufox (no .0.5_FLAG file); ` +
        '`camoufox fetch` would delete the whole directory. Move or remove it yourself, then rerun.\n',
    );
    return 3;
  }

  const args = [bin, 'fetch'];
  if (version && version !== 'stable') args.push(version);
  const code = await runChild(process.execPath, args);
  if (code !== 0) {
    process.stderr.write(`ibr browser pull: camoufox fetch failed (exit ${code}).\n`);
    return 3;
  }

  const info = await launcher.describeInstall();
  const summary = `pulled ${channelId}@${info.version ?? 'unknown'} → ${info.executablePath ?? installDir}`;
  if (json) {
    process.stdout.write(
      JSON.stringify({
        event: 'browser.pull.complete',
        channel: channelId,
        version: info.version,
        source: 'camoufox-fetch',
        executablePath: info.executablePath,
        message: summary,
      }) + '\n',
    );
  } else {
    process.stdout.write(summary + '\n');
  }
  return 0;
}

const PINNED_ALIASES = new Set(['stable', 'latest']);

function bundledSummary(info) {
  return `chromium-headless-shell r${info.revision}, Chromium ${info.browserVersion}`;
}

/**
 * `ibr browser pull playwright-chromium`: install the pinned headless-shell
 * through the bundled playwright-core.
 * @returns {Promise<number>}
 */
async function pullViaPlaywright(channelId, version, { json, withDeps }) {
  let pinned;
  try {
    pinned = await describeBundledChromium();
  } catch (err) {
    process.stderr.write(`ibr browser pull: cannot load the bundled Playwright installer: ${err.message}\n`);
    return 3;
  }

  if (!PINNED_ALIASES.has(version) && version !== pinned.revision && version !== pinned.browserVersion) {
    process.stderr.write(
      `ibr browser pull: ${channelId} installs only the build this ibr pins ` +
        `(${bundledSummary(pinned)}, Playwright ${pinned.playwrightVersion}); got version "${version}".\n`,
    );
    return 2;
  }

  let result;
  try {
    result = await pullBundledChromium({ withDeps });
  } catch (err) {
    const what = err.step === 'deps' ? 'system dependencies for chromium-headless-shell' : 'chromium-headless-shell';
    process.stderr.write(`ibr browser pull: failed to install ${what}: ${err.message}\n`);
    return 3;
  }

  const present = result.status === 'present';
  const message = present
    ? `${channelId} already installed (${bundledSummary(result)}); nothing to pull (path: ${result.executablePath})`
    : `pulled ${channelId} (${bundledSummary(result)}) → ${result.executablePath}`;
  if (json) {
    process.stdout.write(
      JSON.stringify({
        event: present ? 'browser.pull.skipped' : 'browser.pull.complete',
        channel: channelId,
        source: 'playwright',
        browser: result.browser,
        version: result.browserVersion,
        revision: result.revision,
        playwrightVersion: result.playwrightVersion,
        executablePath: result.executablePath,
        browsersPath: result.browsersPath,
        message,
      }) + '\n',
    );
  } else {
    process.stdout.write(message + '\n');
  }
  return 0;
}

/**
 * Run the pull subcommand.
 * @param {string[]} args
 * @returns {Promise<number>}
 */
export async function run(args = []) {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }

  const unknownFlag = args.find((a) => a.startsWith('--') && !KNOWN_FLAGS.has(a));
  if (unknownFlag) {
    process.stderr.write(`ibr browser pull: unknown flag "${unknownFlag}". Run 'ibr browser pull --help'.\n`);
    return 2;
  }
  const json = args.includes('--json');
  const withDeps = args.includes('--with-deps');
  const positional = args.filter((a) => !a.startsWith('--'));
  const channelRaw = positional[0];
  const version = positional[1] || 'stable';

  if (!channelRaw) {
    const ids = downloadableIds();
    process.stderr.write(
      'ibr browser pull: missing <channel> argument. ' +
        `Downloadable channels: ${ids.length ? ids.join(', ') : '(none)'}\n`,
    );
    return 2;
  }

  const channelId = registry.canonicalizeChannel(channelRaw);
  const entry = registry.getEntry(channelId);
  if (!entry) {
    const ids = downloadableIds();
    process.stderr.write(
      `ibr browser pull: unknown channel "${channelRaw}". ` +
        `Downloadable channels: ${ids.length ? ids.join(', ') : '(none)'}\n`,
    );
    return 4;
  }
  if (entry.installer === 'playwright') {
    return pullViaPlaywright(channelId, version, { json, withDeps });
  }
  if (withDeps) {
    process.stderr.write(`ibr browser pull: --with-deps applies only to playwright-chromium.\n`);
    return 2;
  }
  if (entry.installer === 'camoufox') {
    return pullViaCamoufox(channelId, version, json);
  }
  if (!entry.downloadable) {
    const ids = downloadableIds();
    process.stderr.write(
      `ibr browser pull: channel "${channelId}" is not downloadable. ` +
        `Downloadable channels: ${ids.length ? ids.join(', ') : '(none)'}\n`,
    );
    return 2;
  }

  let result;
  try {
    result = await acquirer.acquire(entry, { env: process.env, version });
  } catch (err) {
    process.stderr.write(`ibr browser pull: failed to acquire ${channelId}@${version}: ${err.message}\n`);
    return 3;
  }

  if (result.source === 'probe') {
    const msg = `local install found for ${channelId}; nothing to pull (path: ${result.executablePath})`;
    if (json) {
      process.stdout.write(
        JSON.stringify({
          event: 'browser.pull.skipped',
          channel: channelId,
          source: 'probe',
          executablePath: result.executablePath,
          message: msg,
        }) + '\n',
      );
    } else {
      process.stdout.write(msg + '\n');
    }
    return 0;
  }

  const summary = `pulled ${channelId}@${result.version} → ${result.executablePath}`;
  if (json) {
    process.stdout.write(
      JSON.stringify({
        event: 'browser.pull.complete',
        channel: channelId,
        version: result.version,
        source: result.source,
        executablePath: result.executablePath,
        message: summary,
      }) + '\n',
    );
  } else {
    process.stdout.write(summary + '\n');
  }
  return 0;
}
