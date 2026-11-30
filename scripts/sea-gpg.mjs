import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const KEYS_DIR = join(HERE, 'node-release-keys');

/** Fingerprints (40 hex, upper) from allowlist text; `#` comments + blanks ignored. */
export function parseAllowlist(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim().toUpperCase();
    if (!line) continue;
    if (!/^[0-9A-F]{40}$/.test(line)) throw new Error(`bad allowlist entry: ${raw}`);
    out.push(line);
  }
  return out;
}

/**
 * Pure decision over `gpg --status-fd` output. Accepts only: exactly the
 * signature statuses GOODSIG + VALIDSIG, VALIDSIG primary fingerprint in the
 * allowlist, and no BADSIG/ERRSIG/EXPSIG/EXPKEYSIG/REVKEYSIG/NO_PUBKEY/
 * NODATA/KEYEXPIRED. TRUST_* is ignored.
 * Returns { ok: true, fingerprint } or { ok: false, reason }.
 */
export function evaluateGpgStatus(status, allowlist) {
  const lines = String(status).split(/\r?\n/).filter((l) => l.startsWith('[GNUPG:] '));
  const tags = lines.map((l) => l.slice(9).split(' '));
  const bad = ['BADSIG', 'ERRSIG', 'EXPSIG', 'EXPKEYSIG', 'REVKEYSIG', 'NO_PUBKEY', 'NODATA', 'BADARMOR', 'KEYEXPIRED', 'KEYREVOKED'];
  for (const [t, ...rest] of tags) {
    if (bad.includes(t)) return { ok: false, reason: `${t}${rest.length ? ' ' + rest.join(' ') : ''}` };
  }
  if (!tags.some(([t]) => t === 'GOODSIG')) return { ok: false, reason: 'no GOODSIG' };
  const valid = tags.filter(([t]) => t === 'VALIDSIG');
  if (valid.length !== 1) return { ok: false, reason: `expected 1 VALIDSIG, got ${valid.length}` };
  // VALIDSIG <fpr> <date> <ts> <exp> <ver> <rsvd> <pk-algo> <hash-algo> <class> <primary-fpr>
  const primary = (valid[0][10] || valid[0][1] || '').toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(primary)) return { ok: false, reason: 'VALIDSIG without primary fingerprint' };
  if (!allowlist.map((f) => f.toUpperCase()).includes(primary)) {
    return { ok: false, reason: `signer ${primary} not in allowlist` };
  }
  return { ok: true, fingerprint: primary };
}

/**
 * Verify clearsigned `ascText` against vendored keys using system gpg in a
 * temp GNUPGHOME. Returns { text, fingerprint } where text is gpg's verified
 * output (the ONLY text callers may trust). Throws on any failure.
 */
export function verifyClearsigned(ascText, { keysDir = KEYS_DIR, allowlist, gpg = 'gpg', run = spawnSync } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ibr-gpg-'));
  try {
    const list = allowlist ?? parseAllowlist(readFileSync(join(keysDir, 'allowlist.txt'), 'utf8'));
    const base = ['--batch', '--no-default-keyring', '--no-autostart', '--homedir', home, '--keyring', join(home, 'pub.kbx')];
    const opts = { encoding: 'utf8', env: { ...process.env, GNUPGHOME: home } };
    const probe = run(gpg, ['--version'], opts);
    if (probe.error || probe.status !== 0) {
      throw new Error('gpg not found; it is required to verify Node.js releases. Install it (macOS: `brew install gnupg`)');
    }
    const keyFiles = readdirSync(keysDir).filter((f) => f.endsWith('.asc')).map((f) => join(keysDir, f));
    if (!keyFiles.length) throw new Error(`no vendored keys in ${keysDir}`);
    const imp = run(gpg, [...base, '--import', ...keyFiles], opts);
    if (imp.status !== 0) throw new Error(`gpg key import failed: ${String(imp.stderr).trim()}`);
    const outFile = join(home, 'verified.txt');
    const r = run(gpg, [...base, '--status-fd', '1', '--output', outFile, '--decrypt'], { ...opts, input: ascText });
    if (r.error) throw new Error(`gpg failed: ${r.error.message}`);
    const verdict = evaluateGpgStatus(r.stdout, list);
    if (!verdict.ok) throw new Error(`signature check failed: ${verdict.reason}`);
    if (r.status !== 0) throw new Error(`gpg exited ${r.status}: ${String(r.stderr).trim()}`);
    return { text: readFileSync(outFile, 'utf8'), fingerprint: verdict.fingerprint };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
