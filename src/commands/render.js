/**
 * `ibr render <url>` — a plain renderer: load the page in a headless
 * browser and write the rendered DOM (`page.content()`, or the outerHTML of
 * one element with -s). No AI step, no simplifier, no update check.
 *
 * Contract:
 *   - stdout carries only the payload (or nothing with -o); logs go to stderr.
 *   - one deadline (--timeout) bounds launch, navigation, wait and output.
 *   - every exit path closes the browser through Playwright (browser.close()),
 *     including a timeout and SIGTERM/SIGINT; Playwright's own signal
 *     handlers are turned off so nothing kills the browser first.
 *   - exit codes: see EXIT_CODES / RENDER_USAGE.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveBrowser } from '../browser/index.js';
import { getTarget } from '../browser/launchDiagnostics.js';
import { CliError, ensureCliError, serializeCliError } from '../utils/cliErrors.js';
import { NAV_SETTLE_MS } from '../utils/constants.js';
import logger from '../utils/logger.js';
import { redactedJson } from '../utils/secrets.js';

export const DEFAULT_TIMEOUT_MS = 30000;

/** Bound on browser.close() during shutdown before the process exits anyway. */
const CLOSE_GRACE_MS = 10000;

/**
 * The deadline backstop fires this long after --timeout, so a step that hit
 * its own deadline (e.g. --wait-for) can still capture the document.
 */
const BACKSTOP_MARGIN_MS = 1000;

export const EXIT_CODES = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  BROWSER: 3,
  NAVIGATION: 4,
  TIMEOUT: 5,
  SIGINT: 130,
  SIGTERM: 143,
});

const EXIT_BY_CODE = {
  USAGE: EXIT_CODES.USAGE,
  BROWSER_NOT_FOUND: EXIT_CODES.BROWSER,
  BROWSER_LAUNCH_FAILED: EXIT_CODES.BROWSER,
  BROWSER_LAUNCH_TIMEOUT: EXIT_CODES.BROWSER,
  NAVIGATION_FAILED: EXIT_CODES.NAVIGATION,
  WAIT_TIMEOUT: EXIT_CODES.TIMEOUT,
  SELECTOR_NOT_FOUND: EXIT_CODES.TIMEOUT,
  TIMEOUT: EXIT_CODES.TIMEOUT,
};

const SIGNAL_EXIT = { SIGINT: EXIT_CODES.SIGINT, SIGTERM: EXIT_CODES.SIGTERM };

/** @param {string} code  CliError code */
export function exitCodeFor(code) {
  return EXIT_BY_CODE[code] ?? EXIT_CODES.INTERNAL;
}

export const RENDER_USAGE = `Usage: ibr render <url> [flags]

Write the rendered DOM of <url> (http, https or file) to stdout.
No AI step, no DOM simplifier: the document as the browser serialises it.

Flags:
  -o, --output <path>     write to <path> instead of stdout (parent dirs created)
  -s, --selector <css>    write the outerHTML of the first match only
      --wait-for <css>    wait until <css> is attached (survives navigations)
      --timeout <ms>      deadline for the whole run [default: ${DEFAULT_TIMEOUT_MS}]
      --settle-ms <n>     cap on the network-idle wait after load / --wait-for
                          [default: BROWSER_SETTLE_MS or 3000; 0 skips it]
      --json              on failure, write {"error":{"code","message"}} to stderr
  -h, --help              show this help

Exit codes:
  0    ok
  1    internal error (including an unwritable -o path)
  2    usage error (bad flag, missing or unsupported URL, invalid selector)
  3    browser could not be started
  4    navigation failed (DNS, refused, unsafe port, missing file, HTTP status >= 400)
  5    content not ready: --wait-for timed out, -s matched nothing, or --timeout passed
  130  interrupted by SIGINT (browser closed first)
  143  terminated by SIGTERM (browser closed first)
`;

function usageError(message) {
  return new CliError('USAGE', `${message} Run "ibr render --help" for usage.`);
}

const VALUE_FLAGS = {
  '-o': 'output',
  '--output': 'output',
  '-s': 'selector',
  '--selector': 'selector',
  '--wait-for': 'waitFor',
  '--timeout': 'timeoutMs',
  '--settle-ms': 'settleMs',
};

function parseMs(flag, raw, { allowZero }) {
  const text = String(raw ?? '').trim();
  const n = /^\d+$/.test(text) ? Number.parseInt(text, 10) : NaN;
  if (!Number.isFinite(n) || (!allowZero && n === 0)) {
    throw usageError(
      `${flag} needs a ${allowZero ? 'non-negative' : 'positive'} integer in milliseconds (got: ${raw}).`,
    );
  }
  return n;
}

/**
 * Parse argv after the `render` token.
 * @param {string[]} args
 * @returns {{ url: string|null, output: string|null, waitFor: string|null,
 *   timeoutMs: number, settleMs: number|null, selector: string|null,
 *   json: boolean, help: boolean }}
 * @throws {CliError} USAGE
 */
export function parseRenderArgs(args) {
  const opts = {
    url: null,
    output: null,
    waitFor: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    settleMs: null,
    selector: null,
    json: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }

    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (VALUE_FLAGS[flag]) {
      let value;
      if (eq > 0) {
        value = arg.slice(eq + 1);
      } else {
        value = args[i + 1];
        i++;
      }
      if (value === undefined || value === '') {
        throw usageError(`${flag} requires a value.`);
      }
      const key = VALUE_FLAGS[flag];
      if (key === 'timeoutMs') opts.timeoutMs = parseMs(flag, value, { allowZero: false });
      else if (key === 'settleMs') opts.settleMs = parseMs(flag, value, { allowZero: true });
      else opts[key] = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw usageError(`Unknown flag "${arg}".`);
    }
    if (opts.url) {
      throw usageError(`render takes one URL (got "${opts.url}" and "${arg}").`);
    }
    opts.url = arg;
  }

  if (opts.help) return opts;
  if (!opts.url) {
    throw usageError('render requires a URL argument, e.g. ibr render https://example.com.');
  }
  let protocol = null;
  try { protocol = new URL(opts.url).protocol; } catch { /* reported below */ }
  if (!['http:', 'https:', 'file:'].includes(protocol)) {
    throw usageError(`URL must be http, https or file (got: ${opts.url}).`);
  }
  return opts;
}

/**
 * Environment for the browser resolver. With no browser chosen, render uses
 * Playwright's bundled headless shell: a plain binary, never a signed .app.
 * @param {NodeJS.ProcessEnv} env
 */
export function renderEnv(env) {
  const out = { ...env };
  const chosen = env.BROWSER_CHANNEL || env.BROWSER_EXECUTABLE_PATH
    || env.BROWSER_CDP_URL || env.LIGHTPANDA_WS;
  if (!chosen) out.BROWSER_CHANNEL = 'playwright-chromium';
  return out;
}

const SIGNED_CHANNELS = /^(chrome|msedge)(-beta|-dev|-canary)?$/;

/**
 * On macOS a signed browser app started headless leaves a code-sign clone
 * behind when it is killed hard. Warn when the resolved browser is one.
 * @param {{ channel?: string|null, executablePath?: string|null }|null} target
 * @param {string} platform
 * @returns {string|null}
 */
export function signedAppWarning(target, platform) {
  if (platform !== 'darwin' || !target) return null;
  const signed = (target.channel && SIGNED_CHANNELS.test(target.channel))
    || (target.executablePath && /\.app\//.test(target.executablePath));
  if (!signed) return null;
  const what = target.executablePath || target.channel;
  return `render: browser "${what}" is a signed macOS app; if it is killed hard it can leave ` +
    'a code-sign clone in the user temp dir. Unset BROWSER_CHANNEL / BROWSER_EXECUTABLE_PATH ' +
    'to use the bundled headless shell.';
}

const SELECTOR_SYNTAX = /while parsing (css )?selector|is not a valid selector|Unexpected token|SyntaxError/i;

function isTimeout(err) {
  return err?.name === 'TimeoutError';
}

function firstLine(err) {
  return String(err?.message || err || 'unknown error').split('\n')[0];
}

/**
 * One render session: owns the browser handle so a timeout or a signal can
 * close it whatever step the run is in.
 */
function createSession(resolve, env) {
  let handlePromise = null;
  let closing = null;
  return {
    launch(overrides) {
      handlePromise = resolve(env, overrides);
      return handlePromise;
    },
    close() {
      if (!closing) {
        closing = (async () => {
          if (!handlePromise) return;
          let handle;
          try { handle = await handlePromise; } catch { return; }
          await handle.close();
        })();
      }
      return closing;
    },
  };
}

async function serialise(page, selector) {
  if (!selector) return page.content();
  let el;
  try {
    el = await page.$(selector);
  } catch (err) {
    if (SELECTOR_SYNTAX.test(err?.message)) {
      throw usageError(`-s "${selector}" is not a valid CSS selector: ${firstLine(err)}`);
    }
    throw err;
  }
  if (!el) {
    throw new CliError(
      'SELECTOR_NOT_FOUND',
      `-s "${selector}" matched no element. Add --wait-for "${selector}" if it appears after load.`,
    );
  }
  return el.evaluate((node) => node.outerHTML);
}

/**
 * Load `opts.url` and return the payload. Always closes the browser.
 * Throws a CliError whose code maps to an exit status (exitCodeFor); a
 * WAIT_TIMEOUT error carries the document as it stood in `payload`.
 *
 * @param {ReturnType<typeof parseRenderArgs>} opts
 * @param {object} deps
 * @param {Function} [deps.resolve]   resolveBrowser
 * @param {object}   [deps.env]
 * @param {object}   [deps.session]   shared with the caller's timeout/signal path
 * @param {number}   [deps.deadline]  epoch ms
 * @param {Function} [deps.target]    resolved browser target (for the macOS warning)
 * @param {string}   [deps.platform]
 */
export async function runRender(opts, deps = {}) {
  const {
    resolve = resolveBrowser,
    env = process.env,
    deadline = Date.now() + opts.timeoutMs,
    target = getTarget,
    platform = process.platform,
  } = deps;
  const session = deps.session ?? createSession(resolve, renderEnv(env));
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new CliError('TIMEOUT', `render did not finish within --timeout ${opts.timeoutMs} ms.`);
    return ms;
  };

  try {
    let page;
    try {
      const handle = await session.launch({
        headless: env.BROWSER_HEADLESS?.toLowerCase() !== 'false',
        slowMo: 0,
        timeout: remaining(),
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
      const warning = signedAppWarning(target(), platform);
      if (warning) logger.warn(warning);
      const context = handle.context
        ?? handle.browser.contexts()[0]
        ?? await handle.browser.newContext();
      page = await context.newPage();
    } catch (err) {
      if (err instanceof CliError) throw err;
      const code = err?.code === 'BROWSER_NOT_FOUND' || err?.code === 'BROWSER_LAUNCH_TIMEOUT'
        ? err.code
        : 'BROWSER_LAUNCH_FAILED';
      throw new CliError(code, `browser could not be started: ${firstLine(err)}`, { cause: err });
    }

    logger.debug('render: navigating', { url: opts.url });
    let response;
    try {
      response = await page.goto(opts.url, { waitUntil: 'load', timeout: remaining() });
    } catch (err) {
      if (err instanceof CliError) throw err;
      if (isTimeout(err)) {
        throw new CliError('TIMEOUT', `navigation to ${opts.url} did not finish within --timeout ${opts.timeoutMs} ms.`, { cause: err });
      }
      throw new CliError('NAVIGATION_FAILED', `navigation to ${opts.url} failed: ${firstLine(err)}`, { cause: err });
    }
    const status = response?.status?.() ?? 0;
    if (status >= 400) {
      throw new CliError('NAVIGATION_FAILED', `navigation to ${opts.url} failed: HTTP ${status}.`);
    }

    if (opts.waitFor) {
      try {
        await page.waitForSelector(opts.waitFor, { state: 'attached', timeout: remaining() });
      } catch (err) {
        if (err instanceof CliError) throw err;
        if (SELECTOR_SYNTAX.test(err?.message)) {
          throw usageError(`--wait-for "${opts.waitFor}" is not a valid CSS selector: ${firstLine(err)}`);
        }
        if (!isTimeout(err)) throw err;
        const waitErr = new CliError(
          'WAIT_TIMEOUT',
          `--wait-for "${opts.waitFor}" was not attached within --timeout ${opts.timeoutMs} ms.`,
          { cause: err },
        );
        try { waitErr.payload = await serialise(page, opts.selector); } catch { /* nothing to show */ }
        throw waitErr;
      }
    }

    const settleMs = opts.settleMs ?? NAV_SETTLE_MS;
    if (settleMs > 0) {
      try {
        await page.waitForLoadState('networkidle', { timeout: Math.min(settleMs, remaining()) });
      } catch (err) {
        if (err instanceof CliError || !isTimeout(err)) throw err;
        logger.debug('render: settle cap reached before network idle', { settleMs });
      }
    }

    return await serialise(page, opts.selector);
  } finally {
    await session.close();
  }
}

function writePayload(payload, opts, stdout) {
  if (!opts.output) {
    stdout.write(payload);
    return;
  }
  try {
    fs.mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
    fs.writeFileSync(opts.output, payload, 'utf8');
  } catch (err) {
    throw new CliError('RUNTIME_ERROR', `could not write ${opts.output}: ${firstLine(err)}`, { cause: err });
  }
}

function reportError(err, json, stderr) {
  if (json) {
    stderr.write(`${redactedJson(serializeCliError(err))}\n`);
  } else {
    stderr.write(`ibr render: ${err.message}\n`);
  }
}

/**
 * CLI entry for `ibr render`. Resolves with the process exit code; never
 * rejects. Owns the deadline timer and the SIGTERM/SIGINT handlers, both of
 * which close the browser through the session before resolving.
 *
 * @param {string[]} args  argv after `render`
 * @param {object} [io]
 */
export async function renderCommand(args, io = {}) {
  const {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    resolve = resolveBrowser,
    installSignals = true,
    onSignal = (sig, fn) => process.on(sig, fn),
    offSignal = (sig, fn) => process.off(sig, fn),
    target,
    platform,
  } = io;

  let opts;
  try {
    opts = parseRenderArgs(args);
  } catch (err) {
    const cliError = ensureCliError(err, 'USAGE');
    reportError(cliError, args.includes('--json'), stderr);
    return exitCodeFor(cliError.code);
  }
  if (opts.help) {
    stdout.write(RENDER_USAGE);
    return EXIT_CODES.OK;
  }

  const session = createSession(resolve, renderEnv(env));
  const deadline = Date.now() + opts.timeoutMs;
  let stopped = null; // 'TIMEOUT' | 'SIGINT' | 'SIGTERM'

  let interrupt;
  const interrupted = new Promise((r) => { interrupt = r; });
  const handlers = {};
  const stop = (reason) => {
    if (stopped) return;
    stopped = reason;
    logger.debug('render: stopping, closing the browser', { reason });
    const grace = setTimeout(() => interrupt(reason), CLOSE_GRACE_MS);
    session.close().catch(() => {}).finally(() => {
      clearTimeout(grace);
      interrupt(reason);
    });
  };
  if (installSignals) {
    for (const sig of Object.keys(SIGNAL_EXIT)) {
      handlers[sig] = () => stop(sig);
      onSignal(sig, handlers[sig]);
    }
  }
  // Backstop for steps that take no timeout of their own (context/page
  // creation, serialisation): close the browser just after the deadline.
  const timer = setTimeout(() => stop('TIMEOUT'), opts.timeoutMs + BACKSTOP_MARGIN_MS);

  const work = runRender(opts, { resolve, env, session, deadline, target, platform })
    .then((payload) => ({ payload }), (error) => ({ error }));

  try {
    const first = await Promise.race([work, interrupted.then((reason) => ({ reason }))]);
    if (first.reason && SIGNAL_EXIT[first.reason]) {
      reportError(new CliError('INTERRUPTED', `render interrupted by ${first.reason}; browser closed.`), opts.json, stderr);
      return SIGNAL_EXIT[first.reason];
    }
    const result = first.reason ? await work : first;
    if (stopped && SIGNAL_EXIT[stopped]) {
      reportError(new CliError('INTERRUPTED', `render interrupted by ${stopped}; browser closed.`), opts.json, stderr);
      return SIGNAL_EXIT[stopped];
    }

    if (!result.error) {
      writePayload(result.payload, opts, stdout);
      return EXIT_CODES.OK;
    }

    let cliError = ensureCliError(result.error, 'RUNTIME_ERROR');
    if (stopped === 'TIMEOUT' && exitCodeFor(cliError.code) !== EXIT_CODES.TIMEOUT) {
      // The deadline timer closed the browser under a running step.
      cliError = new CliError('TIMEOUT', `render did not finish within --timeout ${opts.timeoutMs} ms.`, { cause: result.error });
    }
    if (cliError.payload !== undefined) {
      try { writePayload(cliError.payload, opts, stdout); } catch { /* the original error wins */ }
    }
    reportError(cliError, opts.json, stderr);
    return exitCodeFor(cliError.code);
  } catch (err) {
    const cliError = ensureCliError(err, 'RUNTIME_ERROR');
    reportError(cliError, opts.json, stderr);
    return exitCodeFor(cliError.code);
  } finally {
    clearTimeout(timer);
    if (installSignals) {
      for (const [sig, fn] of Object.entries(handlers)) offSignal(sig, fn);
    }
  }
}
