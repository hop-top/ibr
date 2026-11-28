/**
 * Implicit-default browser policy.
 *
 * With no browser configured, ibr prefers Camoufox. resolveRecord() stays
 * sync and yields the Camoufox default record; applyDefaultPolicy() runs the
 * async install check and, when Camoufox is not installed, swaps in
 * Playwright's bundled Chromium. The swap is silent: no warning, no extra
 * event; browser.resolved reports what actually runs.
 *
 * Explicit choices (BROWSER_CHANNEL, BROWSER_EXECUTABLE_PATH, CDP, cloud)
 * never pass through here, so an explicit camoufox that is missing fails with
 * BROWSER_NOT_FOUND, and an installed Camoufox that fails to launch errors
 * instead of retrying on Chromium.
 */

/**
 * What to do when the implicit default (Camoufox) is not installed. The one
 * switch point for this behaviour:
 *   'fallback' — use bundled Chromium (current)
 *   anything else — keep the Camoufox record; launch reports BROWSER_NOT_FOUND
 */
export const MISSING_DEFAULT_POLICY = 'fallback';

/** Record for the implicit default before the install check. */
export function implicitDefaultResolution() {
  return {
    record: {
      kind: 'firefox-launch',
      source: 'default',
      version: null,
      executablePath: null,
      channel: 'camoufox',
    },
    channelId: 'camoufox',
  };
}

function bundledChromiumResolution() {
  return {
    record: {
      kind: 'chromium-launch',
      source: 'default',
      version: null,
      executablePath: null,
      channel: null,
      bundled: true,
    },
    channelId: null,
  };
}

function isImplicitCamoufoxDefault(record) {
  return Boolean(record) && record.source === 'default' && record.kind === 'firefox-launch';
}

/**
 * Apply the missing-default policy to a resolveRecord() result.
 *
 * @param {{record: object, channelId: string|null}} resolution
 * @param {object} [env]
 * @returns {Promise<{record: object, channelId: string|null}>}
 */
export async function applyDefaultPolicy(resolution, env = process.env) {
  if (!isImplicitCamoufoxDefault(resolution?.record)) return resolution;
  if (MISSING_DEFAULT_POLICY !== 'fallback') return resolution;

  let installed = false;
  try {
    const { probeInstalled } = await import('./launchers/camoufox-launch.js');
    installed = await probeInstalled(env);
  } catch {
    installed = false;
  }
  return installed ? resolution : bundledChromiumResolution();
}
