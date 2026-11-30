import { describe, it, expect, vi } from 'vitest';
import {
  probeNodeVersion,
  parseCacheMeta,
  shouldReuseCachedRuntime,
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
