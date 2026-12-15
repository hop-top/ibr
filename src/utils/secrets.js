/**
 * Secret placeholders: `{{secret:NAME}}`.
 *
 * A caller writes the placeholder in the task prompt; the AI only ever sees
 * (and echoes) the placeholder. The real value is read from the environment
 * (`IBR_SECRET_NAME`, or a per-request `secrets` map) and substituted locally, at the instant
 * Playwright performs a fill/type action — see Operations#secretText.
 *
 * Everything that can carry the value out of that instant is scrubbed through
 * `redact()`: AI messages, logs, the observability buffer, cache/augmentation
 * files, extracts, daemon responses, error messages. The registry holds only
 * values that were actually substituted (plus their JSON/URL-encoded forms).
 */

import { CliError } from './cliErrors.js';

const NAME_RE = '[A-Za-z_][A-Za-z0-9_]*';
const PLACEHOLDER_SRC = `\\{\\{secret:(${NAME_RE})\\}\\}`;

/** @returns {RegExp} fresh global matcher (never share lastIndex state) */
const matcher = () => new RegExp(PLACEHOLDER_SRC, 'g');

/** Env prefix: `{{secret:NAME}}` resolves ONLY from `IBR_SECRET_NAME`. */
export const SECRET_ENV_PREFIX = 'IBR_SECRET_';
/** Values shorter than this are refused (they would corrupt every prompt/log). */
export const MIN_SECRET_LENGTH = 4;
/** Values shorter than this still work but trigger a warning. */
export const WARN_SECRET_LENGTH = 6;

/** names already warned about (warn once per process) */
const warnedShort = new Set();

/** needle -> { name, count }: refcounted so a finished run releases its values. */
const registry = new Map();
/** longest-first list, rebuilt on registration */
let needles = [];

function rebuildNeedles() {
  needles = [...registry.keys()].sort((a, b) => b.length - a.length);
}

/**
 * Unique secret names referenced in `text`, in first-seen order.
 * @param {string} text
 * @returns {string[]}
 */
export function findSecretNames(text) {
  if (typeof text !== 'string') return [];
  return [...new Set([...text.matchAll(matcher())].map(m => m[1]))];
}

/** @param {string} text @returns {boolean} */
export function hasSecretPlaceholder(text) {
  return typeof text === 'string' && new RegExp(PLACEHOLDER_SRC).test(text);
}

const lowerHex = (str) => str.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());
const strictEncode = (str) =>
  encodeURIComponent(str).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The value plus the encodings it commonly takes when echoed back. */
function variantsOf(value, min = MIN_SECRET_LENGTH) {
  const jsonInner = JSON.stringify(value).slice(1, -1);
  const set = new Set([
    value,
    jsonInner,
    JSON.stringify(jsonInner).slice(1, -1), // double-encoded JSON (string inside a JSON string)
    encodeURIComponent(value),
    lowerHex(encodeURIComponent(value)),
    strictEncode(value),
    lowerHex(strictEncode(value)),
    encodeURI(value),
    new URLSearchParams({ k: value }).toString().slice(2), // form encoding: space -> +, ! -> %21
    lowerHex(new URLSearchParams({ k: value }).toString().slice(2)),
    value.replace(/ /g, '+'),
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    Buffer.from(value, 'utf8').toString('base64'),
  ]);
  set.delete('');
  return [...set].filter(v => v.length >= min);
}

function addValue(name, value, min) {
  const added = [];
  for (const v of variantsOf(value, min)) {
    const e = registry.get(v);
    if (e) e.count++; else registry.set(v, { name, count: 1 });
    added.push(v);
  }
  rebuildNeedles();
  return added;
}

function dropValues(values) {
  for (const v of values) {
    const e = registry.get(v);
    if (e && --e.count <= 0) registry.delete(v);
  }
  rebuildNeedles();
}

/**
 * A per-run registration scope. Everything registered through it is released
 * together (`release()`), so a finished run leaves no plaintext behind.
 * @returns {{register: (name: string, value: string) => void, release: () => void}}
 */
export function createSecretScope() {
  let held = [];
  return {
    /**
     * @param {{min?: number}} [opts] min: smallest length worth redacting. The
     *   default refuses short values; a readback of an already-registered secret
     *   (maxlength 3 -> "abc") passes min 1 so it is still scrubbed.
     */
    register(name, value, { min = MIN_SECRET_LENGTH } = {}) {
      if (typeof value !== 'string' || value.length < min) return;
      held.push(...addValue(name, value, min));
    },
    release() {
      dropValues(held);
      held = [];
    },
  };
}

/**
 * Remember `value` so redact() scrubs it from now on. With a `scope` it is
 * released with that scope; without one it lives for the process.
 */
export function registerSecret(name, value, scope) {
  if (scope) return scope.register(name, value);
  if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) return;
  addValue(name, value);
}

/** Test hook: forget every registered value. */
export function clearSecretRegistry() {
  warnedShort.clear();
  registry.clear();
  needles = [];
}

/**
 * Resolve one secret from the per-request map, then (unless `useEnv` is false,
 * as in the daemon) from the dedicated env var `IBR_SECRET_<NAME>`. Arbitrary
 * env vars (API keys, cloud credentials) are never readable through a
 * placeholder. Throws a CliError naming the placeholder, never a value.
 * @param {string} name
 * @param {{env?: object, secrets?: object, useEnv?: boolean, scope?: object}} [src]
 * @returns {string}
 */
export function resolveSecret(name, { env = process.env, secrets, useEnv = true, scope } = {}) {
  const own = secrets && Object.prototype.hasOwnProperty.call(secrets, name) ? secrets[name] : undefined;
  const value = own ?? (useEnv ? env[SECRET_ENV_PREFIX + name] : undefined);
  if (typeof value !== 'string' || value === '') {
    throw new CliError(
      'SECRET_MISSING',
      `Secret placeholder {{secret:${name}}} has no value: ` +
      (useEnv
        ? `environment variable ${SECRET_ENV_PREFIX}${name} is unset or empty. ` +
          `Export it before running ibr (e.g. export ${SECRET_ENV_PREFIX}${name}="$(op read 'op://vault/item/field')"); ` +
          `for a running daemon send it in the request "secrets" map.`
        : `the request "secrets" map has no "${name}" entry (the daemon never reads its own environment for secrets).`),
    );
  }
  if (value.length < MIN_SECRET_LENGTH) {
    throw new CliError(
      'SECRET_TOO_SHORT',
      `Secret placeholder {{secret:${name}}} resolves to a value shorter than ${MIN_SECRET_LENGTH} characters; ` +
      'it cannot be redacted safely and is refused.',
    );
  }
  if (value.length < WARN_SECRET_LENGTH) {
    if (!warnedShort.has(name)) {
      warnedShort.add(name);
      process.emitWarning(`secret {{secret:${name}}} is shorter than ${WARN_SECRET_LENGTH} characters; redaction may over-match`);
    }
  }
  registerSecret(name, value, scope);
  return value;
}

/**
 * Fail fast (before any browser/AI work) when a placeholder in the task text
 * has no value. Also registers the values so they are scrubbed from the start.
 * @param {string} text
 * @param {{env?: object, secrets?: object, useEnv?: boolean, scope?: object}} [src]
 * @returns {string[]} the placeholder names found
 */
export function assertSecretsAvailable(text, src) {
  const names = findSecretNames(text);
  for (const name of names) resolveSecret(name, src);
  return names;
}

/**
 * Replace placeholders in `text` with their values. Only names in `allowed`
 * (those the caller wrote in the task prompt) resolve: a placeholder the model
 * or a hostile page invented, e.g. {{secret:OPENAI_API_KEY}}, is refused.
 * @param {string} text
 * @param {{allowed: Set<string>, env?: object, secrets?: object, useEnv?: boolean, scope?: object}} opts
 * @returns {string}
 */
export function substituteSecrets(text, { allowed, env, secrets, useEnv, scope }) {
  if (typeof text !== 'string' || !hasSecretPlaceholder(text)) return text;
  return text.replace(matcher(), (_m, name) => {
    if (!allowed || !allowed.has(name)) {
      throw new CliError(
        'SECRET_NOT_ALLOWED',
        `Secret placeholder {{secret:${name}}} was not part of the task prompt; refusing to resolve it.`,
      );
    }
    return resolveSecret(name, { env, secrets, useEnv, scope });
  });
}

/**
 * Replace every registered secret value in a string with its placeholder.
 * @param {string} str
 * @returns {string}
 */
export function redact(str) {
  if (typeof str !== 'string' || needles.length === 0) return str;
  let out = str;
  for (const needle of needles) {
    if (out.includes(needle)) out = out.split(needle).join(`{{secret:${registry.get(needle).name}}}`);
  }
  return out;
}

/**
 * Redact strings anywhere inside a JSON-like value (returns a copy; input
 * untouched). Object keys are scrubbed too.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function redactDeep(value) {
  if (needles.length === 0) return value;
  return walk(value, new WeakSet());
}

function walk(v, seen) {
  if (typeof v === 'string') return redact(v);
  if (v === null || typeof v !== 'object') return v;
  if (seen.has(v)) return v;
  seen.add(v);
  if (Array.isArray(v)) return v.map(x => walk(x, seen));
  if (v instanceof Error) {
    return Object.assign(Object.create(Object.getPrototypeOf(v)), v, {
      message: redact(v.message),
      stack: redact(v.stack),
    });
  }
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    // defineProperty: `out['__proto__'] = ...` would set the prototype and drop the key
    Object.defineProperty(out, redact(k), { value: walk(x, seen), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * Redact string leaves, then stringify. (Redacting the serialized text would
 * turn a secret like `1234` into invalid JSON inside `{"n":12345}`.)
 */
export function redactedJson(value, space) {
  return JSON.stringify(redactDeep(value), null, space);
}

/**
 * Scrub an error in place (message + stack) so it can be rethrown/logged.
 * Playwright puts the filled text in its call log (`fill("value")`).
 * @param {any} err
 * @returns {any} the same error
 */
export function scrubError(err) {
  if (err && typeof err === 'object') {
    try {
      if (typeof err.message === 'string') err.message = redact(err.message);
      if (typeof err.stack === 'string') err.stack = redact(err.stack);
    } catch { /* frozen error: nothing more to do */ }
  }
  return err;
}
