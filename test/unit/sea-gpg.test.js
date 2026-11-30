import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { parseAllowlist, evaluateGpgStatus, verifyClearsigned } from '../../scripts/sea-gpg.mjs';
import { parseActiveFingerprints } from '../../scripts/refresh-node-release-keys.mjs';

const FPR = 'A'.repeat(40);
const OTHER = 'B'.repeat(40);
const st = (...l) => l.map((x) => `[GNUPG:] ${x}`).join('\n');
const good = (primary = FPR) => st(
  'NEWSIG', 'KEY_CONSIDERED ' + primary + ' 0',
  'GOODSIG 1122334455667788 Releaser <r@x>',
  `VALIDSIG ${'C'.repeat(40)} 2026-11-11 1794415348 0 4 0 22 8 01 ${primary}`,
  'TRUST_UNDEFINED 0 pgp',
);

describe('parseAllowlist', () => {
  it('parses fingerprints, ignores comments/blank, uppercases', () => {
    expect(parseAllowlist(`# c\n\n${FPR.toLowerCase()} # x\n${OTHER}\n`)).toEqual([FPR, OTHER]);
  });
  it('rejects malformed entry', () => {
    expect(() => parseAllowlist('deadbeef')).toThrow(/bad allowlist/);
  });
});

describe('evaluateGpgStatus', () => {
  it('accepts GOODSIG+VALIDSIG with allowlisted primary; ignores TRUST_UNDEFINED', () => {
    expect(evaluateGpgStatus(good(), [FPR])).toEqual({ ok: true, fingerprint: FPR });
  });
  it('decides on primary fingerprint, not the signing subkey', () => {
    expect(evaluateGpgStatus(good(), ['C'.repeat(40)]).ok).toBe(false);
  });
  it('rejects primary not in allowlist', () => {
    expect(evaluateGpgStatus(good(OTHER), [FPR])).toMatchObject({ ok: false, reason: expect.stringContaining('not in allowlist') });
  });
  it.each(['BADSIG', 'ERRSIG', 'EXPSIG', 'EXPKEYSIG', 'REVKEYSIG', 'NO_PUBKEY'])('rejects %s even beside a good sig', (tag) => {
    const r = evaluateGpgStatus(`${good()}\n[GNUPG:] ${tag} 1122334455667788 x`, [FPR]);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain(tag);
  });
  it('rejects missing GOODSIG', () => {
    const noGood = st(`VALIDSIG ${'C'.repeat(40)} d 1 0 4 0 22 8 01 ${FPR}`);
    expect(evaluateGpgStatus(noGood, [FPR])).toMatchObject({ ok: false, reason: 'no GOODSIG' });
  });
  it('rejects GOODSIG without VALIDSIG', () => {
    expect(evaluateGpgStatus(st('GOODSIG 1 x'), [FPR]).ok).toBe(false);
  });
  it('rejects empty / NODATA', () => {
    expect(evaluateGpgStatus('', [FPR]).ok).toBe(false);
    expect(evaluateGpgStatus(st('NODATA 1'), [FPR]).ok).toBe(false);
  });
  it('ignores non-status lines (spoof attempt in plaintext)', () => {
    expect(evaluateGpgStatus(`GOODSIG x\nVALIDSIG ${FPR}`, [FPR]).ok).toBe(false);
  });
});

describe('parseActiveFingerprints', () => {
  it('reads only the active section', () => {
    const md = `<!-- Active releasers keys -->\n* A \`${FPR}\`\n<!-- /Active releasers keys -->\n<!-- Retired keys -->\n* B \`${OTHER}\`\n`;
    expect(parseActiveFingerprints(md)).toEqual([FPR]);
  });
  it('throws without markers', () => {
    expect(() => parseActiveFingerprints('nope')).toThrow(/markers/);
  });
});

const hasGpg = spawnSync('gpg', ['--version']).status === 0;
// The signature check only runs on the darwin download path (scripts/sea.mjs
// returns early on other platforms), so real-gpg tests don't run on win32.
// There, the gpg on PATH is typically the MSYS build from Git for Windows,
// which treats native C:\ paths as relative POSIX paths and can't use a
// native temp GNUPGHOME.
const skipRealGpg = !hasGpg || process.platform === 'win32';

describe.skipIf(skipRealGpg)('verifyClearsigned (real gpg, ephemeral keys)', () => {
  // Setup lives in beforeAll: a describe body runs at collection time even
  // when the suite is skipped, so gpg/filesystem work there would still run.
  let root;
  const homes = [];
  afterAll(() => {
    for (const h of homes) spawnSync('gpgconf', ['--homedir', h, '--kill', 'all']);
    if (root) rmSync(root, { recursive: true, force: true });
  });
  const gpg = (home, args, input) => spawnSync('gpg', ['--batch', '--homedir', home, ...args], { encoding: 'utf8', input, env: { ...process.env, GNUPGHOME: home } });

  function makeSigner(name) {
    const home = mkdtempSync(join(root, `${name}-`));
    homes.push(home);
    const g = gpg(home, ['--pinentry-mode', 'loopback', '--passphrase', '', '--quick-gen-key', `${name} <${name}@test>`, 'ed25519', 'sign', 'never']);
    expect(g.status, g.stderr).toBe(0);
    const fpr = /^fpr:::::::::([0-9A-F]{40}):/m.exec(gpg(home, ['--list-keys', '--with-colons']).stdout)[1];
    const pub = gpg(home, ['--armor', '--export', fpr]).stdout;
    const sign = (text) => gpg(home, ['--pinentry-mode', 'loopback', '--passphrase', '', '--clearsign'], text).stdout;
    return { fpr, pub, sign };
  }

  const sums = `${'1'.repeat(64)}  node-v1.0.0-darwin-arm64.tar.gz\n`;
  let releaser, stranger, keysDir, opts;
  beforeAll(() => {
    // short root: gpg-agent unix socket paths are limited to ~104 chars on macOS
    root = mkdtempSync(join('/tmp', 'sgt-'));
    releaser = makeSigner('releaser');
    stranger = makeSigner('stranger');
    keysDir = join(root, 'keys');
    mkdirSync(keysDir);
    writeFileSync(join(keysDir, `${releaser.fpr}.asc`), releaser.pub);
    opts = { keysDir, allowlist: [releaser.fpr] };
  }, 60000);

  it('accepts good signature, returns verified text + signer', () => {
    const r = verifyClearsigned(releaser.sign(sums), opts);
    expect(r.fingerprint).toBe(releaser.fpr);
    expect(r.text).toContain(sums.trim());
  });
  it('rejects tampered content', () => {
    const asc = releaser.sign(sums).replace('1'.repeat(64), '2'.repeat(64));
    expect(() => verifyClearsigned(asc, opts)).toThrow(/signature check failed/);
  });
  it('rejects unknown signer (key not in keyring)', () => {
    expect(() => verifyClearsigned(stranger.sign(sums), opts)).toThrow(/NO_PUBKEY|signature check failed/);
  });
  it('rejects valid signature from key not in allowlist', () => {
    expect(() => verifyClearsigned(releaser.sign(sums), { keysDir, allowlist: [stranger.fpr] })).toThrow(/not in allowlist/);
  });
  it('rejects unsigned text', () => {
    expect(() => verifyClearsigned(sums, opts)).toThrow(/signature check failed/);
  });
  it('missing gpg hard-fails with install hint', () => {
    expect(() => verifyClearsigned(releaser.sign(sums), { ...opts, gpg: '/nonexistent/gpg' })).toThrow(/brew install gnupg/);
  });
  it('cleans up temp GNUPGHOME', () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith('ibr-gpg-')).length;
    verifyClearsigned(releaser.sign(sums), opts);
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith('ibr-gpg-')).length).toBe(before);
  });
});
