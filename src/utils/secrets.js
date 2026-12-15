/**
 * Secret placeholders: `{{secret:NAME}}`.
 *
 * A caller writes the placeholder in the task prompt; the AI only ever sees
 * (and echoes) the placeholder. The real value is read from the environment
 * (or a per-request `secrets` map) and substituted locally, at the instant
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

/** value -> secret name, for redaction */
const registry = new Map();
/** longest-first list, rebuilt on registration */
let needles = [];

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

function variantsOf(value) {
  const set = new Set([value]);
  set.add(JSON.stringify(value).slice(1, -1));
  set.add(encodeURIComponent(value));
  set.add(encodeURI(value));
  set.add(value.replace(/ /g, '+'));
  set.add(value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  set.delete('');
  return [...set];
}

/**
 * Remember `value` so redact() scrubs it everywhere from now on.
 * @param {string} name
 * @param {string} value
 */
export function registerSecret(name, value) {
  if (typeof value !== 'string' || value === '') return;
  for (const v of variantsOf(value)) registry.set(v, name);
  needles = [...registry.keys()].sort((a, b) => b.length - a.length);
}

/** Test hook: forget every registered value. */
export function clearSecretRegistry() {
  registry.clear();
  needles = [];
}

/**
 * Resolve one secret from a per-request map first, then the environment.
 * Throws a CliError naming the placeholder (never a value) when unset/empty.
 * @param {string} name
 * @param {{env?: object, secrets?: object}} [src]
 * @returns {string}
 */
export function resolveSecret(name, { env = process.env, secrets } = {}) {
  const own = secrets && Object.prototype.hasOwnProperty.call(secrets, name) ? secrets[name] : undefined;
  const value = own ?? env[name];
  if (typeof value !== 'string' || value === '') {
    throw new CliError(
      'SECRET_MISSING',
      `Secret placeholder {{secret:${name}}} has no value: environment variable ${name} is unset or empty. ` +
      `Export ${name} before running ibr (e.g. ${name}="$(op read 'op://vault/item/field')" ibr ...); ` +
      `for a running daemon, restart it with ${name} set or send it in the request "secrets" map.`,
    );
  }
  registerSecret(name, value);
  return value;
}

/**
 * Fail fast (before any browser/AI work) when a placeholder in the task text
 * has no value. Also registers the values so they are scrubbed from the start.
 * @param {string} text
 * @param {{env?: object, secrets?: object}} [src]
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
 * @param {{allowed: Set<string>, env?: object, secrets?: object}} opts
 * @returns {string}
 */
export function substituteSecrets(text, { allowed, env, secrets }) {
  if (typeof text !== 'string' || !hasSecretPlaceholder(text)) return text;
  return text.replace(matcher(), (_m, name) => {
    if (!allowed || !allowed.has(name)) {
      throw new CliError(
        'SECRET_NOT_ALLOWED',
        `Secret placeholder {{secret:${name}}} was not part of the task prompt; refusing to resolve it.`,
      );
    }
    return resolveSecret(name, { env, secrets });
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
    if (out.includes(needle)) out = out.split(needle).join(`{{secret:${registry.get(needle)}}}`);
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
  for (const [k, x] of Object.entries(v)) out[redact(k)] = walk(x, seen);
  return out;
}

/** JSON.stringify then redact: catches values split across escapes/nesting. */
export function redactedJson(value, space) {
  return redact(JSON.stringify(value, null, space));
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
