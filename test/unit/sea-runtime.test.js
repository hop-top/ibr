import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { describe, it, expect, vi, afterAll } from 'vitest';
import {
  probeNodeVersion,
  parseCacheMeta,
  shouldReuseCachedRuntime,
  cacheRejectReason,
  parseShasums,
  sha256File,
  verifyTarball,
} from '../../scripts/sea-runtime.mjs';

const base = {
  cachedVersion: 'v26.13.1',
  wanted: 'v26.13.1',
  meta: { version: 'v26.13.1', platform: 'darwin', arch: 'arm64' },
  platform: 'darwin',
  arch: 'arm64',
};

describe('shouldReuseCachedRuntime', () => {
  it('reuses on exact match', () => {
    expect(shouldReuseCachedRuntime(base)).toBe(true);
  });
  it('rejects version mismatch (stale cache)', () => {
    expect(shouldReuseCachedRuntime({ ...base, cachedVersion: 'v25.8.2' })).toBe(false);
  });
  it('rejects unrunnable cache', () => {
    expect(shouldReuseCachedRuntime({ ...base, cachedVersion: null })).toBe(false);
  });
  it('rejects missing sidecar', () => {
    expect(shouldReuseCachedRuntime({ ...base, meta: null })).toBe(false);
  });
  it('rejects wrong arch / platform / sidecar version', () => {
    expect(shouldReuseCachedRuntime({ ...base, meta: { ...base.meta, arch: 'x64' } })).toBe(false);
    expect(shouldReuseCachedRuntime({ ...base, meta: { ...base.meta, platform: 'linux' } })).toBe(false);
    expect(shouldReuseCachedRuntime({ ...base, meta: { ...base.meta, version: 'v25.8.2' } })).toBe(false);
  });
});

describe('probeNodeVersion', () => {
  it('returns trimmed version and passes --version + timeout', () => {
    const exec = vi.fn(() => 'v26.13.1\n');
    expect(probeNodeVersion('/x/node', exec)).toBe('v26.13.1');
    expect(exec).toHaveBeenCalledWith('/x/node', ['--version'], expect.objectContaining({ timeout: expect.any(Number) }));
  });
  it('returns null when exec throws', () => {
    expect(probeNodeVersion('/x/node', () => { throw new Error('ENOEXEC'); })).toBeNull();
  });
  it('returns null on garbage output', () => {
    expect(probeNodeVersion('/x/node', () => 'not a version')).toBeNull();
  });
});

describe('parseCacheMeta', () => {
  it('parses json, null on invalid', () => {
    expect(parseCacheMeta('{"version":"v1.0.0"}')).toEqual({ version: 'v1.0.0' });
    expect(parseCacheMeta('nope')).toBeNull();
    expect(parseCacheMeta('')).toBeNull();
  });
});

describe('cacheRejectReason', () => {
  it('null when reusable', () => {
    expect(cacheRejectReason(base)).toBeNull();
  });
  it('not runnable', () => {
    expect(cacheRejectReason({ ...base, cachedVersion: null })).toBe('not runnable');
  });
  it('version mismatch', () => {
    expect(cacheRejectReason({ ...base, cachedVersion: 'v25.8.2' })).toBe('version mismatch (cached v25.8.2, want v26.13.1)');
  });
  it('missing sidecar (same version)', () => {
    expect(cacheRejectReason({ ...base, meta: null })).toBe('missing sidecar');
  });
  it('sidecar version mismatch', () => {
    expect(cacheRejectReason({ ...base, meta: { ...base.meta, version: 'v25.8.2' } }))
      .toBe('version mismatch (cached v25.8.2, want v26.13.1)');
  });
  it('platform/arch mismatch', () => {
    expect(cacheRejectReason({ ...base, meta: { ...base.meta, arch: 'x64' } }))
      .toBe('platform/arch mismatch (cached darwin-x64, want darwin-arm64)');
    expect(cacheRejectReason({ ...base, meta: { ...base.meta, platform: 'linux' } }))
      .toBe('platform/arch mismatch (cached linux-arm64, want darwin-arm64)');
  });
  it('agrees with shouldReuseCachedRuntime', () => {
    for (const o of [base, { ...base, meta: null }, { ...base, cachedVersion: null }, { ...base, meta: { ...base.meta, arch: 'x64' } }]) {
      expect(shouldReuseCachedRuntime(o)).toBe(cacheRejectReason(o) === null);
    }
  });
});

describe('parseShasums', () => {
  const h = 'a'.repeat(64);
  const text = `${h}  node-v1.0.0-darwin-arm64.tar.gz\n${'b'.repeat(64)}  node-v1.0.0-darwin-arm64.tar.xz\n`;
  it('finds exact filename only', () => {
    expect(parseShasums(text, 'node-v1.0.0-darwin-arm64.tar.gz')).toBe(h);
    expect(parseShasums(text, 'node-v1.0.0-darwin-arm64.tar')).toBeNull();
    expect(parseShasums(text, 'node-v1.0.0-linux-x64.tar.gz')).toBeNull();
  });
});

describe('verifyTarball', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sea-sum-'));
  const tarPath = join(dir, 't.tar.gz');
  const bytes = Buffer.from('fake tarball');
  writeFileSync(tarPath, bytes);
  const good = createHash('sha256').update(bytes).digest('hex');
  const name = 'node-v1.0.0-darwin-arm64.tar.gz';
  const fetchOk = (body, ok = true) => vi.fn(async () => ({ ok, status: ok ? 200 : 404, text: async () => body }));
  const verified = (text) => vi.fn(() => ({ text, fingerprint: 'AB'.repeat(20) }));
  const args = (fetchFn, verify = verified(`${good}  ${name}\n`)) => ({ tarPath, tarName: name, version: 'v1.0.0', fetchFn, verify, log: () => {} });

  it('sha256File streams correct digest', async () => {
    expect(await sha256File(tarPath)).toBe(good);
  });
  it('match resolves, fetches SHASUMS256.txt for the version', async () => {
    const f = fetchOk('ASC');
    const v = verified(`${good}  ${name}\n`);
    await expect(verifyTarball(args(f, v))).resolves.toBe(good);
    expect(f).toHaveBeenCalledWith('https://nodejs.org/dist/v1.0.0/SHASUMS256.txt.asc');
    expect(v).toHaveBeenCalledWith('ASC');
  });
  it('mismatch throws', async () => {
    await expect(verifyTarball(args(fetchOk('x'), verified(`${'0'.repeat(64)}  ${name}\n`)))).rejects.toThrow(/checksum mismatch/);
  });
  it('missing entry throws', async () => {
    await expect(verifyTarball(args(fetchOk('x'), verified(`${good}  other.tar.gz\n`)))).rejects.toThrow(/no SHASUMS256 entry/);
  });
  it('fetch http failure throws', async () => {
    await expect(verifyTarball(args(fetchOk('', false)))).rejects.toThrow(/SHASUMS256\.txt/);
  });
  it('verification failure propagates; digest never computed from unsigned text', async () => {
    const v = vi.fn(() => { throw new Error('signature check failed: BADSIG'); });
    await expect(verifyTarball(args(fetchOk('x'), v))).rejects.toThrow(/BADSIG/);
  });
  it('fetch rejection throws', async () => {
    const f = vi.fn(async () => { throw new Error('ENOTFOUND'); });
    await expect(verifyTarball(args(f))).rejects.toThrow(/ENOTFOUND/);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
});
