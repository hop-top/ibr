/**
 * Cache utility functions
 * Handles DOM signatures and cache validation
 */

import crypto from 'crypto';
import logger from '../utils/logger.js';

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
export const EXTRACT_MAP_VERSION = 2;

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

/**
 * Detect a repeated row container from absolute per-item field xpaths.
 * Returns {container,rowTag,fields:{f:[relSegments]}} or null. Generalizes only
 * when the extracted rows are ALL same-tag children of the container.
 */
function detectRowTemplate(mapped, xpaths) {
  if (mapped.length < 2) return null;
  const names = Object.keys(mapped[0]).sort();
  for (const m of mapped) {
    const k = Object.keys(m).sort();
    if (k.length !== names.length || k.some((f, i) => f !== names[i])) return null;
  }
  const segs = mapped.map(m => names.map(f => splitXPath(m[f])));
  const all = segs.flat();
  const minLen = Math.min(...all.map(x => x.length));
  let r = 0;
  while (r < minLen && all.every(x => x[r] === all[0][r])) r++;
  if (r >= minLen) return null;

  const tagOf = (seg) => seg.replace(/\[\d+\]$/, '');
  const rowTag = tagOf(all[0][r]);
  const rowSegs = [];
  for (const itemSegs of segs) {
    const row = itemSegs[0][r];
    if (itemSegs.some(x => x[r] !== row) || tagOf(row) !== rowTag) return null;
    rowSegs.push(row);
  }
  if (new Set(rowSegs).size !== mapped.length) return null;

  const fields = {};
  names.forEach((f, j) => {
    const rel = segs[0][j].slice(r + 1);
    if (!segs.every(itemSegs => itemSegs[j].slice(r + 1).join('/') === rel.join('/'))) fields[f] = null;
    else fields[f] = rel;
  });
  if (Object.values(fields).some(v => v === null)) return null;

  const container = `/${all[0].slice(0, r).join('/')}`;
  const rowRe = new RegExp(`^${container.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${rowTag}(\\[\\d+\\])?$`);
  const total = xpaths.filter(x => rowRe.test(x)).length;
  if (total !== mapped.length) return null;
  return { container, rowTag, fields };
}

/**
 * Build a replayable extract map. Returns null unless every field of every
 * item has a valid ref.
 *  - kind 'list': repeated rows detected -> container + row-relative field paths
 *  - kind 'items': per item, field -> absolute xpath
 * @param {Array} items - clean extract items
 * @param {Array} refs - per-item {field: xIndex}
 * @param {string[]} xpaths - DomSimplifier xpaths
 */
export function buildExtractMap(items, refs, xpaths) {
  if (!Array.isArray(items) || items.length === 0 || !Array.isArray(xpaths)) return null;
  const mapped = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const ref = refs?.[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || !ref) return null;
    const fields = Object.keys(item);
    if (fields.length === 0) return null;
    const out = {};
    for (const f of fields) {
      const x = ref[f];
      if (!Number.isInteger(x) || x < 0 || x >= xpaths.length) return null;
      out[f] = xpaths[x];
    }
    mapped.push(out);
  }
  const tpl = detectRowTemplate(mapped, xpaths);
  if (tpl) return { schemaVersion: EXTRACT_MAP_VERSION, kind: 'list', ...tpl };
  return { schemaVersion: EXTRACT_MAP_VERSION, kind: 'items', items: mapped };
}

export default {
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
  buildExtractMap
};
