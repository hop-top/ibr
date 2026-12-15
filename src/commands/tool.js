/**
 * `ibr tool <name> [--param key=value ...]`
 *
 * Loads a YAML tool definition from tools/<name>.yaml (or an absolute/relative
 * path), interpolates {{param}} placeholders, and returns a prompt string
 * suitable for the standard ibr execution path.
 *
 * Tool YAML format:
 *
 *   name: web-search
 *   description: "Search the web for a query"
 *   params:
 *     - name: query
 *       description: "Search query"
 *       required: true
 *     - name: count
 *       description: "Number of results"
 *       default: "5"
 *   url: "https://www.google.com"
 *   fields:            # optional: names the extract must return; if every one
 *     - title          # comes back empty the step re-asks, heals, then fails
 *     - url            # with EXTRACT_EMPTY (single-extract tools only)
 *   instructions:
 *     - search for {{query}}
 *     - extract the top {{count}} results with their URLs
 *
 * Interpolation:
 *   - {{param}} → value from --param param=value
 *   - Missing required param → error
 *   - Missing optional param with default → default value
 *   - --param key not declared in params → error naming the valid params
 *   - An instruction step whose placeholders all resolve empty or unset is
 *     dropped, so optional params need no "if {{x}} is not empty" wording
 */

import fs from 'node:fs';
import { CliError } from '../utils/cliErrors.js';
import { findSecretNames } from '../utils/secrets.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = path.resolve(__dirname, '../../tools');

/** Top-level sequences whose items are mappings; every other sequence holds strings. */
const MAPPING_SEQUENCES = new Set(['params']);

const KEY_VALUE = /^([a-zA-Z_][a-zA-Z0-9_-]*):(?:\s+(.*)|$)/;
const indentOf = line => line.match(/^\s*/)[0].length;

/**
 * Minimal YAML parser for ibr tool files.
 * Supports the specific subset used in tool definitions:
 *   - top-level scalar strings (key: value or key: "value")
 *   - top-level block sequences of strings (key:\n  - item); an item may
 *     continue on more-indented lines: plain lines fold into the line above
 *     with a space, nested "- " lines stay on their own line, indented
 *     relative to the item
 *   - mapping sequences under params:
 *       params:
 *         - name: foo
 *           description: bar
 *           required: true
 *           default: baz
 *
 * @param {string} text Raw YAML text
 * @returns {object}
 */
export function parseToolYaml(text) {
  const lines = text.split('\n');
  const result = {};
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines and comments
    if (/^\s*(#|$)/.test(line)) { i++; continue; }

    // Top-level key (no leading spaces)
    const topMatch = line.match(/^([a-zA-Z_][a-zA-Z0-9_-]*):\s*(.*)/);
    if (!topMatch) { i++; continue; }

    const key = topMatch[1];
    const rest = topMatch[2].trim();
    i++;

    if (rest === '' || rest === '|' || rest === '>') {
      // Block value — collect the indented lines that belong to it
      const block = [];
      while (i < lines.length) {
        const child = lines[i];
        if (/^\s*(#|$)/.test(child)) { i++; continue; }
        if (indentOf(child) === 0) break;
        block.push(child);
        i++;
      }
      const items = splitSequence(block);
      result[key] = MAPPING_SEQUENCES.has(key)
        ? items.map(parseMappingItem)
        : items.map(parseScalarItem);
    } else {
      // Inline scalar
      result[key] = unquote(rest);
    }
  }

  return result;
}

/**
 * Split a block's lines into sequence items: each "- " line at the
 * block's sequence indent starts an item; deeper lines belong to it.
 *
 * @param {string[]} block
 * @returns {{ first: string, contentCol: number, rest: string[] }[]}
 */
function splitSequence(block) {
  const items = [];
  const seqIndent = block.length ? indentOf(block[0]) : 0;
  for (const line of block) {
    const dash = line.match(/^(\s*)-(\s+|$)(.*)/);
    if (dash && dash[1].length === seqIndent) {
      items.push({
        first: dash[3].trim(),
        contentCol: dash[1].length + 1 + dash[2].length,
        rest: [],
      });
    } else if (items.length && indentOf(line) > seqIndent) {
      items[items.length - 1].rest.push(line);
    }
  }
  return items;
}

/** A string item: plain continuation lines fold; nested "- " lines keep their own line. */
function parseScalarItem({ first, contentCol, rest }) {
  if (rest.length === 0) return unquote(first);
  const out = [first];
  for (const line of rest) {
    const content = line.trim();
    if (content.startsWith('- ') || content === '-') {
      const rel = Math.max(0, indentOf(line) - contentCol);
      out.push(' '.repeat(rel) + content);
    } else {
      out[out.length - 1] = `${out[out.length - 1]} ${content}`.trim();
    }
  }
  return out.join('\n');
}

/** A mapping item: "key: value" lines; a plain line continues the previous value. */
function parseMappingItem({ first, rest }) {
  const mapping = {};
  let lastKey = null;
  for (const content of [first, ...rest.map(l => l.trim())]) {
    if (!content) continue;
    const kv = content.match(KEY_VALUE);
    if (kv) {
      lastKey = kv[1];
      mapping[lastKey] = unquote((kv[2] ?? '').trim());
    } else if (lastKey !== null && typeof mapping[lastKey] === 'string') {
      mapping[lastKey] = `${mapping[lastKey]} ${content}`.trim();
    }
  }
  return mapping;
}

/** Strip surrounding quotes from a YAML scalar value. */
function unquote(val) {
  if (!val) return val;
  if ((val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  if (val === 'true') return true;
  if (val === 'false') return false;
  return val;
}

/**
 * Resolve tool file path: checks absolute/relative path, then tools/ dir.
 *
 * @param {string} nameOrPath Tool name or file path
 * @returns {string} Resolved absolute path
 */
export function resolveToolPath(nameOrPath) {
  // Absolute or relative path with extension
  if (nameOrPath.includes('/') || nameOrPath.endsWith('.yaml') || nameOrPath.endsWith('.yml')) {
    return path.resolve(nameOrPath);
  }
  // Name lookup in tools/
  const candidates = [
    path.join(TOOLS_DIR, `${nameOrPath}.yaml`),
    path.join(TOOLS_DIR, `${nameOrPath}.yml`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]; // Return first candidate; caller handles missing file
}

/**
 * Parse --param flags from argv slice (after 'tool <name>').
 * Each --param must be followed by key=value.
 *
 * @param {string[]} args
 * @returns {{ params: Record<string,string>, extra: string[] }}
 */
export function parseToolArgs(args) {
  const params = {};
  const extra = [];
  let i = 0;
  while (i < args.length) {
    if (args[i] === '--param' || args[i] === '-p') {
      const kv = args[i + 1];
      if (!kv || kv.startsWith('--')) {
        throw new Error(`--param requires key=value, e.g. --param query="site:example.com"`);
      }
      const eqIdx = kv.indexOf('=');
      if (eqIdx === -1) {
        throw new Error(`--param value must be key=value (got: ${kv})`);
      }
      params[kv.slice(0, eqIdx)] = kv.slice(eqIdx + 1);
      i += 2;
    } else {
      extra.push(args[i]);
      i++;
    }
  }
  return { params, extra };
}

/**
 * Validate params against tool definition; apply defaults.
 *
 * @param {object[]} paramDefs  Array of param definitions from YAML
 * @param {Record<string,string>} supplied  Values from --param flags
 * @returns {Record<string,string>} Merged params with defaults applied
 */
export function resolveParams(paramDefs, supplied) {
  const declared = (paramDefs ?? []).map(def => def.name);
  for (const key of Object.keys(supplied)) {
    if (!declared.includes(key)) {
      throw new Error(
        `Unknown param: ${key}. ` +
        `Valid params: ${declared.length ? declared.join(', ') : '(none)'}.`
      );
    }
  }
  const resolved = { ...supplied };
  for (const def of paramDefs ?? []) {
    const { name, required, default: dflt } = def;
    if (!(name in resolved)) {
      if (required === true || required === 'true') {
        throw new Error(
          `Missing required param: ${name}. ` +
          `Pass it with --param ${name}=<value>.`
        );
      }
      if (dflt !== undefined && dflt !== null) {
        resolved[name] = String(dflt);
      }
    }
  }
  return resolved;
}

/**
 * Interpolate {{param}} placeholders in a string.
 *
 * @param {string} text
 * @param {Record<string,string>} params
 * @returns {string}
 */
export function interpolate(text, params) {
  const out = text.replace(/\{\{([^}]+)\}\}/g, (_, key) => {
    const trimmed = key.trim();
    if (!Object.prototype.hasOwnProperty.call(params, trimmed)) return `{{${trimmed}}}`;
    // A param VALUE must never introduce a secret placeholder: only the tool
    // author's own template text may name secrets (this includes `default:` values).
    if (/\{\{secret:/.test(String(params[trimmed]))) {
      throw new CliError(
        'CONFIG_ERROR',
        `Parameter "${trimmed}" contains a {{secret:...}} placeholder; secrets may only be named in the tool's own steps.`
      );
    }
    return params[trimmed];
  });
  // Adjacent values can ASSEMBLE a placeholder ("{{a}}{{b}}" with a="{{secr",
  // b="et:X}}"): the rendered text may name only secrets the template names.
  const written = new Set(findSecretNames(text));
  for (const name of findSecretNames(out)) {
    if (!written.has(name)) {
      throw new CliError(
        'CONFIG_ERROR',
        `Parameter values assemble a {{secret:${name}}} placeholder; secrets may only be named in the tool's own steps.`
      );
    }
  }
  return out;
}

const PLACEHOLDER = /\{\{([^}]+)\}\}/g;

/**
 * Interpolate instruction steps, dropping any step that has placeholders
 * and every one of them resolves to an empty or unset value.
 *
 * @param {string[]} steps
 * @param {Record<string,string>} params
 * @returns {string[]}
 */
export function renderInstructions(steps, params) {
  return steps
    .map(String)
    .filter(step => {
      // {{secret:NAME}} is resolved locally at fill time, not a tool param:
      // it must neither keep nor drop a step.
      const keys = [...step.matchAll(PLACEHOLDER)].map(m => m[1].trim())
        .filter(k => !k.startsWith('secret:'));
      return keys.length === 0 || keys.some(k => params[k] != null && params[k] !== '');
    })
    .map(step => interpolate(step, params));
}

/**
 * Build an ibr prompt string from a loaded + interpolated tool definition.
 *
 * @param {object} tool  Parsed and interpolated tool object
 * @returns {string}
 */
export function buildPrompt(tool) {
  const lines = [];

  if (tool.url) {
    lines.push(`url: ${tool.url}`);
  }

  // Declared fields enable the empty-extract gate (see utils/declaredFields.js).
  const fields = Array.isArray(tool.fields) ? tool.fields.map(String).filter(Boolean) : [];
  if (fields.length > 0) {
    lines.push(`fields: ${fields.join(', ')}`);
  }

  const instructions = Array.isArray(tool.instructions) ? tool.instructions : [];
  if (instructions.length > 0) {
    lines.push('instructions:');
    for (const step of instructions) {
      const [first, ...more] = String(step).split('\n');
      lines.push(`  - ${first}`);
      for (const line of more) lines.push(`    ${line}`);
    }
  }

  return lines.join('\n');
}

const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

/**
 * Point a tool URL at another host: replace its scheme + host (+ port) with
 * `baseUrl` and keep path, query and fragment byte-for-byte. A path in
 * `baseUrl` is prefixed to the tool's path. Empty `baseUrl` → no change.
 *
 * @param {string|undefined} url  Interpolated tool URL
 * @param {string|undefined} baseUrl  e.g. http://127.0.0.1:8080
 * @returns {string|undefined}
 */
export function rebaseToolUrl(url, baseUrl) {
  if (!url || !baseUrl) return url;
  if (!/^https?:\/\/[^/?#]+/i.test(baseUrl)) {
    throw new Error(
      `IBR_TOOL_BASE_URL must be an absolute http(s) URL (got: ${baseUrl}).`
    );
  }
  return url.replace(ORIGIN, baseUrl.replace(/\/+$/, ''));
}

/**
 * Load a tool, interpolate params, and return the prompt string.
 * IBR_TOOL_BASE_URL, when set, rebases the tool URL (see rebaseToolUrl).
 *
 * @param {string} nameOrPath  Tool name or file path
 * @param {Record<string,string>} params  Param values from --param flags
 * @returns {{ prompt: string, tool: object }}
 */
export function loadAndBuildPrompt(nameOrPath, params) {
  const filePath = resolveToolPath(nameOrPath);

  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Tool not found: "${nameOrPath}". ` +
      `Expected file at: ${filePath}. ` +
      `Run "ibr tool --list" to see available tools.`
    );
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const tool = parseToolYaml(raw);
  const resolvedParams = resolveParams(tool.params, params);

  // Interpolate all string fields
  const interpolated = {
    ...tool,
    url: tool.url
      ? rebaseToolUrl(interpolate(tool.url, resolvedParams), process.env.IBR_TOOL_BASE_URL)
      : undefined,
    instructions: Array.isArray(tool.instructions)
      ? renderInstructions(tool.instructions, resolvedParams)
      : [],
  };

  return { prompt: buildPrompt(interpolated), tool: interpolated };
}

/**
 * List available tool names from the tools/ directory.
 *
 * @returns {string[]}
 */
export function listTools() {
  if (!fs.existsSync(TOOLS_DIR)) return [];
  return fs.readdirSync(TOOLS_DIR)
    .filter(f => f.endsWith('.yaml') || f.endsWith('.yml'))
    .map(f => path.basename(f, path.extname(f)))
    .sort();
}
