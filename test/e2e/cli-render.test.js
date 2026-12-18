/**
 * `ibr render <url>` end to end: a real headless shell against a local
 * fixture server (127.0.0.1, OS-assigned port) whose pages fill content
 * after load through fetch.
 *
 * Every run gets its own HOME, XDG dirs, TMPDIR and cwd, so the checks for
 * "no logs/ in the cwd" and "nothing left in TMPDIR" see only this run.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const INDEX = path.join(ROOT, 'src/index.js');
const FIXTURES = path.join(ROOT, 'test/e2e/fixtures/render');
const POSIX = process.platform !== 'win32';

// Browsers live in Playwright's cache under the real HOME; the runs below
// use a throwaway HOME, so pass the cache location explicitly.
function browsersPath() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  const parts = chromium.executablePath().split(path.sep);
  const i = parts.findIndex(p => /^chromium(_headless_shell)?-\d+$/.test(p));
  return parts.slice(0, i).join(path.sep);
}
const PW_BROWSERS = browsersPath();

function startServer() {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url);
      const p = req.url.split('?')[0];
      if (p === '/hang') return; // never answers
      if (p === '/status/500') {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end('<!DOCTYPE html><html><body>server error</body></html>');
        return;
      }
      const file = path.join(FIXTURES, path.basename(p));
      if (!fs.existsSync(file)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const type = file.endsWith('.json') ? 'application/json' : 'text/html; charset=utf-8';
      res.writeHead(200, { 'Content-Type': type });
      res.end(fs.readFileSync(file));
    });
    const sockets = new Set();
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }),
      });
    });
  });
}

function closedPort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-render-e2e-'));
  const sub = (n) => { const p = path.join(dir, n); fs.mkdirSync(p, { recursive: true }); return p; };
  return {
    dir,
    cwd: sub('cwd'),
    tmp: sub('tmp'),
    env: {
      HOME: sub('home'),
      XDG_CONFIG_HOME: sub('config'),
      XDG_CACHE_HOME: sub('cache'),
      XDG_STATE_HOME: sub('state'),
    },
  };
}

function runRender(box, args, { env = {}, onSpawn } = {}) {
  return new Promise((resolve) => {
    const childEnv = {
      ...process.env,
      ...box.env,
      TMPDIR: box.tmp,
      PLAYWRIGHT_BROWSERS_PATH: PW_BROWSERS,
      BROWSER_CHANNEL: 'playwright-chromium',
      DEBUG: 'pw:browser',
      ...env,
    };
    delete childEnv.IBR_LOG_DIR;
    const started = Date.now();
    const proc = spawn(process.execPath, [INDEX, 'render', ...args], {
      cwd: box.cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    onSpawn?.(proc, () => stderr);
    proc.on('close', (code, signal) => resolve({ code, signal, stdout, stderr, ms: Date.now() - started }));
  });
}

function lastJson(stderr) {
  const lines = stderr.trim().split('\n').filter(l => l.startsWith('{"error"'));
  return JSON.parse(lines.pop());
}

function browserPid(stderr) {
  const m = stderr.match(/<launched> pid=(\d+)/);
  return m ? Number(m[1]) : null;
}

// Playwright starts the browser as its own process group (pgid = pid).
function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function expectCleanClose(r, box) {
  const pid = browserPid(r.stderr);
  expect(pid, 'browser launch line missing from the Playwright log').toBeTruthy();
  // Closed through Playwright: graceful close, browser exits 0 on its own.
  expect(r.stderr).toMatch(new RegExp(`\\[pid=${pid}\\] <gracefully close start>`));
  expect(r.stderr).toMatch(new RegExp(`\\[pid=${pid}\\] <process did exit: exitCode=0, signal=null>`));
  expect(r.stderr).toMatch(new RegExp(`\\[pid=${pid}\\] <gracefully close end>`));
  expect(r.stderr).not.toMatch(/<will force kill>/);
  if (POSIX) expect(groupAlive(pid), 'browser process group still alive').toBe(false);
  expect(fs.readdirSync(box.tmp), 'TMPDIR not empty after the run').toEqual([]);
  expect(fs.existsSync(path.join(box.cwd, 'logs')), 'logs/ created in cwd').toBe(false);
}

// macOS copies a signed .app it runs into a code-sign clone under
// <DARWIN_USER_TEMP_DIR>/../X. The headless shell is not a signed app.
function codeSignClones() {
  if (process.platform !== 'darwin') return null;
  try {
    const t = execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
    const x = path.join(path.dirname(t.replace(/\/$/, '')), 'X');
    if (!fs.existsSync(x)) return 0;
    let n = 0;
    for (const e of fs.readdirSync(x)) {
      if (e.includes('code_sign_clone')) n += fs.readdirSync(path.join(x, e)).length;
    }
    return n;
  } catch { return null; }
}

describe('ibr render', () => {
  let web;
  let clonesBefore;

  beforeAll(async () => {
    web = await startServer();
    clonesBefore = codeSignClones();
  });

  const boxes = [];

  afterAll(async () => {
    await web.close();
    for (const b of boxes) fs.rmSync(b.dir, { recursive: true, force: true });
  });

  const fresh = () => { const b = sandbox(); boxes.push(b); return b; };

  it('writes the whole rendered document (content filled after load) to stdout, nothing else', async () => {
    const b = fresh();
    const r = await runRender(b, ['--wait-for', '#done', `${web.base}/async.html`]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(r.stdout.endsWith('</html>')).toBe(true);
    expect(r.stdout).toContain('filled by fetch');
    // attributes kept: this is the DOM, not a simplified view
    expect(r.stdout).toContain('<body data-state="done">');
    expect(r.stdout).toContain('data-kind="late"');
    // no log lines, no headers, no colour codes on stdout
    expect(r.stdout).not.toMatch(/\x1b\[|===|info:|debug:/);
    expectCleanClose(r, b);
  }, 30000);

  it('default settle waits for the post-load fetch without --wait-for', async () => {
    const b = fresh();
    const r = await runRender(b, [`${web.base}/async.html`]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('filled by fetch');
    expectCleanClose(r, b);
  }, 30000);

  it('-s writes the outerHTML of the first match only', async () => {
    const b = fresh();
    const r = await runRender(b, ['--wait-for', '#done', '-s', '#main', `${web.base}/async.html`]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.startsWith('<main id="main">')).toBe(true);
    expect(r.stdout.endsWith('</main>')).toBe(true);
    expect(r.stdout).toContain('filled by fetch');
    expect(r.stdout).not.toContain('<body');
  }, 30000);

  it('-s with no match exits 5 with SELECTOR_NOT_FOUND and writes nothing', async () => {
    const b = fresh();
    const r = await runRender(b, ['--json', '--settle-ms', '0', '-s', '#absent', `${web.base}/static.html`]);
    expect(r.code).toBe(5);
    expect(r.stdout).toBe('');
    expect(lastJson(r.stderr).error.code).toBe('SELECTOR_NOT_FOUND');
    expectCleanClose(r, b);
  }, 30000);

  it('-o writes the document to the file and keeps stdout empty', async () => {
    const b = fresh();
    const out = path.join(b.dir, 'out', 'page.html');
    const r = await runRender(b, ['--wait-for', '#done', '-o', out, `${web.base}/async.html`]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(fs.readFileSync(out, 'utf8')).toContain('filled by fetch');
  }, 30000);

  it('--wait-for survives a script navigation', async () => {
    const b = fresh();
    const r = await runRender(b, ['--wait-for', '#done', `${web.base}/redirect.html`]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('filled by fetch');
    expect(r.stdout).toContain('<title>render: content after load</title>');
  }, 30000);

  it('renders a file:// target', async () => {
    const b = fresh();
    const r = await runRender(b, ['--settle-ms', '0', pathToFileURL(path.join(FIXTURES, 'static.html')).href]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('<article id="story" data-id="42">');
  }, 30000);

  it('--wait-for timeout exits 5 with WAIT_TIMEOUT, still writes the document, closes cleanly', async () => {
    const b = fresh();
    const r = await runRender(b, ['--json', '--settle-ms', '0', '--wait-for', '#never', '--timeout', '1500', `${web.base}/static.html`]);
    expect(r.code).toBe(5);
    expect(lastJson(r.stderr).error.code).toBe('WAIT_TIMEOUT');
    expect(r.stdout).toContain('<article id="story"');
    expectCleanClose(r, b);
  }, 30000);

  it('the overall --timeout bounds a hanging navigation: exit 5 TIMEOUT, clean close', async () => {
    const b = fresh();
    const r = await runRender(b, ['--json', '--timeout', '1500', `${web.base}/hang`]);
    expect(r.code).toBe(5);
    expect(lastJson(r.stderr).error.code).toBe('TIMEOUT');
    expect(r.stdout).toBe('');
    expect(r.ms).toBeLessThan(15000);
    expectCleanClose(r, b);
  }, 30000);

  it('usage errors exit 2 without launching a browser', async () => {
    const b = fresh();
    for (const args of [[], ['--bogus', `${web.base}/static.html`], ['--timeout', 'x', `${web.base}/static.html`]]) {
      const r = await runRender(b, ['--json', ...args]);
      expect(r.code, JSON.stringify(args)).toBe(2);
      expect(lastJson(r.stderr).error.code).toBe('USAGE');
      expect(browserPid(r.stderr)).toBeNull();
    }
  }, 30000);

  it('a refused connection exits 4 with NAVIGATION_FAILED, not a config error', async () => {
    const b = fresh();
    const port = await closedPort();
    const r = await runRender(b, ['--json', `http://127.0.0.1:${port}/`]);
    expect(r.code).toBe(4);
    const { error } = lastJson(r.stderr);
    expect(error.code).toBe('NAVIGATION_FAILED');
    expect(error.message).toContain('ERR_CONNECTION_REFUSED');
    expectCleanClose(r, b);
  }, 30000);

  it('an unsafe port exits 4', async () => {
    const b = fresh();
    const r = await runRender(b, ['--json', 'http://127.0.0.1:6000/']);
    expect(r.code).toBe(4);
    expect(lastJson(r.stderr).error.message).toContain('ERR_UNSAFE_PORT');
  }, 30000);

  it('an HTTP error status exits 4 and writes nothing', async () => {
    const b = fresh();
    const r = await runRender(b, ['--json', `${web.base}/status/500`]);
    expect(r.code).toBe(4);
    expect(r.stdout).toBe('');
    expect(lastJson(r.stderr).error.message).toMatch(/HTTP 500/);
  }, 30000);

  it('a missing file:// target exits 4', async () => {
    const b = fresh();
    const r = await runRender(b, ['--json', pathToFileURL(path.join(b.dir, 'nope.html')).href]);
    expect(r.code).toBe(4);
    expect(lastJson(r.stderr).error.code).toBe('NAVIGATION_FAILED');
  }, 30000);

  it('a browser that cannot start exits 3', async () => {
    const b = fresh();
    const r = await runRender(b, ['--json', `${web.base}/static.html`], {
      env: { BROWSER_EXECUTABLE_PATH: path.join(b.dir, 'no-such-browser') },
    });
    expect(r.code).toBe(3);
    expect(lastJson(r.stderr).error.code).toMatch(/^BROWSER_/);
  }, 30000);

  it('without --json an error is a plain line, not JSON', async () => {
    const b = fresh();
    const r = await runRender(b, [`http://127.0.0.1:6000/`]);
    expect(r.code).toBe(4);
    expect(r.stderr).toMatch(/^ibr render: .*ERR_UNSAFE_PORT/m);
    expect(r.stderr).not.toMatch(/^\{"error"/m);
  }, 30000);

  for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    it.skipIf(!POSIX)(`${sig} mid-run closes the browser through Playwright and exits ${code}`, async () => {
      const b = fresh();
      const r = await runRender(
        b,
        ['--json', '--settle-ms', '0', '--wait-for', '#never', '--timeout', '60000', `${web.base}/static.html?${sig}`],
        {
          onSpawn: (proc) => {
            const poll = setInterval(() => {
              if (web.requests.includes(`/static.html?${sig}`)) {
                clearInterval(poll);
                proc.kill(sig);
              }
            }, 25);
            proc.on('close', () => clearInterval(poll));
          },
        },
      );
      expect(r.code, r.stderr).toBe(code);
      expect(r.ms).toBeLessThan(15000);
      expect(lastJson(r.stderr).error.code).toBe('INTERRUPTED');
      expectCleanClose(r, b);
    }, 30000);
  }

  it.skipIf(process.platform !== 'darwin')('leaves no new code-sign clones behind', () => {
    const after = codeSignClones();
    expect(after).not.toBeNull();
    expect(after).toBeLessThanOrEqual(clonesBefore);
  });
});
