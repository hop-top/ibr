/**
 * Daemon client helpers.
 * Used by index.js when IBR_DAEMON=true or --daemon flag is set.
 * No new dependencies — uses built-in http, child_process, fs, path, crypto.
 */

import fs from 'fs';
import { readFile } from 'fs/promises';
import { spawn } from 'child_process';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { findSecretNames, SECRET_ENV_PREFIX } from './utils/secrets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE =
  process.env.IBR_STATE_FILE ||
  path.join(os.homedir(), '.ibr', 'server.json');
const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 8_000;
// Camoufox's first launch per process runs a host GPU probe launch first:
// 8-14 s cold, measured on macOS arm64.
const CAMOUFOX_POLL_TIMEOUT_MS = 30_000;
const HEALTH_TIMEOUT_MS = 2_000;
const COMMAND_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------

/**
 * Read and parse ~/.ibr/server.json.
 * Returns null on any error (missing, corrupt, etc.).
 * @returns {Promise<{pid:number, port:number, token:string}|null>}
 */
export async function readState() {
  try {
    const raw = await readFile(STATE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Process / health checks
// ---------------------------------------------------------------------------

/**
 * Check if a process with the given PID is alive.
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process; EPERM = exists but no permission to signal
    return err.code === 'EPERM';
  }
}

/**
 * HTTP GET /health with a short timeout.
 * @param {number} port
 * @param {string} _token - unused for health (no auth required)
 * @returns {Promise<boolean>}
 */
export async function healthCheck(port, _token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

/**
 * How long to wait for the daemon to come up: 30 s when the env resolves to
 * Camoufox (firefox-launch), 8 s otherwise. Never launches or downloads.
 * @param {object} [env]
 * @returns {Promise<number>}
 */
export async function startupTimeoutMs(env = process.env) {
  try {
    const resolver = await import('./browser/resolver.js');
    const { record } = await resolver.applyDefaultPolicy(resolver.resolveRecord(env), env);
    return record && record.kind === 'firefox-launch' ? CAMOUFOX_POLL_TIMEOUT_MS : POLL_TIMEOUT_MS;
  } catch {
    return POLL_TIMEOUT_MS;
  }
}

/**
 * Spawn the server process detached (fire-and-forget).
 * Polls state file until it appears and health check passes, or throws on timeout.
 * @returns {Promise<{port:number, token:string}>}
 */
export async function startServer() {
  const serverPath = path.join(__dirname, 'server.js');
  const timeoutMs = await startupTimeoutMs(process.env);

  const child = spawn(process.execPath, [serverPath], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

  // Poll state file
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    const state = await readState();
    if (state && state.port && state.token) {
      const alive = await healthCheck(state.port, state.token);
      if (alive) return { port: state.port, token: state.token };
    }
  }

  throw new Error(
    `ibr daemon did not start within ${timeoutMs / 1000}s. ` +
    `The daemon process may have crashed during startup. ` +
    `Check for errors in the process log, verify env vars (AI_PROVIDER, API key) are set, ` +
    `and confirm a browser is available (run \`ibr browser which\`; ` +
    `bundled Chromium: npx playwright install chromium). ` +
    `To start manually: node src/server.js`
  );
}

/**
 * Ensure a healthy server is running.
 * - If state file missing / process dead / health fails → startServer().
 * @returns {Promise<{port:number, token:string}>}
 */
export async function ensureServer() {
  const state = await readState();

  if (state) {
    const alive = isProcessAlive(state.pid);
    if (alive) {
      const healthy = await healthCheck(state.port, state.token);
      if (healthy) return { port: state.port, token: state.token };
    }
  }

  // Stale or missing — start fresh
  return startServer();
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/**
 * Extra /command body fields: `head` when requested, and the values of any
 * {{secret:NAME}} placeholders in the prompt, taken from THIS process's
 * IBR_SECRET_<NAME> variables (the daemon never reads its own environment).
 */
export function requestExtras(prompt, opts) {
  const extras = {};
  if (opts.head || opts.headPath) extras.head = true;
  const secrets = {};
  for (const name of findSecretNames(prompt)) {
    const v = process.env[SECRET_ENV_PREFIX + name];
    if (typeof v === 'string' && v !== '') secrets[name] = v;
  }
  if (Object.keys(secrets).length) extras.secrets = secrets;
  return extras;
}

/**
 * POST /command with the given prompt.
 * On ECONNREFUSED (retries===0): re-ensure server and retry once.
 * On AbortError (timeout): print message and exit(1).
 * On success: write stdout and exit(0).
 *
 * @param {string} prompt
 * @param {number} port
 * @param {string} token
 * @param {number} [retries=0]
 */
export async function sendCommand(prompt, port, token, retries = 0, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMMAND_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}/command`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ command: 'task', args: [prompt], ...requestExtras(prompt, opts) }),
    });
  } catch (err) {
    clearTimeout(timer);

    const isAbort = err.name === 'AbortError';
    const isConnRefused =
      err.cause?.code === 'ECONNREFUSED' || err.code === 'ECONNREFUSED';

    if (isAbort) {
      process.stderr.write(
        `ibr: command timed out after ${COMMAND_TIMEOUT_MS / 1000}s\n`
      );
      process.exit(1);
    }

    if (isConnRefused && retries === 0) {
      process.stderr.write('ibr: daemon unreachable; restarting…\n');
      const { port: newPort, token: newToken } = await ensureServer();
      return sendCommand(prompt, newPort, newToken, 1, opts);
    }

    // Unexpected error
    process.stderr.write(`ibr: fetch error: ${err.message}\n`);
    process.exit(1);
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();

  if (!res.ok) {
    let hint = '';
    try {
      const obj = JSON.parse(text);
      hint = obj.hint ? `\nHint: ${obj.hint}` : '';
      process.stderr.write(`ibr: server error ${res.status}: ${obj.error}${hint}\n`);
    } catch {
      process.stderr.write(`ibr: server error ${res.status}: ${text}\n`);
    }
    process.exit(1);
  }

  if (opts.headPath) {
    let doc;
    try {
      const { head } = JSON.parse(text);
      doc = JSON.stringify(head ?? null, null, 2) + '\n';
      if (opts.headPath !== '-') {
        fs.mkdirSync(path.dirname(opts.headPath), { recursive: true });
        fs.writeFileSync(opts.headPath, doc, 'utf8');
      }
    } catch (err) {
      process.stderr.write(`ibr: failed to write head metadata to ${opts.headPath}: ${err.message}\n`);
      process.exit(1);
    }
    if (opts.headPath === '-') {
      // Same as the non-daemon CLI: stdout is exactly the head document.
      process.stdout.write(doc);
      process.exit(0);
    }
  }

  process.stdout.write(text);
  process.stdout.write('\n');
  process.exit(0);
}
