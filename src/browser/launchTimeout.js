/**
 * Launch timeout — bounds the whole launch-to-first-page phase.
 *
 * BROWSER_LAUNCH_TIMEOUT_MS (default 60000, `0` disables). Playwright's own
 * `launch({ timeout })` (BROWSER_TIMEOUT) only bounds the process start; the
 * protocol calls after it (newContext/newPage), CDP connect, camoufox setup
 * and the resolver's other awaits had no bound, so a wedged browser hung ibr
 * forever. One guard covers them all; on expiry it kills the browser child
 * processes (no orphans) and fails with BROWSER_LAUNCH_TIMEOUT naming the step.
 */

import { execFileSync } from 'child_process';
import { CliError } from '../utils/cliErrors.js';
import { getPhase, getTarget, stderrTail, writeBrowserOutput } from './launchDiagnostics.js';

export const DEFAULT_LAUNCH_TIMEOUT_MS = 60000;
export const LAUNCH_TIMEOUT_CODE = 'BROWSER_LAUNCH_TIMEOUT';

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number} ms; 0 = disabled
 * @throws {CliError} CONFIG_ERROR on a non-integer / negative value
 */
export function parseLaunchTimeoutMs(env = process.env) {
  const raw = env.BROWSER_LAUNCH_TIMEOUT_MS;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_LAUNCH_TIMEOUT_MS;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new CliError(
      'CONFIG_ERROR',
      `BROWSER_LAUNCH_TIMEOUT_MS must be a non-negative integer in milliseconds (got: ${raw}). ` +
      'Set BROWSER_LAUNCH_TIMEOUT_MS=60000 for the default, or 0 to disable the launch timeout.'
    );
  }
  return Number.parseInt(text, 10);
}

const EXEC_OPTS = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true };

function parsePids(out) {
  const pids = [];
  for (const line of String(out).split(/\r?\n/)) {
    const n = Number.parseInt(line.trim(), 10);
    if (Number.isInteger(n) && n > 0) pids.push(n);
  }
  return pids;
}

/**
 * Windows: one PowerShell spawn (startup is ~1s) enumerates direct children
 * and tree-kills each (`taskkill /T /F`); prints the pids it handled.
 * Returns null when PowerShell is unusable.
 */
function windowsKillViaPowerShell(pid, exec) {
  const script =
    `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(pid)}' | ForEach-Object { ` +
    '& taskkill.exe /PID $_.ProcessId /T /F *> $null; $_.ProcessId }';
  try {
    return parsePids(exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], EXEC_OPTS));
  } catch {
    return null;
  }
}

/** wmic fallback (removed from newer Windows): enumerate only. */
function windowsChildPidsWmic(pid, exec) {
  try {
    const out = exec('wmic', ['process', 'where', `(ParentProcessId=${pid})`, 'get', 'ProcessId', '/value'], EXEC_OPTS);
    return parsePids(String(out).replace(/ProcessId=/g, ''));
  } catch {
    return [];
  }
}

/**
 * Kill direct children of this process (the launched browser) and, on
 * Windows, their whole tree. Best effort; never throws.
 * POSIX: pgrep -P + SIGKILL. Windows: one PowerShell call (CIM child lookup +
 * taskkill /T /F); wmic lookup + taskkill if PowerShell is unusable.
 */
export function killChildProcesses(pid = process.pid, {
  platform = process.platform, exec = execFileSync, kill = process.kill.bind(process),
} = {}) {
  const killed = [];
  if (platform === 'win32') {
    const handled = windowsKillViaPowerShell(pid, exec);
    if (handled) return handled;
    for (const child of windowsChildPidsWmic(pid, exec)) {
      try {
        exec('taskkill', ['/PID', String(child), '/T', '/F'], EXEC_OPTS);
        killed.push(child);
      } catch {
        try { kill(child, 'SIGKILL'); killed.push(child); } catch { /* already gone */ }
      }
    }
    return killed;
  }
  let out = '';
  try {
    out = exec('pgrep', ['-P', String(pid)], EXEC_OPTS);
  } catch {
    return []; // pgrep exits 1 on no match
  }
  for (const child of parsePids(out)) {
    try { kill(child, 'SIGKILL'); killed.push(child); } catch { /* already gone */ }
  }
  return killed;
}

function describeTarget() {
  const t = getTarget();
  if (!t) return 'target=unresolved';
  const parts = [`kind=${t.kind}`];
  if (t.channel) parts.push(`channel=${t.channel}`);
  if (t.executablePath) parts.push(`executable=${t.executablePath}`);
  return parts.join(' ');
}

function buildError(timeoutMs, step, { cause, reason } = {}) {
  const tail = stderrTail().replace(/\r/g, '').trim(); // Windows CRLF
  const lines = [
    reason ?? `Browser launch timed out after ${timeoutMs}ms`,
    `during step "${step}" (${describeTarget()}).`,
  ];
  let message = lines.join(' ');
  if (tail) message += `\n--- browser stderr tail ---\n${tail}`;
  message += '\nRaise BROWSER_LAUNCH_TIMEOUT_MS (0 disables) or check that the browser starts on its own.';
  return new CliError(LAUNCH_TIMEOUT_CODE, message, { step, cause });
}

/**
 * Playwright's launch TimeoutError carries the browser's output in its call
 * log. Recover it (minus the `<launching>` line, which echoes launch args).
 */
export function browserOutputFromPlaywrightError(err) {
  const msg = String(err?.message ?? '');
  const at = msg.indexOf('Call log:');
  if (at < 0) return '';
  return msg.slice(at + 'Call log:'.length).split('\n')
    .map((l) => l.replace(/^\s*-\s?/, ''))
    .filter((l) => l.trim() && !/^<launching>/.test(l) && !/^<launched>/.test(l))
    .join('\n');
}

const PLAYWRIGHT_GRACE_MS = 1000;

/**
 * Playwright `launch({ timeout })` for a given launch budget. Fires slightly
 * before the overall guard so its error (with the browser's stderr in the
 * call log) is the one reported, and Playwright itself kills the child.
 */
export function playwrightLaunchTimeout(browserTimeoutMs, launchTimeoutMs) {
  if (!(launchTimeoutMs > 0)) return browserTimeoutMs;
  const cap = Math.max(250, launchTimeoutMs - PLAYWRIGHT_GRACE_MS);
  return typeof browserTimeoutMs === 'number' ? Math.min(browserTimeoutMs, cap) : cap;
}

function isLaunchTimeoutLike(err) {
  return Boolean(err) && (err.name === 'TimeoutError' || /CDP ready timeout/.test(err.message || ''));
}

/**
 * @param {object} args
 * @param {number} args.timeoutMs  0 disables the overall timer
 * @returns {{
 *   run: <T>(step: string, fn: () => Promise<T>, opts?: {onLate?: (v: T) => void}) => Promise<T>,
 *   done: () => void,
 *   readonly timedOut: boolean,
 * }}
 */
export function createLaunchGuard({ timeoutMs }) {
  let step = 'start';
  let timedOut = false;
  let timer = null;
  let timeoutPromise = null;

  if (timeoutMs > 0) {
    timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const phase = getPhase();
        const label = phase ? `${step}/${phase}` : step;
        killChildProcesses();
        reject(buildError(timeoutMs, label));
      }, timeoutMs);
    });
    timeoutPromise.catch(() => {}); // never an unhandled rejection
  }

  return {
    get timedOut() { return timedOut; },
    done() { if (timer) clearTimeout(timer); timer = null; },
    run(name, fn, { onLate } = {}) {
      step = name;
      const work = Promise.resolve().then(fn).catch((err) => {
        if (isLaunchTimeoutLike(err)) {
          writeBrowserOutput(browserOutputFromPlaywrightError(err));
          const phase = getPhase();
          throw buildError(timeoutMs, phase ? `${name}/${phase}` : name, {
            cause: err, reason: 'Browser launch timed out',
          });
        }
        throw err;
      });
      work.then((value) => { if (timedOut && onLate) onLate(value); }, () => {});
      return timeoutPromise ? Promise.race([work, timeoutPromise]) : work;
    },
  };
}
