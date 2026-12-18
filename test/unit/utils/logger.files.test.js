import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The logger never creates files in the working directory. File logs are
// written only when IBR_LOG_DIR names a directory.

const here = path.dirname(fileURLToPath(import.meta.url));
const loggerUrl = pathToFileURL(path.resolve(here, '../../../src/utils/logger.js')).href;

let dir;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'ibr-logfiles-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function logFromChild(env) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.IBR_LOG_DIR;
  if (env.IBR_LOG_DIR) childEnv.IBR_LOG_DIR = env.IBR_LOG_DIR;
  return spawnSync(
    process.execPath,
    ['--input-type=module', '-e',
      `import logger from ${JSON.stringify(loggerUrl)};
       logger.info('file-log-probe');
       logger.on('finish', () => process.exit(0));
       setTimeout(() => logger.end(), 50);`],
    { cwd: dir, env: childEnv, encoding: 'utf8', timeout: 20000 },
  );
}

describe('logger file transports', () => {
  it('creates no logs/ directory in the cwd by default', () => {
    const r = logFromChild({});
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, 'logs'))).toBe(false);
  });

  it('writes combined and error logs under IBR_LOG_DIR when set', () => {
    const logDir = path.join(dir, 'state', 'logs');
    const r = logFromChild({ IBR_LOG_DIR: logDir });
    expect(r.status).toBe(0);
    expect(existsSync(path.join(dir, 'logs'))).toBe(false);
    expect(readFileSync(path.join(logDir, 'combined.log'), 'utf8')).toContain('file-log-probe');
    expect(existsSync(path.join(logDir, 'error.log'))).toBe(true);
  });
});
