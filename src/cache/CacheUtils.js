/**
 * Cache utility functions
 * Handles DOM signatures and cache validation
 */

import crypto from 'crypto';
import logger from '../utils/logger.js';
import { VALUE_ATTRS } from '../utils/constants.js';

/**
 * Create a structural signature from a page context string.
 * Supports both ARIA snapshot strings and DOM JSON strings (DomSimplifier output).
 *
 * - ARIA snapshot: extracts role tokens only (strips names for stability).
 * - DOM JSON: hashes the full string (structure is already stable).
 *
 * @param {string} pageContext
 * @returns {string|null}
 */
export function createDomSignature(pageContext) {
  try {
    if (!pageContext || typeof pageContext !== 'string') return null;

    // Detect DOM JSON mode: DomSimplifier outputs a JSON object/array string.
    const trimmed = pageContext.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      // Hash entire DOM string — structure is already normalised by DomSimplifier.
      return crypto.createHash('sha256').update(pageContext).digest('hex');
    }

    // ARIA snapshot mode: extract structural lines (role tokens only, strip names).
    const structuralLines = pageContext
      .split('\n')
      .map(line => {
        // Keep indentation + role token only (drop the name part for stability)
        const m = line.match(/^(\s*-\s+\w[\w-]*)/);
        return m ? m[1] : line.match(/^\s*$/) ? null : line.replace(/:\s+.+$/, ':');
      })
      .filter(Boolean)
      .join('\n');

    return crypto.createHash('sha256').update(structuralLines).digest('hex');
  } catch (error) {
    logger.debug('Failed to create page signature', { error: error.message });
    return null;
  }
}

/**
 * Check if DOM signature is compatible (similar enough)
 * Returns true if signatures are the same or very similar
 */
export function isDomCompatible(oldSignature, newSignature) {
  if (!oldSignature || !newSignature) {
    return true; // If no signature, assume compatible
  }

  // Exact match
  if (oldSignature === newSignature) {
    return true;
  }

  // For now, consider incompatible if different
  // Could add fuzzy matching here if needed
  return false;
}

/**
 * Validate that a find result is still valid
 * Checks if elements still exist in current DOM
 */
export function validateFindResult(result) {
  return Array.isArray(result) && result.length > 0;
}

/**
 * Validate that an action result is still valid
 */
export function validateActionResult(result) {
  return (
    result &&
    typeof result === 'object' &&
    Array.isArray(result.elements) &&
    result.elements.length > 0 &&
    result.type
  );
}

/**
 * Validate that an extract result is still valid
 */
export function validateExtractResult(result) {
  return Array.isArray(result) && result.length > 0;
}

/**
 * Get validator for result type
 */
export function getValidator(type) {
  switch (type) {
    case 'find':
      return validateFindResult;
    case 'action':
      return validateActionResult;
    case 'extract':
      return validateExtractResult;
    default:
      return () => false;
  }
}

/**
 * Normalise a single element descriptor for caching.
 * Preserves ARIA {role,name} when present; falls back to DOM {x} index.
 * @param {Object} el
 * @returns {Object}
 */
function normaliseDescriptor(el) {
  if (el.role || el.name) return { role: el.role, name: el.name };
  if (typeof el.x === 'number') return { x: el.x };
  return null;
}

/**
 * Extract cached schema from AI response.
 * Supports both ARIA {role,name} and DOM {x} descriptor shapes.
 */
export function extractSchema(type, result) {
  try {
    switch (type) {
      case 'find':
        return {
          elementDescriptors: result
            .map(normaliseDescriptor)
            .filter(Boolean)
        };

      case 'action':
        return {
          elementDescriptors: result.elements
            .map(normaliseDescriptor)
            .filter(Boolean),
          actionType: result.type,
          actionValue: result.value || null
        };

      case 'extract':
        // For extract, we don't cache the actual results, just that extraction worked
        return {
          extractionType: 'array',
          itemCount: result.length
        };

      default:
        return null;
    }
  } catch (error) {
    logger.debug('Failed to extract schema', { type, error: error.message });
    return null;
  }
}

/** Bump when the stored extract-map payload shape changes. */
export const EXTRACT_MAP_VERSION = 4;

/**
 * Text-free structural signature of a simplified DOM tree (tag nesting only).
 * Same layout family with different content => same signature.
 * @param {Object} domTree - DomSimplifier tree ({n, c})
 * @returns {string|null}
 */
export function createStructuralSignature(domTree) {
  try {
    if (!domTree || typeof domTree !== 'object') return null;
    const walk = (node) => {
      const kids = Array.isArray(node.c) ? node.c.filter(k => k && typeof k === 'object' && k.n) : [];
      return `${node.n}(${kids.map(walk).join(',')})`;
    };
    return crypto.createHash('sha256').update(walk(domTree)).digest('hex');
  } catch (error) {
    logger.debug('Failed to create structural signature', { error: error.message });
    return null;
  }
}

/**
 * Row-count-tolerant structural signature: like createStructuralSignature but
 * runs of consecutive identical sibling subtrees collapse to one `X*`.
 * Lists with N vs M identical-shaped rows share a signature.
 * @param {Object} domTree - DomSimplifier tree ({n, c})
 * @returns {string|null}
 */
export function createRowTolerantSignature(domTree) {
  try {
    if (!domTree || typeof domTree !== 'object') return null;
    const walk = (node) => {
      const kids = Array.isArray(node.c) ? node.c.filter(k => k && typeof k === 'object' && k.n) : [];
      const parts = [];
      for (const k of kids.map(walk)) {
        if (parts.length && (parts[parts.length - 1] === `${k}*` || parts[parts.length - 1] === k)) {
          parts[parts.length - 1] = `${k}*`;
        } else {
          parts.push(k);
        }
      }
      return `${node.n}(${parts.join(',')})`;
    };
    return crypto.createHash('sha256').update(`rows:${walk(domTree)}`).digest('hex');
  } catch (error) {
    logger.debug('Failed to create row-tolerant signature', { error: error.message });
    return null;
  }
}

/**
 * Split LLM extract items into plain data + per-item field->x refs (`_x`).
 * @param {Array} items
 * @returns {{items: Array, refs: Array<Object|null>}}
 */
export function stripExtractRefs(items) {
  const refs = [];
  const clean = items.map((item) => {
    if (item && typeof item === 'object' && !Array.isArray(item) && '_x' in item) {
      const { _x, ...rest } = item;
      refs.push(_x && typeof _x === 'object' ? _x : null);
      return rest;
    }
    refs.push(null);
    return item;
  });
  return { items: clean, refs };
}

const splitXPath = (xp) => String(xp).split('/').filter(Boolean);
const tagOf = (seg) => seg.replace(/\[\d+\]$/, '');
const idxOf = (seg) => { const m = seg.match(/\[(\d+)\]$/); return m ? Number(m[1]) : 1; };
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Repeated sub-selector for one row's list field: all elements are same-tag
 * siblings (>= 2) under one parent, in document order, and they are EVERY
 * sibling of that tag the page has (same completeness guard as row templates).
 * Returns {parent: segs[], tag, attr} or null.
 */
function eachShape(elems, elemAttrs, xpaths) {
  if (elems.length < 2) return null;
  const parent = elems[0].slice(0, -1);
  const tag = tagOf(elems[0][elems[0].length - 1]);
  const attr = elemAttrs[0] || null;
  let prev = 0;
  for (let k = 0; k < elems.length; k++) {
    const e = elems[k];
    if (e.length !== elems[0].length || e.slice(0, -1).some((sg, i) => sg !== parent[i])) return null;
    if (tagOf(e[e.length - 1]) !== tag || (elemAttrs[k] || null) !== attr) return null;
    const idx = idxOf(e[e.length - 1]);
    if (idx <= prev) return null;
    prev = idx;
  }
  const re = new RegExp(`^/${parent.map(escRe).join('/')}/${escRe(tag)}(\\[\\d+\\])?$`);
  if (xpaths.filter(x => re.test(x)).length !== elems.length) return null;
  return { parent, tag, attr };
}

/**
 * Detect a repeated row container from absolute per-item field xpaths.
 * Returns {container,rowTag,fields:{f:spec}} or null. Generalizes only when
 * the extracted rows are ALL same-tag children of the container.
 * Field specs (row-relative): segs[] | {segs,attr} | {list:[segs|{segs,attr}]}
 * (fixed-index list) | {each:{segs,tag,attr?}} (all same-tag siblings).
 */
function detectRowTemplate(mapped, xpaths, attrs) {
  if (mapped.length < 2) return null;
  const names = Object.keys(mapped[0]).sort();
  for (const m of mapped) {
    const k = Object.keys(m).sort();
    if (k.length !== names.length || k.some((f, i) => f !== names[i])) return null;
  }
  const isList = names.map(f => Array.isArray(mapped[0][f]));
  if (mapped.some(m => names.some((f, j) => Array.isArray(m[f]) !== isList[j]))) return null;
  // elems[i][j] = element seg arrays of field j in item i (scalar: one)
  const elems = mapped.map(m => names.map(f => (Array.isArray(m[f]) ? m[f] : [m[f]]).map(splitXPath)));
  const attrsOf = (i, f) => (Array.isArray(attrs[i][f]) ? attrs[i][f] : [attrs[i][f] || null]);
  const all = elems.flat(2);
  if (all.length === 0) return null;
  const minLen = Math.min(...all.map(x => x.length));
  let r = 0;
  while (r < minLen && all.every(x => x[r] === all[0][r])) r++;
  if (r >= minLen) return null;

  const rowTag = tagOf(all[0][r]);
  const rowSegs = [];
  for (const itemElems of elems) {
    const row = itemElems[0][0][r];
    if (itemElems.flat().some(x => x[r] !== row) || tagOf(row) !== rowTag) return null;
    rowSegs.push(row);
  }
  if (new Set(rowSegs).size !== mapped.length) return null;

  const rel = (x) => x.slice(r + 1);
  const elemSpec = (segs, attr) => (attr ? { segs, attr } : segs);
  const fields = {};
  for (let j = 0; j < names.length; j++) {
    const f = names[j];
    if (!isList[j]) {
      const first = rel(elems[0][j][0]);
      const attr = attrsOf(0, f)[0];
      const same = elems.every((e, i) => rel(e[j][0]).join('/') === first.join('/') && attrsOf(i, f)[0] === attr);
      if (!same) return null;
      fields[f] = elemSpec(first, attr);
      continue;
    }
    // list field: sub-selector when every row qualifies identically, else fixed index
    const shapes = elems.map((e, i) => eachShape(e[j], attrsOf(i, f), xpaths));
    const eachOk = shapes.every(Boolean)
      && shapes.every(sh => sh.tag === shapes[0].tag && sh.attr === shapes[0].attr
        && sh.parent.length === shapes[0].parent.length
        && rel(sh.parent.concat('x')).join('/') === rel(shapes[0].parent.concat('x')).join('/'));
    if (eachOk) {
      const sh = shapes[0];
      const segs = sh.parent.slice(r + 1);
      fields[f] = { each: { segs, tag: sh.tag, ...(sh.attr ? { attr: sh.attr } : {}) } };
      continue;
    }
    const k = elems[0][j].length;
    if (elems.some(e => e[j].length !== k)) return null;
    const list = [];
    for (let n = 0; n < k; n++) {
      const first = rel(elems[0][j][n]);
      const attr = attrsOf(0, f)[n];
      const same = elems.every((e, i) => rel(e[j][n]).join('/') === first.join('/') && attrsOf(i, f)[n] === attr);
      if (!same) return null;
      list.push(elemSpec(first, attr));
    }
    fields[f] = { list };
  }

  const container = `/${all[0].slice(0, r).join('/')}`;
  const rowRe = new RegExp(`^${escRe(container)}/${rowTag}(\\[\\d+\\])?$`);
  const total = xpaths.filter(x => rowRe.test(x)).length;
  if (total !== mapped.length) return null;
  return { container, rowTag, fields };
}

/** Attributes considered for source resolution, in match-priority order (then VALUE_ATTRS, then data-* sorted). */
export const ATTR_ORDER = ['title', 'alt', 'aria-label', 'href', 'src', 'content', 'name', 'id', 'role'];
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Index simplified-tree nodes by x; textContent = own text + descendants'. */
function indexTree(tree) {
  const byX = new Map();
  const walk = (n) => {
    const kids = Array.isArray(n.c) ? n.c.filter(k => k && typeof k === 'object' && k.n) : [];
    const sub = kids.map(walk).join('');
    const own = typeof n.t === 'string' ? n.t : '';
    byX.set(n.x, { own: own.trim(), text: own + sub, attrs: n.a || {} });
    return own + sub;
  };
  walk(tree);
  return byX;
}

/**
 * Which source of node `x` produced `value`? Mirrors replay: text is
 * (own text || textContent). Returns {} (text), {attr} or null (no source).
 * Exact match after whitespace normalisation; no fuzzy matching.
 */
function resolveSource(node, value) {
  const want = norm(value);
  if (!want || !node) return null;
  if (norm(node.own || node.text) === want) return {};
  for (const attr of ATTR_ORDER) {
    if (typeof node.attrs[attr] === 'string' && norm(node.attrs[attr]) === want) return { attr };
  }
  // Value-bearing attrs (present only when the simplifier kept them), after
  // text and the base attrs: fixed names, then data-* sorted.
  const data = Object.keys(node.attrs).filter(k => k.startsWith('data-') && k !== 'data-ibr-ref').sort();
  for (const attr of [...VALUE_ATTRS, ...data]) {
    if (typeof node.attrs[attr] === 'string' && norm(node.attrs[attr]) === want) return { attr };
  }
  return null;
}

/** Values this short (after whitespace collapse) are too generic to accept on a single match; only row alignment may accept them. */
const MIN_INFER_LEN = 3;

/**
 * How node `v` yields `value`: 'src' (own text or a kept attribute) or 'text'
 * (textContent of a node with no own text), else null. Same exact-equality
 * rules as resolveSource; the split only ranks candidates.
 */
function matchTier(node, value) {
  const want = norm(value);
  if (!want || !node) return null;
  const src = resolveSource(node, value);
  if (!src) return null;
  return src.attr || node.own ? 'src' : 'text';
}

/**
 * Per-element candidate x indexes for `value`: nodes with own text / a kept
 * attribute equal to it; only when none, text-only wrappers.
 */
function candidatesFor(value, candidates) {
  const src = [];
  const text = [];
  for (const [x, node] of candidates) {
    const t = matchTier(node, value);
    if (t === 'src') src.push(x); else if (t === 'text') text.push(x);
  }
  const out = src.length ? src : text;
  return out.sort((a, b) => a - b);
}

/**
 * Row alignment: `perRecord[i][e]` = candidate xs of element e of record i.
 * Succeeds when all candidates group, at one xpath depth, into exactly N
 * same-tag row segments (document order = record order) and record i has
 * exactly one candidate per element inside group i. Returns xs per record per
 * element, or null.
 */
function alignRows(perRecord, xpaths) {
  const n = perRecord.length;
  if (n < 2) return null;
  const U = [...new Set(perRecord.flat(2))].sort((a, b) => a - b);
  if (!U.length) return null;
  const paths = U.map(x => splitXPath(xpaths[x]));
  const minLen = Math.min(...paths.map(p => p.length));
  for (let r = 0; r < minLen; r++) {
    const groups = new Map();
    U.forEach((x, k) => {
      const key = paths[k].slice(0, r + 1).join('/');
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key).add(x);
    });
    if (groups.size < n) continue;
    if (groups.size > n) return null;
    const keys = [...groups.keys()];
    if (new Set(keys.map(k => tagOf(k.split('/')[r]))).size !== 1) return null;
    const out = [];
    for (let i = 0; i < n; i++) {
      const g = groups.get(keys[i]);
      const picks = [];
      for (const cs of perRecord[i]) {
        const inRow = cs.filter(x => g.has(x));
        if (inRow.length !== 1) return null;
        picks.push(inRow[0]);
      }
      if (new Set(picks).size !== picks.length) return null;
      out.push(picks);
    }
    return out;
  }
  return null;
}

/** Is `x` a usable ref for `value` (integer in range; array of them, one per element, for lists)? */
function refShapeValid(x, value, count) {
  const ok = (r) => Number.isInteger(r) && r >= 0 && r < count;
  return Array.isArray(value)
    ? Array.isArray(x) && value.length > 0 && x.length === value.length && x.every(ok)
    : ok(x);
}

/** Does the node behind each ref reproduce its value? (false when any element does not) */
function refsMatchNodes(x, value, nodeOf) {
  const els = Array.isArray(value) ? value : [value];
  const xs = Array.isArray(value) ? x : [x];
  return els.every((v, n) => resolveSource(nodeOf(xs[n]), v));
}

/**
 * Do any fields lack a usable ref, or carry one whose node does not match the
 * value (so inference would run)? Returns the distinct non-empty values to
 * look for, or [] when nothing to infer.
 * @param {(x:number)=>Object} [nodeOf] node lookup used to detect mismatching refs
 * @returns {string[]} whitespace-collapsed values
 */
export function valuesNeedingRefs(items, refs, xpathCount, nodeOf) {
  const out = new Set();
  (items || []).forEach((it, i) => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return;
    for (const [f, v] of Object.entries(it)) {
      if (Array.isArray(v) && v.length === 0) continue;
      if (refShapeValid(refs?.[i]?.[f], v, xpathCount) && (!nodeOf || refsMatchNodes(refs[i][f], v, nodeOf))) continue;
      for (const e of (Array.isArray(v) ? v : [v])) {
        if (e !== null && typeof e !== 'object' && norm(e)) out.add(norm(e));
      }
    }
  });
  return [...out];
}

/**
 * Resolve missing/invalid `_x` refs by exact-equality search over live nodes.
 * Rules (see README): unique candidate (not short), or one-per-row alignment
 * (short values allowed); any ambiguity is refused, never guessed.
 * @returns {{refs: Array, inferred: Array<{record:number, field:string}>,
 *   blocked: Map<string,{code:string,index?:number}>}} blocked: "record:field" -> skip
 */
function inferRefs(items, refs, xpaths, candidates, nodeOf) {
  const n = items.length;
  const outRefs = items.map((it, i) => (it && typeof it === 'object' && !Array.isArray(it)
    ? { ...(refs?.[i] && typeof refs[i] === 'object' ? refs[i] : {}) } : (refs?.[i] ?? null)));
  const inferred = [];
  const blocked = new Map();
  const mismatched = new Set();
  const validRef = (x, v, i, f) => {
    if (!refShapeValid(x, v, xpaths.length)) return false;
    if (nodeOf && !refsMatchNodes(x, v, nodeOf)) { mismatched.add(`${i}:${f}`); return false; }
    return true;
  };
  const elemsOf = (v) => (Array.isArray(v) ? v : [v]);
  const unusable = (v) => v === null || v === undefined || typeof v === 'object' || !norm(v);
  const short = (v) => norm(v).length < MIN_INFER_LEN;
  const plain = (it) => it && typeof it === 'object' && !Array.isArray(it);
  const fieldNames = [...new Set(items.filter(plain).flatMap(it => Object.keys(it)))];

  for (const f of fieldNames) {
    const recs = [];
    for (let i = 0; i < n; i++) if (plain(items[i]) && f in items[i]) recs.push(i);
    const need = recs.filter(i => !validRef(outRefs[i][f], items[i][f], i, f) && !(Array.isArray(items[i][f]) && items[i][f].length === 0));
    if (!need.length) continue;
    const block = (i, code, index) => blocked.set(`${i}:${f}`, index === undefined ? { code } : { code, index });
    const per = new Map(); // record -> per-element candidates
    const todo = [];
    for (const i of need) {
      const els = elemsOf(items[i][f]);
      if (els.some(unusable)) { block(i, 'ref_ambiguous'); continue; }
      const cs = els.map(v => candidatesFor(v, candidates));
      if (cs.some(c => c.length === 0)) {
        block(i, 'value_not_found', Array.isArray(items[i][f]) ? cs.findIndex(c => c.length === 0) : undefined);
        continue;
      }
      per.set(i, cs);
      todo.push(i);
    }
    const assign = (i, xs) => {
      outRefs[i][f] = Array.isArray(items[i][f]) ? xs : xs[0];
      inferred.push({ record: i, field: f, ...(mismatched.has(`${i}:${f}`) ? { refMismatch: true } : {}) });
    };
    const single = (i) => per.get(i).every(c => c.length === 1) && !elemsOf(items[i][f]).some(short);
    const unique = todo.filter(single);
    const claimed = new Map();
    for (const i of unique) for (const c of per.get(i)) claimed.set(c[0], (claimed.get(c[0]) || 0) + 1);
    const clash = (i) => {
      const xs = per.get(i).map(c => c[0]);
      return new Set(xs).size !== xs.length || xs.some(x => claimed.get(x) > 1);
    };
    const multi = todo.filter(i => !single(i));
    let aligned = null;
    if (multi.length || unique.some(clash)) {
      const all = recs.map(i => per.get(i) || elemsOf(items[i][f]).map(v => (unusable(v) ? [] : candidatesFor(v, candidates))));
      if (all.every(cs => cs.length && cs.every(c => c.length))) aligned = alignRows(all, xpaths);
    }
    for (const i of todo) {
      if (aligned) { assign(i, aligned[recs.indexOf(i)]); continue; }
      if (multi.includes(i) || clash(i)) { block(i, 'ref_ambiguous'); continue; }
      assign(i, per.get(i).map(c => c[0]));
    }
  }
  return { refs: outRefs, inferred, blocked };
}

/**
 * Human-readable text for a skip record (info/debug log lines).
 * @param {{code:string, field?:string, record?:number, index?:number, xpath?:string, detail?:string}} skip
 * @returns {string}
 */
export function describeSkip(skip) {
  const where = skip.field !== undefined
    ? `field "${skip.field}"${skip.index !== undefined ? ` element ${skip.index}` : ''}`
    : (skip.record !== undefined ? `record ${skip.record}` : '');
  const xp = skip.xpath ? ` (xpath ${skip.xpath})` : '';
  const msgs = {
    no_items: 'no extracted items to map',
    no_xpaths: 'page has no xpath index',
    item_not_object: `${where} item is not an object`,
    ref_missing: `${where} has no _x ref`,
    ref_not_integer: `${where} ref is not an integer`,
    ref_out_of_range: `${where} ref is out of range`,
    ref_not_array: `${where} value is a list but its ref is not an array`,
    ref_array_for_scalar: `${where} value is scalar but its ref is an array`,
    ref_count_mismatch: `${where} ref count differs from value count`,
    empty_list: `${where} list value is empty`,
    ref_ambiguous: `${where} has no usable _x ref and its value matches no single node (generic or ambiguous)`,
    value_not_found: `${where} value not found in node text/attributes${xp}`,
  };
  const msg = msgs[skip.code] || skip.detail || skip.code;
  return skip.code === 'value_not_found' ? msg : `${msg}${xp}`;
}

/**
 * Build a replayable extract map. Returns null unless every field of every
 * item has a valid ref and (when domTree is given) its value is reproducible
 * from the node's text or one of its attributes.
 *  - kind 'list': repeated rows detected -> container + row-relative field paths
 *  - kind 'items': per item, field -> absolute xpath
 * Attribute-sourced fields are stored as {xpath, attr} (items) or
 * {segs, attr} (list); text-sourced fields stay plain strings.
 * List-valued fields (value is an array, ref is an array of x indexes, one per
 * element in value order) store an ordered array of sources (items) or
 * {list:[...]} / {each:{...}} (row templates).
 * @param {Array} items - clean extract items
 * @param {Array} refs - per-item {field: xIndex | xIndex[]}
 * @param {string[]} xpaths - DomSimplifier xpaths
 * @param {Object} [domTree] - DomSimplifier tree, for source resolution
 * @param {Map<number,{own:string,text:string,attrs:Object}>} [liveNodes] - per-x
 *   node text + attributes read from the live DOM; preferred over domTree for
 *   source resolution (the simplified tree drops most attributes). domTree is
 *   the fallback for any x not present (no live page).
 * @param {Array<Object>} [skips] - receives one {code, field?, record?, index?,
 *   xpath?} per reason the map cannot be built (all failing fields, not only
 *   the first). Empty when a map is returned.
 * @param {{candidates?: Map<number,{own:string,text:string,attrs:Object}>, info?: Object}} [opts]
 *   candidates: live nodes to search (all indexed x); when given, fields whose
 *   ref is missing/invalid are inferred by exact value match (unique, or one
 *   per aligned row). info.inferred receives [{record, field}] on success.
 */
export function buildExtractMap(items, refs, xpaths, domTree, liveNodes, skips, opts = {}) {
  const found = [];
  const done = (map) => {
    if (Array.isArray(skips)) skips.push(...found);
    return found.length ? null : map;
  };
  if (!Array.isArray(items) || items.length === 0) { found.push({ code: 'no_items' }); return done(null); }
  if (!Array.isArray(xpaths)) { found.push({ code: 'no_xpaths' }); return done(null); }
  let blocked = new Map();
  const treeNodes = domTree ? indexTree(domTree) : null;
  const nodes = treeNodes && { get: (x) => liveNodes?.get(x) ?? treeNodes.get(x) };
  if (opts.candidates && domTree) {
    const inf = inferRefs(items, refs, xpaths, opts.candidates, (x) => nodes.get(x));
    refs = inf.refs;
    blocked = inf.blocked;
    if (opts.info) opts.info.inferred = inf.inferred;
  }
  const mapped = [];
  const attrs = [];
  const badRef = (x) => (!Number.isInteger(x) ? 'ref_not_integer' : (x < 0 || x >= xpaths.length ? 'ref_out_of_range' : null));
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const ref = refs?.[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) { found.push({ code: 'item_not_object', record: i }); continue; }
    if (!ref || typeof ref !== 'object') { found.push({ code: 'ref_missing', record: i }); continue; }
    const fields = Object.keys(item);
    if (fields.length === 0) { found.push({ code: 'no_items', record: i }); continue; }
    const out = {};
    const outAttrs = {};
    // One element's source: xpath + attr, or null after recording a skip.
    const source = (f, x, value, extra) => {
      const code = badRef(x);
      if (code) { found.push({ code, field: f, record: i, ...extra }); return null; }
      let attr = null;
      if (nodes) {
        const src = resolveSource(nodes.get(x), value);
        if (!src) { found.push({ code: 'value_not_found', field: f, record: i, xpath: xpaths[x], ...extra }); return null; }
        attr = src.attr || null;
      }
      return { xpath: xpaths[x], attr };
    };
    for (const f of fields) {
      const value = item[f];
      const x = ref[f];
      const why = blocked.get(`${i}:${f}`);
      if (why) { found.push({ code: why.code, field: f, record: i, ...(why.index !== undefined ? { index: why.index } : {}) }); continue; }
      if (Array.isArray(value)) {
        if (x === undefined) { found.push({ code: 'ref_missing', field: f, record: i }); continue; }
        if (!Array.isArray(x)) { found.push({ code: 'ref_not_array', field: f, record: i }); continue; }
        if (value.length === 0) { found.push({ code: 'empty_list', field: f, record: i }); continue; }
        if (x.length !== value.length) { found.push({ code: 'ref_count_mismatch', field: f, record: i }); continue; }
        const srcs = value.map((v, n) => source(f, x[n], v, { index: n }));
        if (srcs.some(sc => !sc)) continue;
        out[f] = srcs.map(sc => sc.xpath);
        outAttrs[f] = srcs.map(sc => sc.attr);
      } else {
        if (x === undefined || x === null) { found.push({ code: 'ref_missing', field: f, record: i }); continue; }
        if (Array.isArray(x)) { found.push({ code: 'ref_array_for_scalar', field: f, record: i }); continue; }
        const sc = source(f, x, value, {});
        if (!sc) continue;
        out[f] = sc.xpath;
        if (sc.attr) outAttrs[f] = sc.attr;
      }
    }
    mapped.push(out);
    attrs.push(outAttrs);
  }
  if (found.length) return done(null);
  const tpl = detectRowTemplate(mapped, xpaths, attrs);
  if (tpl) return done({ schemaVersion: EXTRACT_MAP_VERSION, kind: 'list', ...tpl });
  const spec = (xp, attr) => (attr ? { xpath: xp, attr } : xp);
  const out = mapped.map((m, i) => Object.fromEntries(Object.entries(m).map(([f, xp]) =>
    [f, Array.isArray(xp) ? xp.map((p, n) => spec(p, attrs[i][f][n])) : spec(xp, attrs[i][f])])));
  return done({ schemaVersion: EXTRACT_MAP_VERSION, kind: 'items', items: out });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Classify one URL path segment as a high-confidence identifier shape.
 * Slugs (hyphenated words), locales (en, fr-CA), versions (v2) and plain words
 * stay literal: only shapes that are unambiguously per-record ids wildcard.
 * @param {string} seg
 * @returns {string|null} wildcard token or null (literal)
 */
function classifySegment(seg) {
  if (/^\d+$/.test(seg)) return '<num>';
  if (UUID_RE.test(seg)) return '<uuid>';
  if (/^\d{4}-\d{2}-\d{2}$/.test(seg)) return '<date>';
  if (/^[0-9a-f]{16,}$/i.test(seg)) return '<id>';
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(seg) && /\d/.test(seg)) return '<id>'; // ULID
  if (/^[A-Za-z0-9_]{12,}$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)) return '<id>';
  return null;
}

/**
 * Infer the layout-family URL pattern: origin + path with id-shaped segments
 * replaced by wildcard tokens. Query/fragment/trailing slash ignored.
 * Returns null when no segment is a wildcard (nothing to generalize) or the
 * URL does not parse.
 * @param {string} url
 * @returns {string|null}
 */
export function inferUrlPattern(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  let wild = false;
  const segs = parsed.pathname.split('/').filter(Boolean).map((seg) => {
    const token = classifySegment(seg);
    if (token) wild = true;
    return token ?? seg;
  });
  if (!wild) return null;
  return `${parsed.origin}/${segs.join('/')}`;
}

const normText = (v) => {
  if (Array.isArray(v)) return JSON.stringify(v.map(normText)); // ordered, element-wise normalised
  const s = v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
  return s.replace(/\s+/g, ' ').trim();
};

/**
 * Probation comparison: do a replayed map and an LLM extraction agree?
 * Equal when both are non-empty arrays of the same length and, item by item
 * (item order significant), each pair of objects has the same number of fields
 * and the same multiset of values after String() coercion, whitespace
 * collapse and trim. Field names are ignored (LLMs rename keys between runs).
 * Case-sensitive; no fuzzy matching.
 * @param {Array} a
 * @param {Array} b
 * @returns {boolean}
 */
export function extractsMatch(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return false;
  const plain = (o) => o && typeof o === 'object' && !Array.isArray(o);
  const vals = (o) => Object.values(o).map(normText).sort();
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (plain(x) && plain(y)) {
      const vx = vals(x);
      const vy = vals(y);
      if (vx.length !== vy.length || vx.some((v, j) => v !== vy[j])) return false;
    } else if (normText(x) !== normText(y)) {
      return false;
    }
  }
  return true;
}

/**
 * Re-key LLM items (and their _x refs) to the stored map's field names, by
 * value, per record. Precondition: extractsMatch(stored, items). Returns
 * null when a record repeats a value (name mapping ambiguous) or shapes differ.
 * @param {Array} stored replayed values (stored field names)
 * @param {Array} items LLM items
 * @param {Array} refs per-item _x refs, parallel to items
 * @returns {{items: Array, refs: Array}|null}
 */
export function alignToStoredNames(stored, items, refs) {
  const plain = (o) => o && typeof o === 'object' && !Array.isArray(o);
  const outItems = [];
  const outRefs = [];
  for (let i = 0; i < items.length; i++) {
    const x = items[i];
    const y = stored[i];
    if (!plain(x) || !plain(y)) {
      outItems.push(x);
      outRefs.push(refs?.[i] ?? null);
      continue;
    }
    const byValue = new Map();
    for (const [name, v] of Object.entries(y)) {
      const n = normText(v);
      if (byValue.has(n)) return null;
      byValue.set(n, name);
    }
    const item = {};
    const ref = refs?.[i] ? {} : null;
    for (const [k, v] of Object.entries(x)) {
      const name = byValue.get(normText(v));
      if (name === undefined || name in item) return null;
      item[name] = v;
      if (ref && k in refs[i]) ref[name] = refs[i][k];
    }
    outItems.push(item);
    outRefs.push(ref);
  }
  return { items: outItems, refs: outRefs };
}

export default {
  inferUrlPattern,
  extractsMatch,
  alignToStoredNames,
  createDomSignature,
  isDomCompatible,
  validateFindResult,
  validateActionResult,
  validateExtractResult,
  getValidator,
  extractSchema,
  createStructuralSignature,
  createRowTolerantSignature,
  stripExtractRefs,
  buildExtractMap,
  valuesNeedingRefs,
  describeSkip
};
