import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// An uncaught exception / unhandled rejection (e.g. a runtime package that
// fails to load because node_modules is missing beside the SEA binary) must
// reach stderr and exit non-zero, never end as a silent exit 1.

const here = path.dirname(fileURLToPath(import.meta.url));
const loggerUrl = pathToFileURL(path.resolve(here, '../../../src/utils/logger.js')).href;

let cwd;
beforeAll(() => { cwd = mkdtempSync(path.join(tmpdir(), 'ibr-fatal-')); });
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

function runChild(body) {
  return spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import logger from ${JSON.stringify(loggerUrl)};\n${body}`],
    { cwd, encoding: 'utf8', timeout: 20000 },
  );
}

describe('logger fatal handlers', () => {
  it('prints uncaught module-load error to stderr with hint and exits non-zero', () => {
    const r = runChild(`
      const e = new Error("Cannot find module 'better-sqlite3'");
      e.code = 'MODULE_NOT_FOUND';
      throw e;`);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Cannot find module 'better-sqlite3'");
    expect(r.stderr).toContain('pnpm install');
  });

  it('prints unhandled rejection to stderr and exits non-zero', () => {
    const r = runChild(`Promise.reject(new Error('boom-rejection'));`);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('boom-rejection');
  });
});
