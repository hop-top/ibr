/**
 * `ibr browser which` — print resolver decision for current env. Dry-run only.
 *
 * Calls resolver.resolveRecord(process.env), applies the implicit-default
 * policy (Camoufox installed or bundled Chromium), and prints the resolution
 * record along with the relevant env vars and the Camoufox install state.
 * When the choice is Playwright's bundled Chromium, the record also carries
 * the pinned chromium-headless-shell path, revision, versions and whether it
 * is installed (read from the bundled playwright-core; nothing is fetched).
 * NEVER launches a browser or downloads.
 *
 * Flags:
 *   --json   emit the record as JSON
 *
 * Implemented by: T-0032
 * Track: adopt-lightpanda
 */

import * as resolver from '../../browser/resolver.js';
import { describeInstall } from '../../browser/launchers/camoufox-launch.js';
import { describeBundledChromium } from '../../browser/bundled-chromium.js';

const HELP = [
  'Usage: ibr browser which [--json]',
  '',
  'Dry-run the browser resolver for the current env. Does not launch.',
  '',
  'Flags:',
  '  --json   Emit the resolution record as JSON',
  '',
].join('\n');

const RELEVANT_ENV = [
  'BROWSER_CHANNEL',
  'BROWSER_CDP_URL',
  'LIGHTPANDA_WS',
  'BROWSER_EXECUTABLE_PATH',
  'BROWSER_VERSION',
  'BROWSER_DOWNLOAD_URL',
];

/** Fill a bundled-Chromium record with the pinned build's details. */
async function withBundledDetails(record) {
  if (!record?.bundled) return record;
  try {
    const info = await describeBundledChromium();
    return {
      ...record,
      browser: info.browser,
      executablePath: info.executablePath,
      revision: info.revision,
      version: info.browserVersion,
      playwrightVersion: info.playwrightVersion,
      browsersPath: info.browsersPath,
      installed: info.installed,
    };
  } catch (err) {
    return { ...record, error: `cannot describe the bundled Chromium: ${err.message}` };
  }
}

function summarizeEnv(env) {
  const out = {};
  for (const k of RELEVANT_ENV) {
    if (env[k]) out[k] = env[k];
  }
  return out;
}

/**
 * Run the which subcommand.
 * @param {string[]} args
 * @returns {Promise<number>}
 */
export async function run(args = []) {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const json = args.includes('--json');

  const resolved = await resolver.applyDefaultPolicy(resolver.resolveRecord(process.env), process.env);
  const channelId = resolved.channelId;
  const record = await withBundledDetails(resolved.record);
  const envSummary = summarizeEnv(process.env);
  const camoufox = await describeInstall(process.env);
  const camoufoxJson = camoufox.installed
    ? { installed: true, version: camoufox.version, executablePath: camoufox.executablePath }
    : { installed: false, version: null, executablePath: null, reason: camoufox.reason };

  const isAcquireSentinel = record && record.kind === '__needs_acquire__';

  if (json) {
    const payload = {
      channel: channelId ?? null,
      record: isAcquireSentinel
        ? {
            kind: '__needs_acquire__',
            note: 'would download via acquirer',
            entry: record.entry
              ? {
                  id: record.entry.id,
                  kind: record.entry.kind,
                  downloadable: !!record.entry.downloadable,
                }
              : null,
          }
        : record,
      env: envSummary,
      camoufox: camoufoxJson,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return 0;
  }

  const lines = [];
  lines.push(`channel: ${channelId ?? '(none)'}`);
  if (isAcquireSentinel) {
    lines.push('kind: (would acquire)');
    lines.push('source: needs-acquire');
    lines.push('note: would download via acquirer');
    if (record.entry) {
      lines.push(`registry.id: ${record.entry.id}`);
      lines.push(`registry.kind: ${record.entry.kind}`);
      lines.push(`registry.downloadable: ${!!record.entry.downloadable}`);
    }
  } else {
    lines.push(`kind: ${record.kind ?? '(none)'}`);
    lines.push(`source: ${record.source ?? '(none)'}`);
    if (record.browser) lines.push(`browser: ${record.browser}`);
    if (record.revision != null) lines.push(`revision: ${record.revision}`);
    if (record.version != null) lines.push(`version: ${record.version}`);
    if (record.executablePath) lines.push(`executablePath: ${record.executablePath}`);
    if (record.installed != null) lines.push(`installed: ${record.installed}`);
    if (record.error) lines.push(`error: ${record.error}`);
    if (record.wsEndpoint) lines.push(`wsEndpoint: ${record.wsEndpoint}`);
  }

  lines.push(
    camoufox.installed
      ? `camoufox: ${camoufox.version ?? 'installed'} (${camoufox.executablePath})`
      : `camoufox: not installed (${camoufox.reason})`,
  );

  lines.push('');
  lines.push('env:');
  if (Object.keys(envSummary).length === 0) {
    lines.push('  (none of BROWSER_CHANNEL/BROWSER_CDP_URL/LIGHTPANDA_WS/BROWSER_EXECUTABLE_PATH set)');
  } else {
    for (const k of RELEVANT_ENV) {
      if (envSummary[k]) lines.push(`  ${k}=${envSummary[k]}`);
    }
  }

  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}
