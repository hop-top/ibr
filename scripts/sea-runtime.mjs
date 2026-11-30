import { execFileSync } from 'child_process';

/** Run `<bin> --version`; return trimmed output or null if unrunnable/timeout. */
export function probeNodeVersion(bin, exec = execFileSync, timeoutMs = 5000) {
  try {
    const out = exec(bin, ['--version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const v = String(out).trim();
    return /^v\d+\.\d+\.\d+/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** Parse sidecar JSON; null when missing/invalid. */
export function parseCacheMeta(text) {
  try {
    const m = JSON.parse(text);
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
}

/**
 * Pure decision: reuse cached runtime only if its reported version equals the
 * wanted one AND the sidecar records the same platform/arch.
 */
export function shouldReuseCachedRuntime({ cachedVersion, wanted, meta, platform, arch }) {
  if (!cachedVersion || cachedVersion !== wanted) return false;
  if (!meta) return false;
  return meta.version === wanted && meta.platform === platform && meta.arch === arch;
}
