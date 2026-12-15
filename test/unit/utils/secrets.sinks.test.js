/**
 * Every sink a secret value could leave through scrubs registered values:
 * logger, NDJSON stream, daemon result body, cache files, fatal-exit payload.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { Writable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import winston from 'winston';

const VALUE = 'sink-s3cret-value-9f2';
// ESM imports hoist: CacheManager reads these at module load.
const cacheDir = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR || '/tmp'}/ibr-sinks-cache-${process.pid}-${Date.now()}`;
  process.env.CACHE_DIR = dir;
  process.env.CACHE_ENABLED = 'true';
  return dir;
});

import logger from '../../../src/utils/logger.js';
import { NdjsonStreamer } from '../../../src/observability/NdjsonStreamer.js';
import { buildCommandResult } from '../../../src/server/commandResult.js';
import { CacheManager } from '../../../src/cache/CacheManager.js';
import { fatalExit } from '../../../src/utils/fatalExit.js';
import { resolveSecret, clearSecretRegistry } from '../../../src/utils/secrets.js';

beforeEach(() => resolveSecret('SINK_PW', { env: { IBR_SECRET_SINK_PW: VALUE } }));
afterEach(() => clearSecretRegistry());
afterAll(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

describe('secret sinks', () => {
  it('logger scrubs message, stack and meta', () => {
    const chunks = [];
    const t = new winston.transports.Stream({
      stream: new Writable({ write(c, _e, cb) { chunks.push(String(c)); cb(); } }),
    });
    logger.add(t);
    try {
      logger.error(`failed with ${VALUE}`, { nested: { v: VALUE }, err: new Error(`fill("${VALUE}")`) });
    } finally {
      logger.remove(t);
    }
    const out = chunks.join('');
    expect(out).toContain('failed with');
    expect(out).not.toContain(VALUE);
    expect(out).toContain('{{secret:SINK_PW}}');
  });

  it('NDJSON stream scrubs events', () => {
    const lines = [];
    const s = new NdjsonStreamer({ write: (l) => lines.push(l) }, true);
    s.emit({ event: 'x', url: `http://h/?pw=${encodeURIComponent(VALUE)}`, text: VALUE });
    expect(lines.join('')).not.toContain(VALUE);
    expect(lines.join('')).toContain('{{secret:SINK_PW}}');
  });

  it('daemon result body scrubs extracts and the rest', () => {
    const ops = {
      extracts: [{ a: VALUE }], tokenUsage: {}, visualEscalationFailures: [`oops ${VALUE}`],
      getRunStats: () => ({ note: VALUE }),
    };
    const body = buildCommandResult(ops);
    expect(body).not.toContain(VALUE);
    expect(JSON.parse(body).extracts[0].a).toBe('{{secret:SINK_PW}}');
  });

  it('cache files scrub entries', async () => {
    const cm = new CacheManager();
    await cm.init();
    await cm.set('plan', 'k1', { plan: { note: VALUE }, metadata: {} });
    const raw = fs.readFileSync(path.join(cacheDir, 'plan', 'k1.json'), 'utf8');
    expect(raw).toContain('{{secret:SINK_PW}}');
    expect(raw).not.toContain(VALUE);
  });

  it('fatal-exit payload scrubs the error message', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined);
    try {
      await fatalExit({ error: vi.fn() }, new Error(`boom ${VALUE}`), {});
      expect(stderr.mock.calls.map(c => String(c[0])).join('')).not.toContain(VALUE);
    } finally {
      stderr.mockRestore();
      exit.mockRestore();
    }
  });
});
