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
 *
 * Exit codes:
 *   0  success
 *   2  bad args
 *   3  download / acquire failure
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

const HELP = [
  'Usage: ibr browser pull <channel> [version] [--json]',
  '',
  'Pre-warm the browser cache for the given registry channel.',
  '',
  'Arguments:',
  '  channel    Registry id (e.g. "lightpanda", "camoufox"). Must be downloadable',
  '             or have its own installer (camoufox runs `camoufox fetch`).',
  '  version    "stable" (default), "nightly", "latest", or exact version',
  '             (camoufox: a camoufox fetch spec such as official/158.0.1-beta.41)',
  '',
  'Flags:',
  '  --json     Emit a JSON result line on success',
  '',
].join('\n');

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

  const json = args.includes('--json');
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
