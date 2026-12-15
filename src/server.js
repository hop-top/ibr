/**
 * Daemon server — persistent browser process.
 * Lifecycle: launch browser → create ContextPool → HTTP server on random port →
 * write state file → idle-check interval → signal handlers for clean shutdown.
 *
 * Multi-client: each /command request gets an isolated BrowserContext.
 * Concurrency controlled by IBR_DAEMON_MAX_CLIENTS (default: 3).
 * Queue timeout controlled by IBR_DAEMON_QUEUE_TIMEOUT_MS (default: 30000).
 */

import http from 'http';
import { createHash, randomUUID } from 'crypto';
import { writeFile, unlink, mkdir } from 'fs/promises';
import os from 'os';
import path from 'path';
import dotenv from 'dotenv';

import { validateBrowserConfig } from './utils/validation.js';
import { resolveBrowser } from './browser/index.js';
import { createLaunchGuard, parseLaunchTimeoutMs, playwrightLaunchTimeout } from './browser/launchTimeout.js';
import { ContextPool, DEFAULT_MAX_CLIENTS, DEFAULT_QUEUE_TIMEOUT_MS } from './server/ContextPool.js';
import logger from './utils/logger.js';
import { buildCommandResult } from './server/commandResult.js';
import { redact, redactedJson } from './utils/secrets.js';

dotenv.config({ quiet: true });

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const _stateFile =
  process.env.IBR_STATE_FILE ||
  path.join(os.homedir(), '.ibr', 'server.json');
const STATE_DIR = path.dirname(_stateFile);
const STATE_FILE = _stateFile;
const IDLE_CHECK_INTERVAL_MS = 60_000;
// Configurable so tests can shorten it drastically — a daemon orphaned by a
// test-helper bug should self-destruct in seconds, not survive the default
// 30 min amplifying whatever leaked it (see IBR_DAEMON_IDLE_TIMEOUT_MS).
const IDLE_TIMEOUT_MS = parseInt(process.env.IBR_DAEMON_IDLE_TIMEOUT_MS || '', 10) || 30 * 60_000; // default 30 min

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let browser = null;
let browserHandle = null;
let pool = null;
let serverToken = null;
let startedAt = Date.now();
let lastActivityAt = Date.now();
let httpServer = null;

// ---------------------------------------------------------------------------
// Browser helpers
// ---------------------------------------------------------------------------

function getBrowserConfig() {
  const headless = process.env.BROWSER_HEADLESS?.toLowerCase() !== 'false'; // default true for daemon
  const slowMo = parseInt(process.env.BROWSER_SLOWMO || '100', 10);
  const timeout = parseInt(process.env.BROWSER_TIMEOUT || '30000', 10);
  // Channel + executablePath are resolved by src/browser/resolver.js from
  // the env (BROWSER_CHANNEL / BROWSER_EXECUTABLE_PATH). We only return the
  // generic launch options here.
  return validateBrowserConfig({ headless, slowMo, timeout });
}

function getOperationOptions() {
  const temperature = parseFloat(process.env.AI_TEMPERATURE || '0');
  if (isNaN(temperature) || temperature < 0 || temperature > 2) {
    throw new Error(
      'AI_TEMPERATURE must be a number between 0 and 2 (got: ' + process.env.AI_TEMPERATURE + '). ' +
      'Set AI_TEMPERATURE=0 for deterministic outputs or up to 2 for more creative responses. ' +
      'Remove the env var to use the default (0).'
    );
  }
  return { temperature };
}

/**
 * Emit a single NDJSON line to stderr. Best-effort; never throws.
 * Mirrors the helper used in launchers + resolver.
 */
function emitNdjson(obj) {
  try {
    process.stderr.write(redactedJson(obj) + '\n');
  } catch {
    // ignore
  }
}

/**
 * Attach a `disconnected` handler to the current browser. Distinguishes
 * ibr-owned lightpanda spawns (one restart attempt) from launch / connect-user
 * (preserve historical exit-1 behaviour).
 */
function attachDisconnectHandler(browserConfig) {
  if (!browser) return;
  browser.on('disconnected', async () => {
    const ownership = browserHandle && browserHandle.ownership;

    if (ownership === 'spawn-ibr') {
      logger.warn('lightpanda disconnected; attempting one restart');
      emitNdjson({ event: 'browser.restarted', reason: 'disconnected' });
      try {
        const newHandle = await resolveBrowser(process.env, browserConfig);
        browserHandle = newHandle;
        browser = newHandle.browser;
        if (pool) {
          // Swap the browser reference. In-flight _allocate() calls against
          // the dead browser will throw; ContextPool catches, decrements
          // active, and the client gets a retryable error. See
          // ContextPool#replaceBrowser for the race contract.
          pool.replaceBrowser(browser);
        }
        attachDisconnectHandler(browserConfig);
        return;
      } catch (err) {
        logger.error('lightpanda restart failed; exiting', { error: err && err.message });
        emitNdjson({ event: 'browser.restart_failed', error: err && err.message });
        removeStateFile().finally(() => process.exit(1));
        return;
      }
    }

    // launch + connect-user: preserve historical exit-1 behaviour.
    logger.error(
      'Browser disconnected unexpectedly. ' +
      'The browser process may have crashed or been killed externally. ' +
      'Restart the daemon with "ibr --daemon" or check system resource limits.'
    );
    removeStateFile().finally(() => process.exit(1));
  });
}

function getPoolConfig() {
  const maxClients = parseInt(process.env.IBR_DAEMON_MAX_CLIENTS || String(DEFAULT_MAX_CLIENTS), 10);
  const queueTimeoutMs = parseInt(
    process.env.IBR_DAEMON_QUEUE_TIMEOUT_MS || String(DEFAULT_QUEUE_TIMEOUT_MS),
    10
  );
  return { maxClients, queueTimeoutMs };
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

async function writeStateFile(port) {
  await mkdir(STATE_DIR, { recursive: true });
  const state = {
    pid: process.pid,
    port,
    token: serverToken,
    startedAt,
    serverPath: process.argv[1],
  };
  // Atomic write: temp file then rename
  const tmp = STATE_FILE + '.tmp.' + process.pid;
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
  try {
    const { rename } = await import('fs/promises');
    await rename(tmp, STATE_FILE);
  } catch {
    await writeFile(STATE_FILE, JSON.stringify(state), { mode: 0o600 });
    try { await unlink(tmp); } catch { /* ignore */ }
  }
  logger.debug('State file written', { path: STATE_FILE, port, pid: process.pid });
}

async function removeStateFile() {
  try {
    await unlink(STATE_FILE);
  } catch { /* already gone */ }
}

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

async function shutdown(reason = 'signal') {
  logger.info('Shutting down daemon', { reason });
  if (idleTimer) clearInterval(idleTimer);
  await removeStateFile();
  if (pool) {
    await pool.drain();
  }
  if (browserHandle) {
    try { await browserHandle.close(); } catch { /* ignore */ }
  } else if (browser) {
    try { await browser.close(); } catch { /* ignore */ }
  }
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalLength = 0;
    req.on('data', chunk => {
      totalLength += chunk.length;
      if (totalLength > MAX_BODY_BYTES) {
        // Stop accumulating; drain remaining data so the socket stays open
        // and the caller receives the 413 response rather than a connection reset.
        req.resume();
        reject(Object.assign(new Error('Request entity too large'), { code: 'ERR_BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJSON(res, status, obj) {
  const body = redactedJson(obj);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain' });
  res.end(redact(String(text)));
}

function checkAuth(req) {
  const auth = req.headers['authorization'] || '';
  const expected = `Bearer ${serverToken}`;
  // SHA-256 hex comparison is not truly constant-time (timingSafeEqual would be
  // stricter). This is intentional: the daemon is localhost-only and the token
  // lives in ~/.ibr/server.json (mode 0600, same UID). Any local attacker with
  // the ability to time loopback requests already has direct read access to the
  // token — timing side-channels add no meaningful attack surface here.
  // See: https://github.com/hop-top/ibr/pull/11#discussion_r2966992046
  if (auth.length !== expected.length) return false;
  return createHash('sha256').update(auth).digest('hex') ===
         createHash('sha256').update(expected).digest('hex');
}

async function handleRequest(req, res) {
  const { method, url } = req;

  // Health — no auth
  if (method === 'GET' && url === '/health') {
    sendJSON(res, 200, {
      status: 'healthy',
      uptime: Math.floor((Date.now() - startedAt) / 1000),
      pid: process.pid,
      activeClients: pool ? pool.activeCount : 0,
      queueDepth: pool ? pool.queueDepth : 0,
    });
    return;
  }

  // Command — auth required
  if (method === 'POST' && url === '/command') {
    if (!checkAuth(req)) {
      sendJSON(res, 401, { error: 'Unauthorized' });
      return;
    }

    let body;
    try {
      const raw = await readBody(req);
      body = JSON.parse(raw);
    } catch (err) {
      const status = err.code === 'ERR_BODY_TOO_LARGE' ? 413 : 400;
      sendJSON(res, status, {
        error: status === 413
          ? 'Request entity too large (limit: 1 MiB). Shorten your prompt.'
          : 'Invalid JSON body. POST must send {"command":"task","args":["<prompt>"]}.'
      });
      return;
    }

    if (body.command !== 'task' || !Array.isArray(body.args) || typeof body.args[0] !== 'string' || body.args[0].trim().length === 0) {
      sendJSON(res, 400, {
        error: 'Malformed request body. Expected {"command":"task","args":["<your prompt here>"]}.',
        hint: 'The "args" array must contain at least one non-empty string prompt.'
      });
      return;
    }

    // Optional additive request fields:
    //   head:    true  -> include raw head metadata (meta/link/JSON-LD) in the result
    //   secrets: {NAME: "value"} -> values for {{secret:NAME}} placeholders in
    //            the prompt (wins over the daemon's own environment). Never
    //            logged, never sent to the model, never echoed back.
    let secrets;
    if (body.secrets !== undefined) {
      const ok = body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets) &&
        Object.entries(body.secrets).every(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string');
      if (!ok) {
        sendJSON(res, 400, {
          error: 'Malformed "secrets". Expected an object mapping NAME to a string value, e.g. {"secrets":{"SITE_PASSWORD":"..."}}.',
        });
        return;
      }
      secrets = body.secrets;
    }
    if (body.head !== undefined && typeof body.head !== 'boolean') {
      sendJSON(res, 400, { error: 'Malformed "head". Expected a boolean, e.g. {"head":true}.' });
      return;
    }

    lastActivityAt = Date.now();
    const prompt = body.args[0];

    // Checkout an isolated context slot from the pool
    let slot;
    try {
      slot = await pool.checkout();
    } catch (err) {
      logger.error('ContextPool checkout failed', { error: err.message });
      sendJSON(res, 503, {
        error: err.message,
        hint: `All ${pool.activeCount} slots busy and queue timed out. ` +
              `Increase IBR_DAEMON_MAX_CLIENTS or retry later.`,
      });
      return;
    }

    try {
      logger.info('Executing command', { prompt: prompt.slice(0, 80) });

      // The daemon never reads its own environment for secrets: only this
      // request's map. Values are registered for redaction on first use and
      // released when the request ends.
      slot.ops.secrets = secrets ?? {};
      slot.ops.secretEnv = false;
      if (body.head === true) slot.ops.captureHead = true;

      let taskDescription;
      try {
        taskDescription = await slot.ops.parseTaskDescription(prompt);
      } catch (err) {
        if (typeof err.code === 'string' && err.code.startsWith('SECRET_')) {
          sendJSON(res, 400, { error: err.message, code: err.code });
          return;
        }
        sendJSON(res, 500, {
          error: `Parse failed: ${err.message}`,
          hint: 'Ensure prompt includes "url:" and "instructions:" fields. Example: "url: https://example.com\\ninstructions:\\n  - click submit".',
        });
        return;
      }

      await slot.ops.executeTask(taskDescription);

      // `visualEscalationFailures` is additive and always present (empty on
      // a clean run): an auto-escalation error is absorbed so the run falls
      // through to healing and still reports success, so this array is the
      // only place a consumer of the daemon result can see that a genuine
      // fault occurred.
      const result = buildCommandResult(slot.ops);

      lastActivityAt = Date.now();
      sendText(res, 200, result);
    } catch (err) {
      logger.error('Command failed', { error: err.message });
      sendJSON(res, typeof err.code === 'string' && err.code.startsWith('SECRET_') ? 400 : 500, {
        error: err.message,
        ...(typeof err.code === 'string' && err.code.startsWith('SECRET_') ? { code: err.code } : {}),
        hint: 'Task execution failed. Check daemon logs for the failing instruction index and observability context. ' +
              'Run "ibr snap <url> -i" to inspect the page state before retrying.',
      });
    } finally {
      slot.ops.releaseSecrets();
      // Always return slot — context is closed inside checkin()
      await pool.checkin(slot);
    }
    return;
  }

  // Fallthrough
  sendJSON(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------------------
// Idle check
// ---------------------------------------------------------------------------

let idleTimer = null;

function startIdleCheck() {
  idleTimer = setInterval(() => {
    const idle = Date.now() - lastActivityAt;
    if (idle >= IDLE_TIMEOUT_MS) {
      logger.info('Idle timeout reached, shutting down', { idleMs: idle });
      shutdown('idle');
    }
  }, IDLE_CHECK_INTERVAL_MS);
  idleTimer.unref(); // don't hold event loop open
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  logger.info('ibr daemon starting');

  // Validate env
  const provider = (process.env.AI_PROVIDER || 'openai').toLowerCase();
  const apiKeyMap = {
    openai: 'OPENAI_API_KEY',
    anthropic: 'ANTHROPIC_API_KEY',
    google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  };
  const requiredKey = apiKeyMap[provider];
  if (requiredKey && !process.env[requiredKey]) {
    logger.error(
      `Missing required env var: ${requiredKey}. ` +
      `Set ${requiredKey} in your environment or .env file. ` +
      `Current AI_PROVIDER is "${provider}". ` +
      `Supported providers: openai, anthropic, google.`
    );
    process.exit(1);
  }

  // Launch browser via the browser-manager subsystem.
  logger.info('Launching browser');
  const browserConfig = getBrowserConfig();
  const launchTimeoutMs = parseLaunchTimeoutMs(process.env);
  const launchGuard = createLaunchGuard({ timeoutMs: launchTimeoutMs });
  const launchConfig = {
    ...browserConfig,
    timeout: playwrightLaunchTimeout(browserConfig.timeout, launchTimeoutMs),
  };
  try {
    browserHandle = await launchGuard.run('resolve-browser', () => resolveBrowser(process.env, launchConfig));
  } finally {
    launchGuard.done();
  }
  browser = browserHandle.browser;

  attachDisconnectHandler(browserConfig);

  // Create context pool
  const operationOptions = getOperationOptions();
  const { maxClients, queueTimeoutMs } = getPoolConfig();
  pool = new ContextPool(browser, { maxClients, queueTimeoutMs, operationOptions, browserKind: browserHandle.kind });
  logger.info('ContextPool ready', { maxClients, queueTimeoutMs });

  // Token
  serverToken = randomUUID();

  // HTTP server — listen on random port, localhost only
  httpServer = http.createServer(handleRequest);
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.once('listening', resolve);
    httpServer.listen(0, '127.0.0.1');
  });

  const { port } = httpServer.address();
  logger.info('HTTP server listening', { port, pid: process.pid });

  // Write state file
  await writeStateFile(port);

  // Idle check
  startIdleCheck();

  // Signal handlers
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  logger.info('ibr daemon ready', { port, pid: process.pid });
}

main().catch(err => {
  logger.error(
    'Daemon startup failed. Check env vars (AI_PROVIDER, API key), Playwright installation, and available ports.',
    { error: err.message }
  );
  process.exit(1);
});
