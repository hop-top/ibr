import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { verifyClearsigned } from './sea-gpg.mjs';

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

/**
 * Why a cached runtime can't be reused; null when it can. Single source of
 * truth for both the decision and the log line.
 */
export function cacheRejectReason({ cachedVersion, wanted, meta, platform, arch }) {
  if (!cachedVersion) return 'not runnable';
  if (cachedVersion !== wanted) return `version mismatch (cached ${cachedVersion}, want ${wanted})`;
  if (!meta) return 'missing sidecar';
  if (meta.version !== wanted) return `version mismatch (cached ${meta.version}, want ${wanted})`;
  if (meta.platform !== platform || meta.arch !== arch) {
    return `platform/arch mismatch (cached ${meta.platform}-${meta.arch}, want ${platform}-${arch})`;
  }
  return null;
}

/** Find the sha256 for exact `name` in SHASUMS256.txt text; null if absent. */
export function parseShasums(text, name) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return null;
}

/** Streaming sha256 (hex) of a file. */
export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * Verify a downloaded Node tarball against nodejs.org SHASUMS256.txt.asc.
 * The clearsigned file is verified with system gpg against vendored Node.js
 * release keys; only the verified text is parsed. Throws on fetch failure,
 * signature failure, missing entry, or mismatch. Resolves to the digest.
 * `verify` is injectable for tests; `log` receives the signer fingerprint.
 */
export async function verifyTarball({ tarPath, tarName, version, fetchFn = globalThis.fetch, verify = verifyClearsigned, log = console.log }) {
  const url = `https://nodejs.org/dist/${version}/SHASUMS256.txt.asc`;
  let asc;
  try {
    const res = await fetchFn(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    asc = await res.text();
  } catch (e) {
    throw new Error(`cannot fetch ${url}: ${e.message}`);
  }
  const { text, fingerprint } = verify(asc);
  log(`[sea] SHASUMS256.txt signed by ${fingerprint}`);
  const expected = parseShasums(text, tarName);
  if (!expected) throw new Error(`no SHASUMS256 entry for ${tarName} in ${url}`);
  const actual = await sha256File(tarPath);
  if (actual !== expected) {
    throw new Error(`checksum mismatch for ${tarName}: expected ${expected}, got ${actual}`);
  }
  return actual;
}
