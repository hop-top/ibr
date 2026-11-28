/**
 * Browser resolution chain.
 *
 * Given an env, walk priority-ordered steps until one yields a resolution
 * record, then dispatch to the appropriate launcher.
 *
 * Chain order (see spec):
 *   1. BROWSER_EXECUTABLE_PATH → verbatim override
 *   2. BROWSER_CDP_URL (or deprecated LIGHTPANDA_WS) → connect-only  (T-0030)
 *   3. local probe → system install
 *   4. managed cache → ~/.cache/ibr/browsers/<channel>/<version>/   (T-0026)
 *   5. download → only if registry entry downloadable: true         (T-0026)
 *
 * Each step returns null (try next) or a resolution record:
 *   { kind, source, version, executablePath?, wsEndpoint?, channel? }
 *
 * Sections:
 *   [SECTION: CHAIN]              — chain step dispatch (T-0025)
 *   [SECTION: LIFECYCLE_DISPATCH] — pick launcher kind → module (T-0025 stub)
 *   [SECTION: EVENTS]             — NDJSON event emission (T-0025)
 *   [SECTION: PUBLIC_API]         — resolve() entry point
 *
 * Track: adopt-lightpanda
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import logger from '../utils/logger.js';
import { canonicalizeChannel, getEntry, listEntries, NATIVE_CHANNELS } from './registry.js';
import * as playwrightLaunch from './launchers/playwright-launch.js';
import * as acquirer from './acquirer.js';
import { infraManager } from './resolvers/InfraManager.js';
import {
  isKnownBroken,
  recordBroken,
  versionKey,
  detectPlaywrightVersion,
  fingerprintError,
} from './capability-manifest.js';
import { signature as buildSignature } from './capability-signature.js';
import * as chromiumFallback from './chromium-fallback.js';
import { applyDefaultPolicy, implicitDefaultResolution } from './default-policy.js';

export { applyDefaultPolicy } from './default-policy.js';

// ── [SECTION: CHAIN] ─────────────────────────────────────────────────────────
// T-0025: implement step 1 (exec-path) and step 3 (local probe).
// T-0026: implement step 4 (cache) and step 5 (download).
// T-0030: implement step 2 (cdp-url) + cdp-server lifecycle dispatch.

/**
 * Emit a deprecation NDJSON event to stderr. Best-effort; never throws.
 * @param {string} envName
 * @param {string} replacement
 */
function emitDeprecation(envName, replacement) {
  try {
    process.stderr.write(
      JSON.stringify({ event: 'browser.deprecation', env: envName, use: replacement }) + '\n',
    );
  } catch {
    // never fail on telemetry
  }
}

/**
 * Step 2: BROWSER_CDP_URL / LIGHTPANDA_WS — connect-only mode.
 * @param {object} env
 * @returns {object|null}
 */
function stepCdpUrl(env) {
  const cdpUrl = env.BROWSER_CDP_URL;
  if (cdpUrl) {
    return {
      kind: 'cdp-server',
      source: 'cdp-url',
      version: null,
      wsEndpoint: cdpUrl,
      channel: 'lightpanda',
    };
  }
  const legacy = env.LIGHTPANDA_WS;
  if (legacy) {
    emitDeprecation('LIGHTPANDA_WS', 'BROWSER_CDP_URL');
    return {
      kind: 'cdp-server',
      source: 'cdp-url',
      version: null,
      wsEndpoint: legacy,
      channel: 'lightpanda',
    };
  }
  return null;
}

/**
 * Step 1: BROWSER_EXECUTABLE_PATH override.
 *
 * Special cases: if BROWSER_CHANNEL=lightpanda is also set, treat the exec path
 * as a lightpanda binary and produce a cdp-server record (ibr-owned spawn);
 * if BROWSER_CHANNEL names a firefox-launch entry (camoufox), produce a
 * firefox-launch record with that path.
 *
 * @param {object} env
 * @returns {object|null}
 */
function stepExecPath(env) {
  const ep = env.BROWSER_EXECUTABLE_PATH;
  if (!ep) return null;
  const channelId = canonicalizeChannel(env.BROWSER_CHANNEL);
  if (channelId === 'lightpanda') {
    return {
      kind: 'cdp-server',
      source: 'exec-path',
      version: null,
      executablePath: ep,
      channel: 'lightpanda',
    };
  }
  if (getEntry(channelId)?.kind === 'firefox-launch') {
    return {
      kind: 'firefox-launch',
      source: 'exec-path',
      version: null,
      executablePath: ep,
      channel: channelId,
    };
  }
  return {
    kind: 'chromium-launch',
    source: 'exec-path',
    version: null,
    executablePath: ep,
    channel: null,
  };
}

/**
 * Expand a win32 relative path using %SystemDrive%.
 */
function expandWin32Path(rel) {
  if (path.isAbsolute(rel)) return rel;
  const drive = process.env.SystemDrive || 'C:';
  return path.join(drive + path.sep, rel);
}

/**
 * Probe a list of paths and return the first that exists.
 * Exposed for testing via dependency injection in step 3.
 * @param {string[]} candidates
 * @param {(p: string) => boolean} [exists]
 */
export function probePaths(candidates, exists = fs.existsSync) {
  for (const p of candidates) {
    try {
      if (exists(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Step 3: local probe via registry entry.localProbe.
 *
 * Native channels (no localProbe paths but nativeChannel set) short-circuit
 * to a `nativeChannel` resolution — Playwright resolves the path itself.
 *
 * @param {string|null} channelId  canonical id
 * @param {object}      [opts]
 * @param {string}      [opts.platform]
 * @param {(p: string) => boolean} [opts.exists]
 * @returns {object|null}
 */
function stepLocalProbe(channelId, { platform = os.platform(), exists = fs.existsSync } = {}) {
  if (!channelId) return null;

  const entry = getEntry(channelId);

  // Playwright's bundled build: Playwright resolves the pinned executable.
  if (entry?.bundled) {
    return {
      kind: 'chromium-launch',
      source: 'probe',
      version: null,
      channel: null,
      executablePath: null,
      bundled: true,
    };
  }

  // firefox-launch (camoufox): the launcher locates the installed build.
  if (entry?.kind === 'firefox-launch') {
    return {
      kind: 'firefox-launch',
      source: 'probe',
      version: null,
      channel: entry.id,
      executablePath: null,
    };
  }

  // Playwright-native fast path: pass channel through, no probe required.
  if (NATIVE_CHANNELS.has(channelId)) {
    return {
      kind: 'chromium-launch',
      source: 'probe',
      version: null,
      channel: entry?.nativeChannel ?? channelId,
      executablePath: null,
    };
  }

  if (!entry) {
    throw new Error(
      `Browser "${channelId}" is not a known registry entry. ` +
      `Supported values: ${listEntries().join(', ')}. ` +
      `Use BROWSER_EXECUTABLE_PATH to specify a custom path.`
    );
  }

  const platformCandidatesRaw = entry.localProbe?.[platform] ?? [];
  const platformCandidates = platform === 'win32'
    ? platformCandidatesRaw.map(expandWin32Path)
    : platformCandidatesRaw;

  if (platformCandidates.length === 0) {
    if (entry.downloadable) {
      // Defer to acquirer (cache/download) when no probe candidates exist.
      return null;
    }
    throw new Error(
      `Browser "${channelId}" is not supported on ${platform}. ` +
      `Supported values: ${listEntries().join(', ')}. ` +
      `Use BROWSER_EXECUTABLE_PATH to specify a custom path.`
    );
  }

  const found = probePaths(platformCandidates, exists);
  if (!found) {
    if (entry.downloadable) {
      // Defer to acquirer (cache/download).
      return null;
    }
    throw new Error(
      `Browser "${channelId}" not found on this system. Searched:\n` +
      platformCandidates.map(p => `  ${p}`).join('\n') + '\n' +
      `Install the browser or set BROWSER_EXECUTABLE_PATH to its executable.`
    );
  }

  // cdp-server entries (lightpanda) get a cdp-server record so dispatch
  // wires the spawner + connector instead of playwright.launch().
  if (entry.kind === 'cdp-server') {
    return {
      kind: 'cdp-server',
      source: 'probe',
      version: null,
      executablePath: found,
      channel: entry.id,
    };
  }

  return {
    kind: 'chromium-launch',
    source: 'probe',
    version: null,
    executablePath: found,
    channel: null,
  };
}

// ── [SECTION: LIFECYCLE_DISPATCH] ────────────────────────────────────────────
// T-0025: chromium-launch via static playwright-launch import.
// T-0030: cdp-server via lazy lightpanda-spawner + playwright-connect imports.
// firefox-launch: lazy camoufox-launch (loads the user's camoufox on demand).
//
// playwright-launch is statically imported to preserve test timing assumptions
// in test/unit/index.flags.test.js (lazy import would defer Playwright module
// load past flag-handling and break those tests). cdp-server launchers are
// lazy so vi.mock() in dispatch tests can substitute them at resolver-load
// time without forcing Playwright load on every chain test.
//
// Three lifecycle modes for cdp-server (all return BrowserHandle shape):
//   1. connect-only       (record.source === 'cdp-url') — user owns process
//   2. ibr-owned spawn    (probe / cache / download)    — ibr spawns + kills
// In all three, close() varies:
//   - connect-only:  browser.close() only  (disconnect; no kill)
//   - ibr-owned:     browser.close() + spawnHandle.kill()

// ibr's browserConfig keys are launch-level only; they don't apply to
// BrowserContext.newContext() (Playwright context options cover
// viewport/userAgent/locale/permissions/etc, not headless/slowMo/timeout).
// Split so the CDP connect path doesn't hand launch keys to newContext().
const LAUNCH_ONLY_KEYS = new Set([
  'headless',
  'slowMo',
  'timeout',
  'executablePath',
  'channel',
  'args',
]);
const INTERNAL_OVERRIDE_KEYS = new Set(['BROWSER_CHANNEL']);
function splitOverrides(overrides = {}) {
  const launchOptions = {};
  const contextOptions = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (INTERNAL_OVERRIDE_KEYS.has(k)) {
      continue;
    }
    if (LAUNCH_ONLY_KEYS.has(k)) {
      launchOptions[k] = v;
    } else {
      contextOptions[k] = v;
    }
  }
  return { launchOptions, contextOptions };
}

/**
 * Launch/connect per record.kind. The returned BrowserHandle carries `kind`
 * (the engine family) so callers can tell Chromium from Camoufox.
 */
async function dispatch(record, overrides, env) {
  const handle = await dispatchByKind(record, overrides, env);
  handle.kind = record.kind;
  return handle;
}

/** BROWSER_ARGS: extra Chromium flags from env (Chromium kinds only). */
function withBrowserArgs(launchOptions, env) {
  const extraArgs = env.BROWSER_ARGS ? env.BROWSER_ARGS.split(/\s+/).filter(Boolean) : [];
  if (!extraArgs.length) return launchOptions;
  return { ...launchOptions, args: [...(launchOptions.args || []), ...extraArgs] };
}

async function dispatchByKind(record, overrides, env) {
  const { launchOptions, contextOptions } = splitOverrides(overrides);

  if (record.kind === 'firefox-launch') {
    const camoufox = await import('./launchers/camoufox-launch.js');
    const handle = await camoufox.launch({
      executablePath: record.executablePath ?? undefined,
      launchOptions,
      env,
    });
    handle.ownership = 'launch';
    return handle;
  }

  if (record.kind === 'chromium-launch') {
    const handle = await playwrightLaunch.launch({
      executablePath: record.executablePath ?? undefined,
      channel: record.channel ?? undefined,
      launchOptions: withBrowserArgs(launchOptions, env),
    });
    handle.ownership = 'launch';
    return handle;
  }

  if (record.kind === 'cloud-server') {
    const connector = await import('./launchers/playwright-connect.js');
    const connected = await connector.connect({
      wsEndpoint: record.wsEndpoint,
      contextOptions,
    });
    connected.ownership = 'connect-cloud';
    return connected;
  }

  if (record.kind === 'cdp-server') {
    const connector = await import('./launchers/playwright-connect.js');

    if (record.source === 'cdp-url') {
      // Connect-only — user (or external daemon) owns the process.
      const connected = await connector.connect({
        wsEndpoint: record.wsEndpoint,
        contextOptions,
      });
      connected.ownership = 'connect-user';
      return connected;
    }

    // ibr-owned spawn (source: probe | cache | download | exec-path).
    if (!record.executablePath) {
      throw new Error(
        `resolver: cdp-server record missing executablePath (source=${record.source})`,
      );
    }
    const spawner = await import('./launchers/lightpanda-spawner.js');
    const spawnHandle = await spawner.spawn({
      binPath: record.executablePath,
      obeyRobots: env && env.OBEY_ROBOTS === 'true',
      env,
    });

    let connected;
    try {
      connected = await connector.connect({
        wsEndpoint: spawnHandle.wsEndpoint,
        contextOptions,
      });
    } catch (err) {
      try { spawnHandle.kill(); } catch { /* already gone */ }
      throw err;
    }

    return {
      browser: connected.browser,
      context: connected.context,
      ownership: 'spawn-ibr',
      spawnHandle,
      close: async () => {
        try { await connected.close(); } catch { /* disconnect may throw after child exit */ }
        try { spawnHandle.kill(); } catch { /* already dead */ }
      },
    };
  }

  throw new Error(`Unsupported backend kind: ${record.kind}`);
}

// ── [SECTION: EVENTS] ────────────────────────────────────────────────────────
// NDJSON event emission helper. Writes JSON line to stderr matching ibr's
// existing agent contract.

/**
 * Emit a `browser.resolved` NDJSON event to stderr.
 * @param {object} record  resolution record
 * @param {string|null} channelId
 */
export function emitResolved(record, channelId) {
  const payload = {
    event: 'browser.resolved',
    channel: channelId ?? null,
    source: record.source,
    version: record.version ?? null,
    kind: record.kind,
  };
  if (record.executablePath) payload.executablePath = record.executablePath;
  if (record.wsEndpoint) payload.wsEndpoint = record.wsEndpoint;
  try {
    process.stderr.write(JSON.stringify(payload) + '\n');
  } catch {
    // never fail a launch on logging
  }
}

// ── [SECTION: PUBLIC_API] ────────────────────────────────────────────────────

/**
 * Resolve env to a chain record + channelId pair (no launch).
 *
 * Used both internally by resolve() and externally by the
 * back-compat shim in src/utils/browserChannel.js.
 *
 * @param {object} env
 * @returns {{ record: object, channelId: string|null }}
 */
export function resolveRecord(env, overrides = {}) {
  // Step 0: Check explicit override from caller (e.g. switch_provider during heal)
  if (overrides.BROWSER_CHANNEL) {
      const providerId = canonicalizeChannel(overrides.BROWSER_CHANNEL);
      const cloudRecord = infraManager.resolveProvider(providerId);
      if (cloudRecord) {
          logger.debug('resolver: using explicit provider override', { providerId });
          return { record: { ...cloudRecord, source: 'override' }, channelId: providerId };
      }
  }

  // Step 0.1: Check InfraManager for proactive cloud routing if URL is provided in env
  if (env && env.TARGET_URL) {
      const strategy = infraManager.getStrategyForUrl(env.TARGET_URL);
      logger.debug('resolver: infrastructure strategy for URL', { url: env.TARGET_URL, strategy });
      if (strategy.stage === 'proactive' && strategy.providers[0] !== 'local') {
          const providerId = strategy.providers[0];
          const cloudRecord = infraManager.resolveProvider(providerId);
          if (cloudRecord) {
              logger.debug('resolver: applying proactive cloud routing policy', { providerId });
              return { record: { ...cloudRecord, source: 'infra-policy' }, channelId: providerId };
          }
      }
  }

  // Step 1: BROWSER_EXECUTABLE_PATH override (with lightpanda special case).
  const exec = stepExecPath(env);
  if (exec) {
    const channelId = exec.channel ?? canonicalizeChannel(env.BROWSER_CHANNEL) ?? null;
    return { record: exec, channelId };
  }

  // Step 2 (T-0030): BROWSER_CDP_URL / LIGHTPANDA_WS — connect-only.
  const cdp = stepCdpUrl(env);
  if (cdp) {
    return { record: cdp, channelId: cdp.channel ?? null };
  }

  // Step 3: local probe (only when channel is set).
  const channelId = canonicalizeChannel(env.BROWSER_CHANNEL);
  if (channelId) {
    const probed = stepLocalProbe(channelId);
    if (probed) return { record: probed, channelId };
    // Probe miss for a downloadable entry — caller (resolve()) must run
    // the acquirer chain. We mark this with a sentinel record so resolve()
    // can branch without re-walking the chain.
    const entry = getEntry(channelId);
    if (entry?.downloadable) {
      return {
        record: { kind: '__needs_acquire__', entry, channelId },
        channelId,
      };
    }
  }

  // Default: Camoufox; applyDefaultPolicy() swaps in bundled Chromium when
  // it is not installed (see default-policy.js).
  return implicitDefaultResolution();
}

/**
 * Probe-only resolution for the back-compat shim.
 *
 * Returns the legacy `{ channel?, executablePath? }` shape that the old
 * resolveBrowserChannel() produced. Does NOT emit events, does NOT launch.
 *
 * @param {string|undefined} channelRaw
 * @returns {{ channel?: string, executablePath?: string }}
 */
export function resolveProbeOnly(channelRaw) {
  if (!channelRaw) return {};
  const channelId = canonicalizeChannel(channelRaw);
  const record = stepLocalProbe(channelId);
  // stepLocalProbe returns null for downloadable entries (e.g. lightpanda)
  // on probe miss — the shim treats that as "not locally installed" and
  // returns the legacy empty shape so callers fall through to bundled
  // chromium, matching pre-subsystem behavior.
  if (!record) return {};
  // Legacy callers hand this shape to chromium.launch(); Camoufox is not one.
  if (record.kind === 'firefox-launch') return {};
  const out = {};
  if (record.channel) out.channel = record.channel;
  if (record.executablePath) out.executablePath = record.executablePath;
  return out;
}

/**
 * Resolve env → BrowserHandle. Walks chain, dispatches to launcher,
 * emits a `browser.resolved` NDJSON event.
 *
 * Public entry point — delegates to resolveWithCapability(), which wraps
 * resolveInner() with self-healing fallback logic. See [SECTION: CAPABILITY].
 *
 * @param {object} env
 * @param {object} [overrides]  Playwright launch options merged in
 * @returns {Promise<import('./index.js').BrowserHandle>}
 */
export async function resolve(env, overrides = {}) {
  return resolveWithCapability(env, overrides);
}

async function resolveInner(env, overrides = {}) {
  let { record, channelId } = resolveRecord(env, overrides);

  // Steps 4 + 5: cache + download via acquirer (cdp-server downloadable only).
  if (record.kind === '__needs_acquire__') {
    const { entry } = record;
    let acquired;
    try {
      acquired = await acquirer.acquire(entry, { env });
    } catch (err) {
      throw new Error(
        `resolver: failed to acquire "${entry.id}": ${err && err.message ? err.message : String(err)}`,
      );
    }
    if (entry.kind === 'cdp-server') {
      record = {
        kind: 'cdp-server',
        source: acquired.source,
        version: acquired.version ?? null,
        executablePath: acquired.executablePath,
        channel: entry.id,
      };
    } else {
      record = {
        kind: 'chromium-launch',
        source: acquired.source,
        version: acquired.version ?? null,
        executablePath: acquired.executablePath,
        channel: null,
      };
    }
  }

  ({ record, channelId } = await applyDefaultPolicy({ record, channelId }, env));

  emitResolved(record, channelId);
  try {
    return await dispatch(record, overrides, env);
  } catch (err) {
    // Lets resolveWithCapability decide on a rescue from what actually failed.
    if (err && typeof err === 'object') err.browserRecord = record;
    throw err;
  }
}

// ── [SECTION: CAPABILITY] ────────────────────────────────────────────────────
// T-0031: self-healing capability manifest hooks.
//
// Two layers of protection wrap resolveInner():
//
//   1. Strict-mode preflight (launch-level only)
//      If BROWSER_STRICT=true and BROWSER_CHANNEL=lightpanda, refuse to
//      even attempt launch when the manifest already has launch-time
//      known-broken entries for the current (lp, pw) version key.
//
//   2. Fallback wrapper
//      If lightpanda fails to launch and BROWSER_FALLBACK is set, retry
//      on the fallback channel. On fallback success, record the launch
//      failure under a canonical "launch" signature and emit
//      `capability.learned` + `browser.fallback` NDJSON. On fallback
//      failure, propagate the fallback's error WITHOUT polluting the
//      manifest.
//
// LIMITATION — coarse launch-time entries:
//   At launch failure time we usually don't know the lightpanda version
//   (resolveInner threw before acquirer could surface it). We therefore
//   fall back to lightpandaVersion='unknown' in versionKey(), which means
//   different lightpanda releases collapse into the same bucket for
//   launch-level evidence. observedCount + lastSeen still distinguish
//   recent failures, and op-time callers (preflightCheck) get version-
//   accurate buckets via their own version source. Future work can plumb
//   the partial version through resolveInner so launch entries also become
//   version-accurate.

const LAUNCH_SELECTOR = Object.freeze({
  role: null,
  tagName: 'browser',
  hasText: false,
  depth: 0,
});

/**
 * Build the canonical launch-time signature. Version-independent so
 * different launch failures coalesce into a single signature row whose
 * observedCount tracks how often launches misbehave for this lightpanda
 * install.
 *
 * @returns {string}
 */
function signatureLaunch() {
  return buildSignature({
    opKind: 'launch',
    selector: LAUNCH_SELECTOR,
    stepTemplate: 'launch lightpanda',
  });
}

/**
 * Best-effort NDJSON emit to stderr. Mirrors emitResolved but for
 * capability/fallback events.
 * @param {object} payload
 */
function emitCapabilityEvent(payload) {
  try {
    process.stderr.write(JSON.stringify(payload) + '\n');
  } catch {
    // never fail a launch on telemetry
  }
}

/**
 * Op-level preflight check for callers (Operations.js, etc.). NOT wired
 * into the resolver chain itself — caller invokes this around each
 * specific operation it's about to dispatch.
 *
 * Returns:
 *   { status: 'ok' }                       — no record found
 *   { status: 'warn',   entry, reason }    — known-broken (advisory)
 *   { status: 'refuse', entry, reason }    — known-broken + STRICT mode
 *
 * @param {object} env
 * @param {object} args
 * @param {string} args.opKind
 * @param {object} args.selector
 * @param {string} args.stepTemplate
 * @param {string} [args.lightpandaVersion]
 * @returns {Promise<{status: 'ok'|'warn'|'refuse', reason?: string, entry?: object}>}
 */
export async function preflightCheck(env, { opKind, selector, stepTemplate, lightpandaVersion } = {}) {
  if (canonicalizeChannel(env?.BROWSER_CHANNEL) !== 'lightpanda') {
    return { status: 'ok' };
  }
  let sig;
  try {
    sig = buildSignature({ opKind, selector, stepTemplate });
  } catch {
    return { status: 'ok' };
  }
  const key = versionKey(lightpandaVersion || 'unknown', detectPlaywrightVersion());
  const entry = await isKnownBroken(key, sig);
  if (!entry) return { status: 'ok' };
  if (env.BROWSER_STRICT === 'true') {
    return {
      status: 'refuse',
      entry,
      reason:
        `Refusing to run ${opKind} on lightpanda: signature ${sig} is known-broken ` +
        `(observed ${entry.observedCount}x, last seen ${entry.lastSeen}). ` +
        `Set BROWSER_FALLBACK=<channel> or unset BROWSER_STRICT to retry.`,
    };
  }
  return {
    status: 'warn',
    entry,
    reason:
      `lightpanda ${opKind} signature ${sig} is known-broken ` +
      `(observed ${entry.observedCount}x). Will attempt anyway.`,
  };
}

/**
 * Chromium pinned-build fallback (T-0109).
 *
 * Invoked when the implicit chromium path fails with Playwright's
 * "Executable doesn't exist" error (pinned build missing from the
 * ms-playwright cache). Walks buildFallbackCandidates() in order — cached
 * alternate chromium builds first, then system channels — launching each
 * until one succeeds. Emits a `browser.fallback` NDJSON naming the chosen
 * alternate so the switch is never silent. If nothing launches, throws an
 * actionable error naming `npx playwright install chromium` and what was
 * searched (with the original error preserved as `cause`).
 *
 * @param {object} env
 * @param {object} overrides
 * @param {Error}  originalErr  the pinned-build launch failure
 * @returns {Promise<import('./index.js').BrowserHandle>}
 */
/**
 * Human-readable label for a fallback candidate. Never returns undefined —
 * derives from label, revision, channel, or executablePath in that order so
 * the emitted `browser.fallback` event always identifies the chosen alternate.
 * @param {object} cand
 * @returns {string}
 */
function candidateLabel(cand) {
  if (cand.label) return cand.label;
  if (cand.revision != null) return `ms-playwright chromium build ${cand.revision}`;
  if (cand.channel) return `system ${cand.channel}`;
  if (cand.executablePath) return cand.executablePath;
  return cand.source || 'unknown';
}

async function tryChromiumFallback(env, overrides, originalErr) {
  const candidates = chromiumFallback.buildFallbackCandidates({ env });
  const searched = [];
  let lastErr = originalErr;

  for (const cand of candidates) {
    const record = {
      kind: 'chromium-launch',
      source: cand.source,
      version: cand.revision ?? null,
      executablePath: cand.executablePath ?? null,
      channel: cand.channel ?? null,
    };
    const label = candidateLabel(cand);
    try {
      const handle = await dispatch(record, overrides, env);
      emitCapabilityEvent({
        event: 'browser.fallback',
        from: 'chromium (pinned build missing)',
        to: label,
        reason: chromiumFallback.isMissingBrowserError(originalErr)
          ? 'pinned build missing'
          : (originalErr && originalErr.message) || 'launch failed',
      });
      return handle;
    } catch (err) {
      lastErr = err;
      searched.push(label);
    }
  }

  if (searched.length === 0) {
    searched.push('ms-playwright cache (no chromium builds present)', 'chrome', 'msedge');
  }
  const hint = chromiumFallback.chromiumInstallHint({ searched });
  const err = new Error(hint, { cause: lastErr });
  err.code = 'BROWSER_NOT_FOUND';
  throw err;
}

/**
 * Public resolve() body. Wraps resolveInner with strict preflight (launch
 * level only) and the on-failure fallback path.
 */
async function resolveWithCapability(env, overrides) {
  const channel = canonicalizeChannel(env?.BROWSER_CHANNEL);

  // Strict-mode launch-level preflight: refuse before even trying
  // lightpanda when the manifest has launch entries for the current
  // (lp, pw) bucket. lightpandaVersion is unknown at this point — we
  // check the 'unknown|<pw>' bucket. Op-level strict checks are the
  // caller's responsibility (see preflightCheck above).
  if (env?.BROWSER_STRICT === 'true' && channel === 'lightpanda') {
    try {
      const key = versionKey('unknown', detectPlaywrightVersion());
      const launchSig = signatureLaunch();
      const hit = await isKnownBroken(key, launchSig);
      if (hit) {
        const reason =
          `Refusing to launch lightpanda under BROWSER_STRICT=true: launch signature is ` +
          `known-broken (observed ${hit.observedCount}x, last seen ${hit.lastSeen}). ` +
          `Set BROWSER_FALLBACK=<channel> or unset BROWSER_STRICT to retry.`;
        const err = new Error(reason);
        err.code = 'BROWSER_STRICT_REFUSE';
        throw err;
      }
    } catch (err) {
      if (err && err.code === 'BROWSER_STRICT_REFUSE') throw err;
      // manifest read failure — degrade open, do not block launch
    }
  }

  try {
    return await resolveInner(env, overrides);
  } catch (err) {
    if (channel !== 'lightpanda' || !env?.BROWSER_FALLBACK) {
      // Chromium pinned-build fallback: when Playwright's bundled
      // Chromium (the implicit default or BROWSER_CHANNEL=playwright-chromium)
      // dies because its pinned chromium_headless_shell build is absent from
      // the ms-playwright cache, retry an already-cached alternate build or a
      // system channel before failing. Other explicit choices (brave, chrome,
      // BROWSER_EXECUTABLE_PATH) are never second-guessed — they fall through
      // to `throw err` verbatim. Fallback candidate records are not bundled,
      // so a failing candidate never re-enters this rescue.
      if (
        err?.browserRecord?.bundled === true &&
        chromiumFallback.isMissingBrowserError(err)
      ) {
        return await tryChromiumFallback(env, overrides, err);
      }
      throw err;
    }

    const fallback = env.BROWSER_FALLBACK;
    const fallbackEnv = { ...env, BROWSER_CHANNEL: fallback };
    delete fallbackEnv.BROWSER_FALLBACK;

    let handle;
    try {
      handle = await resolveInner(fallbackEnv, overrides);
    } catch (fallbackErr) {
      // Don't pollute manifest if fallback also fails — propagate the
      // fallback's error so the user sees the most relevant failure.
      throw fallbackErr;
    }

    // Fallback succeeded: learn from the failure.
    const fingerprint = fingerprintError(err);
    try {
      await recordBroken(versionKey('unknown', detectPlaywrightVersion()), {
        signature: signatureLaunch(),
        opKind: 'launch',
        errorFingerprint: fingerprint,
        fallbackSucceededOn: fallback,
      });
    } catch {
      // recording failure must not break the live request
    }
    emitCapabilityEvent({
      event: 'capability.learned',
      channel: 'lightpanda',
      fallback,
      opKind: 'launch',
    });
    emitCapabilityEvent({
      event: 'browser.fallback',
      from: 'lightpanda',
      to: fallback,
      reason: fingerprint,
    });
    return handle;
  }
}
