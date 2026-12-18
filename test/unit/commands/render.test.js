/**
 * `ibr render <url>` against a stubbed browser: argument parsing, the
 * exit-code table, error classification, output routing and the clean
 * close of the browser on every path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), transports: [] },
}));

const {
  parseRenderArgs,
  renderEnv,
  signedAppWarning,
  exitCodeFor,
  EXIT_CODES,
  runRender,
  renderCommand,
  DEFAULT_TIMEOUT_MS,
} = await import('../../../src/commands/render.js');
const { default: logger } = await import('../../../src/utils/logger.js');

function timeoutError(msg = 'Timeout exceeded') {
  const err = new Error(msg);
  err.name = 'TimeoutError';
  return err;
}

const DOC = '<!DOCTYPE html><html><head></head><body><main id="m" data-x="1">hi</main></body></html>';

function stubPage({
  html = DOC,
  status = 200,
  gotoError = null,
  waitError = null,
  match = '<main id="m" data-x="1">hi</main>',
  queryError = null,
} = {}) {
  const calls = [];
  return {
    calls,
    goto: vi.fn(async (url, opts) => {
      calls.push(['goto', url, opts]);
      if (gotoError) throw gotoError;
      return status === null ? null : { status: () => status };
    }),
    waitForSelector: vi.fn(async (sel, opts) => {
      calls.push(['waitForSelector', sel, opts]);
      if (waitError) throw waitError;
      return {};
    }),
    waitForLoadState: vi.fn(async (state, opts) => {
      calls.push(['waitForLoadState', state, opts]);
    }),
    content: vi.fn(async () => html),
    $: vi.fn(async (sel) => {
      calls.push(['$', sel]);
      if (queryError) throw queryError;
      return match === null ? null : { evaluate: async () => match };
    }),
  };
}

function stubResolve(page, { launchError = null } = {}) {
  const handle = {
    browser: { contexts: () => [], newContext: vi.fn(async () => ({ newPage: async () => page })) },
    context: null,
    close: vi.fn(async () => {}),
  };
  const resolve = vi.fn(async () => {
    if (launchError) throw launchError;
    return handle;
  });
  return { resolve, handle };
}

function sink() {
  const chunks = [];
  return { write: (c) => { chunks.push(String(c)); return true; }, text: () => chunks.join('') };
}

describe('parseRenderArgs', () => {
  it('takes the url and defaults', () => {
    expect(parseRenderArgs(['https://example.com'])).toEqual({
      url: 'https://example.com',
      output: null,
      waitFor: null,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      settleMs: null,
      selector: null,
      json: false,
      help: false,
    });
  });

  it('parses every flag', () => {
    expect(parseRenderArgs([
      '--wait-for', '#done', '--timeout', '5000', '--settle-ms', '0',
      '-s', 'main', '-o', 'out.html', '--json', 'file:///tmp/x.html',
    ])).toMatchObject({
      url: 'file:///tmp/x.html', waitFor: '#done', timeoutMs: 5000, settleMs: 0,
      selector: 'main', output: 'out.html', json: true,
    });
  });

  it('accepts long and = forms', () => {
    expect(parseRenderArgs(['--output=o.html', '--selector=main', '--wait-for=#a', '--timeout=10', 'http://x.test/']))
      .toMatchObject({ output: 'o.html', selector: 'main', waitFor: '#a', timeoutMs: 10 });
  });

  it('--help needs no url', () => {
    expect(parseRenderArgs(['--help']).help).toBe(true);
  });

  const usage = [
    [[], /requires a URL/],
    [['a', 'b'], /one URL/],
    [['--nope', 'http://x.test/'], /Unknown flag "--nope"/],
    [['--timeout', 'abc', 'http://x.test/'], /--timeout/],
    [['--timeout', '0', 'http://x.test/'], /--timeout/],
    [['--settle-ms', '-1', 'http://x.test/'], /--settle-ms/],
    [['--wait-for'], /--wait-for requires/],
    [['-s', '', 'http://x.test/'], /-s requires/],
    [['ftp://x.test/'], /http, https or file/],
    [['not a url'], /http, https or file/],
  ];
  for (const [args, msg] of usage) {
    it(`usage error: ${JSON.stringify(args)}`, () => {
      let err;
      try { parseRenderArgs(args); } catch (e) { err = e; }
      expect(err?.code).toBe('USAGE');
      expect(err.message).toMatch(msg);
    });
  }
});

describe('exit-code table', () => {
  it('maps every error code to its documented exit status', () => {
    expect(EXIT_CODES).toEqual({
      OK: 0, INTERNAL: 1, USAGE: 2, BROWSER: 3, NAVIGATION: 4, TIMEOUT: 5, SIGINT: 130, SIGTERM: 143,
    });
    expect(exitCodeFor('USAGE')).toBe(2);
    expect(exitCodeFor('BROWSER_LAUNCH_FAILED')).toBe(3);
    expect(exitCodeFor('BROWSER_NOT_FOUND')).toBe(3);
    expect(exitCodeFor('NAVIGATION_FAILED')).toBe(4);
    expect(exitCodeFor('WAIT_TIMEOUT')).toBe(5);
    expect(exitCodeFor('SELECTOR_NOT_FOUND')).toBe(5);
    expect(exitCodeFor('TIMEOUT')).toBe(5);
    expect(exitCodeFor('RUNTIME_ERROR')).toBe(1);
    expect(exitCodeFor('ANYTHING_ELSE')).toBe(1);
  });
});

describe('renderEnv', () => {
  it('defaults the browser to the bundled headless shell', () => {
    expect(renderEnv({}).BROWSER_CHANNEL).toBe('playwright-chromium');
  });

  it('keeps an explicit browser choice', () => {
    expect(renderEnv({ BROWSER_CHANNEL: 'brave' }).BROWSER_CHANNEL).toBe('brave');
    expect(renderEnv({ BROWSER_EXECUTABLE_PATH: '/x' }).BROWSER_CHANNEL).toBeUndefined();
    expect(renderEnv({ BROWSER_CDP_URL: 'ws://x' }).BROWSER_CHANNEL).toBeUndefined();
  });

  it('does not mutate its input', () => {
    const env = {};
    renderEnv(env);
    expect(env).toEqual({});
  });
});

describe('signedAppWarning', () => {
  it('warns on darwin for a signed Chrome-family app', () => {
    expect(signedAppWarning({ channel: 'chrome' }, 'darwin')).toMatch(/signed/);
    expect(signedAppWarning({ channel: 'msedge' }, 'darwin')).toMatch(/signed/);
    expect(signedAppWarning({ executablePath: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' }, 'darwin'))
      .toMatch(/signed/);
  });

  it('is silent for the headless shell and off darwin', () => {
    expect(signedAppWarning({ channel: null, executablePath: null }, 'darwin')).toBeNull();
    expect(signedAppWarning({ channel: 'chrome' }, 'linux')).toBeNull();
    expect(signedAppWarning(null, 'darwin')).toBeNull();
  });
});

describe('runRender', () => {
  const base = (over = {}) => ({ ...parseRenderArgs(['http://x.test/']), ...over });

  it('returns the whole serialised document and closes the browser', async () => {
    const page = stubPage();
    const { resolve, handle } = stubResolve(page);
    const out = await runRender(base(), { resolve, env: {} });
    expect(out).toBe(DOC);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('launches headless without Playwright signal handlers, bounded by the deadline', async () => {
    const page = stubPage();
    const { resolve } = stubResolve(page);
    await runRender(base({ timeoutMs: 4000 }), { resolve, env: {} });
    const [env, overrides] = resolve.mock.calls[0];
    expect(env.BROWSER_CHANNEL).toBe('playwright-chromium');
    expect(overrides).toMatchObject({ headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    expect(overrides.timeout).toBeGreaterThan(0);
    expect(overrides.timeout).toBeLessThanOrEqual(4000);
  });

  it('waits for the selector (attached) before the settle, then serialises', async () => {
    const page = stubPage();
    const { resolve } = stubResolve(page);
    await runRender(base({ waitFor: '#done', settleMs: 250 }), { resolve, env: {} });
    const names = page.calls.map(c => c[0]);
    expect(names).toEqual(['goto', 'waitForSelector', 'waitForLoadState']);
    expect(page.calls[0][2]).toMatchObject({ waitUntil: 'load' });
    expect(page.calls[1][2]).toMatchObject({ state: 'attached' });
    expect(page.calls[2][2].timeout).toBe(250);
  });

  it('--settle-ms 0 skips the network-idle settle', async () => {
    const page = stubPage();
    const { resolve } = stubResolve(page);
    await runRender(base({ settleMs: 0 }), { resolve, env: {} });
    expect(page.waitForLoadState).not.toHaveBeenCalled();
  });

  it('-s returns the outerHTML of the first match', async () => {
    const page = stubPage();
    const { resolve } = stubResolve(page);
    expect(await runRender(base({ selector: 'main' }), { resolve, env: {} }))
      .toBe('<main id="m" data-x="1">hi</main>');
  });

  async function failure(over, pageOpts = {}, resolveOpts = {}) {
    const page = stubPage(pageOpts);
    const { resolve, handle } = stubResolve(page, resolveOpts);
    let err;
    try { await runRender(base(over), { resolve, env: {} }); } catch (e) { err = e; }
    return { err, handle };
  }

  it('-s with no match is SELECTOR_NOT_FOUND (exit 5)', async () => {
    const { err, handle } = await failure({ selector: '#missing' }, { match: null });
    expect(err.code).toBe('SELECTOR_NOT_FOUND');
    expect(err.message).toContain('#missing');
    expect(handle.close).toHaveBeenCalled();
  });

  it('an invalid selector is a usage error', async () => {
    const { err } = await failure({ selector: 'a[' }, {
      queryError: new Error('Unexpected token "[" while parsing css selector "a[".'),
    });
    expect(err.code).toBe('USAGE');
  });

  it('a launch failure is BROWSER_LAUNCH_FAILED (exit 3)', async () => {
    const { err } = await failure({}, {}, { launchError: new Error('spawn ENOENT') });
    expect(err.code).toBe('BROWSER_LAUNCH_FAILED');
    expect(exitCodeFor(err.code)).toBe(3);
  });

  it('a missing browser keeps BROWSER_NOT_FOUND (exit 3)', async () => {
    const e = new Error('not installed');
    e.code = 'BROWSER_NOT_FOUND';
    const { err } = await failure({}, {}, { launchError: e });
    expect(err.code).toBe('BROWSER_NOT_FOUND');
  });

  it('a refused connection is NAVIGATION_FAILED, never a config error', async () => {
    const { err, handle } = await failure({}, {
      gotoError: new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://x.test/'),
    });
    expect(err.code).toBe('NAVIGATION_FAILED');
    expect(err.message).toContain('ERR_CONNECTION_REFUSED');
    expect(handle.close).toHaveBeenCalled();
  });

  it('an HTTP error status on the document is NAVIGATION_FAILED', async () => {
    const { err } = await failure({}, { status: 404 });
    expect(err.code).toBe('NAVIGATION_FAILED');
    expect(err.message).toMatch(/HTTP 404/);
  });

  it('a null response (file:// and same-document) is fine', async () => {
    const page = stubPage({ status: null });
    const { resolve } = stubResolve(page);
    expect(await runRender(base(), { resolve, env: {} })).toBe(DOC);
  });

  it('a navigation that runs out of time is TIMEOUT (exit 5)', async () => {
    const { err } = await failure({}, { gotoError: timeoutError() });
    expect(err.code).toBe('TIMEOUT');
  });

  it('a wait-for timeout is WAIT_TIMEOUT and carries the document as it stood', async () => {
    const { err, handle } = await failure({ waitFor: '#never' }, { waitError: timeoutError() });
    expect(err.code).toBe('WAIT_TIMEOUT');
    expect(err.message).toContain('#never');
    expect(err.payload).toBe(DOC);
    expect(handle.close).toHaveBeenCalled();
  });
});

describe('renderCommand', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-render-unit-'));
    logger.warn.mockClear();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function run(args, pageOpts = {}, resolveOpts = {}) {
    const page = stubPage(pageOpts);
    const { resolve, handle } = stubResolve(page, resolveOpts);
    const stdout = sink();
    const stderr = sink();
    const code = await renderCommand(args, {
      resolve, env: {}, stdout, stderr, installSignals: false, platform: 'linux',
    });
    return { code, stdout: stdout.text(), stderr: stderr.text(), handle };
  }

  it('writes only the payload to stdout and exits 0', async () => {
    const r = await run(['http://x.test/']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(DOC);
    expect(r.stderr).toBe('');
  });

  it('-o writes the payload to the file (parents created), nothing on stdout', async () => {
    const out = path.join(dir, 'a', 'b', 'page.html');
    const r = await run(['-o', out, 'http://x.test/']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(fs.readFileSync(out, 'utf8')).toBe(DOC);
  });

  it('an unwritable -o path is an internal error (exit 1)', async () => {
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, 'x');
    const r = await run(['--json', '-o', path.join(file, 'page.html'), 'http://x.test/']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr.trim().split('\n').pop()).error.code).toBe('RUNTIME_ERROR');
  });

  it('a usage error exits 2 before any launch', async () => {
    const r = await run(['--nope', 'http://x.test/']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^ibr render: /);
    expect(r.stdout).toBe('');
  });

  it('--json writes the error envelope as the last stderr line', async () => {
    const r = await run(['--json', 'http://x.test/'], {
      gotoError: new Error('net::ERR_NAME_NOT_RESOLVED'),
    });
    expect(r.code).toBe(4);
    const env = JSON.parse(r.stderr.trim().split('\n').pop());
    expect(env).toEqual({ error: { code: 'NAVIGATION_FAILED', message: expect.stringContaining('ERR_NAME_NOT_RESOLVED') } });
  });

  it('without --json the error is one human line', async () => {
    const r = await run(['http://x.test/'], { gotoError: new Error('net::ERR_NAME_NOT_RESOLVED') });
    expect(r.stderr).toMatch(/^ibr render: .*ERR_NAME_NOT_RESOLVED.*\n$/);
    expect(r.stderr).not.toMatch(/^\{/m);
  });

  it('a wait-for timeout still writes the document, then exits 5', async () => {
    const r = await run(['--wait-for', '#never', 'http://x.test/'], { waitError: timeoutError() });
    expect(r.code).toBe(5);
    expect(r.stdout).toBe(DOC);
  });

  it('--help prints render usage to stdout and exits 0', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/ibr render <url>/);
    expect(r.stdout).toMatch(/Exit codes/);
  });

  it('the overall --timeout closes the browser and exits 5', async () => {
    const page = stubPage();
    let release;
    page.goto = vi.fn(() => new Promise((_, reject) => { release = reject; }));
    const { resolve, handle } = stubResolve(page);
    handle.close = vi.fn(async () => { release?.(new Error('Target page, context or browser has been closed')); });
    const stderr = sink();
    const code = await renderCommand(['--json', '--timeout', '50', 'http://x.test/'], {
      resolve, env: {}, stdout: sink(), stderr, installSignals: false, platform: 'linux',
    });
    expect(code).toBe(5);
    expect(handle.close).toHaveBeenCalled();
    expect(JSON.parse(stderr.text().trim().split('\n').pop()).error.code).toBe('TIMEOUT');
  });

  it('a signal closes the browser through the handle, then exits 128+n', async () => {
    const page = stubPage();
    let release;
    page.goto = vi.fn(() => new Promise((_, reject) => { release = reject; }));
    const { resolve, handle } = stubResolve(page);
    const order = [];
    handle.close = vi.fn(async () => {
      order.push('close');
      release?.(new Error('Target page, context or browser has been closed'));
    });
    const signals = {};
    const stderr = sink();
    const pending = renderCommand(['--json', 'http://x.test/'], {
      resolve, env: {}, stdout: sink(), stderr, platform: 'linux',
      installSignals: true,
      onSignal: (sig, fn) => { signals[sig] = fn; },
      offSignal: () => {},
    });
    await vi.waitFor(() => expect(page.goto).toHaveBeenCalled());
    signals.SIGTERM();
    const code = await pending;
    order.push('exit');
    expect(code).toBe(143);
    expect(order).toEqual(['close', 'exit']);
    expect(JSON.parse(stderr.text().trim().split('\n').pop()).error.code).toBe('INTERRUPTED');
  });

  it('warns once on darwin when the browser is a signed app', async () => {
    const page = stubPage();
    const { resolve } = stubResolve(page);
    await renderCommand(['http://x.test/'], {
      resolve, env: { BROWSER_CHANNEL: 'chrome' }, stdout: sink(), stderr: sink(),
      installSignals: false, platform: 'darwin', target: () => ({ channel: 'chrome' }),
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/signed/);
  });
});
