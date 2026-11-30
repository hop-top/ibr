#!/usr/bin/env node
// Refresh vendored Node.js release keys from nodejs/release-keys (active
// releasers only). Rewrites scripts/node-release-keys/ and prints a summary.
// Review the diff before committing. Needs gpg + network.
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { KEYS_DIR, parseAllowlist } from './sea-gpg.mjs';

const REPO = 'nodejs/release-keys';

/** Active-releaser fingerprints from the release-keys README. */
export function parseActiveFingerprints(readme) {
  const m = /<!-- Active releasers keys -->([\s\S]*?)<!-- \/Active releasers keys -->/.exec(readme);
  if (!m) throw new Error('active-keys markers not found in release-keys README');
  const fprs = [...m[1].matchAll(/`([0-9A-F]{40})`/g)].map((x) => x[1]);
  if (!fprs.length) throw new Error('no active fingerprints found');
  return [...new Set(fprs)];
}

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'refresh-node-release-keys' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

function primaryFingerprints(asc) {
  const home = mkdtempSync(join(tmpdir(), 'ibr-keyrefresh-'));
  try {
    const f = join(home, 'k.asc');
    writeFileSync(f, asc);
    const r = spawnSync('gpg', ['--batch', '--homedir', home, '--show-keys', '--with-colons', f], { encoding: 'utf8' });
    if (r.error || r.status !== 0) throw new Error('gpg required: brew install gnupg');
    const lines = r.stdout.split('\n');
    const i = lines.findIndex((l) => l.startsWith('pub:'));
    const fpr = lines.slice(i).find((l) => l.startsWith('fpr:'));
    return fpr.split(':')[9];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function main() {
  const ls = spawnSync('git', ['ls-remote', `https://github.com/${REPO}`, 'HEAD'], { encoding: 'utf8' });
  const sha = /^([0-9a-f]{40})\s/.exec(ls.stdout || '')?.[1];
  if (!sha) throw new Error('cannot resolve release-keys HEAD via git ls-remote');
  const raw = (p) => get(`https://raw.githubusercontent.com/${REPO}/${sha}/${p}`);
  const fprs = parseActiveFingerprints(await raw('README.md'));
  const keys = {};
  for (const f of fprs) {
    const asc = await raw(`keys/${f}.asc`);
    const got = primaryFingerprints(asc);
    if (got !== f) throw new Error(`key file ${f}.asc has primary fingerprint ${got}`);
    keys[f] = asc;
  }
  mkdirSync(KEYS_DIR, { recursive: true });
  const before = new Set(readdirSync(KEYS_DIR).filter((n) => n.endsWith('.asc')).map((n) => n.slice(0, -4)));
  for (const n of before) if (!keys[n]) rmSync(join(KEYS_DIR, `${n}.asc`));
  for (const [f, asc] of Object.entries(keys)) writeFileSync(join(KEYS_DIR, `${f}.asc`), asc);
  writeFileSync(join(KEYS_DIR, 'allowlist.txt'),
    `# Active Node.js releaser primary fingerprints (nodejs/release-keys @ ${sha})\n${fprs.join('\n')}\n`);
  writeFileSync(join(KEYS_DIR, 'README.md'),
    `# Node.js release keys\n\nActive releaser public keys, copied from https://github.com/${REPO}\n` +
    `at commit ${sha}. \`allowlist.txt\` lists the primary fingerprints accepted when\n` +
    `verifying SHASUMS256.txt.asc (scripts/sea-gpg.mjs).\n\nRefresh: \`node scripts/refresh-node-release-keys.mjs\`, review the diff, commit.\n`);
  const after = new Set(fprs);
  console.log(`source ${REPO}@${sha}`);
  console.log(`added:   ${[...after].filter((x) => !before.has(x)).join(' ') || '-'}`);
  console.log(`removed: ${[...before].filter((x) => !after.has(x)).join(' ') || '-'}`);
  console.log(`kept:    ${[...after].filter((x) => before.has(x)).length}`);
  parseAllowlist(readFileSync(join(KEYS_DIR, 'allowlist.txt'), 'utf8'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(`[refresh] ${e.message}`); process.exit(1); });
}
