/**
 * Raw head metadata of the page the browser already has loaded: every <meta>,
 * every <link>, and every <script type="application/ld+json"> body. No second
 * fetch, no AI. The simplified DOM that feeds the model drops this (head,
 * SCRIPT, LINK), so it is read straight from the live document.
 */

import { redactDeep } from './secrets.js';

/** Max UTF-8 bytes kept per JSON-LD body (IBR_HEAD_JSONLD_MAX_BYTES). */
export const DEFAULT_JSONLD_MAX_BYTES = 64 * 1024;
/** Max UTF-8 bytes kept across all JSON-LD bodies. */
export const DEFAULT_JSONLD_TOTAL_MAX_BYTES = 256 * 1024;
/** Max chars kept per attribute value (a meta content / link href). */
const ATTR_MAX_CHARS = 4096;
/** Max <meta> / <link> entries kept each. */
const NODE_MAX = 500;

const META_ATTRS = ['name', 'property', 'itemprop', 'http-equiv', 'charset', 'content', 'media'];
const LINK_ATTRS = ['rel', 'href', 'hreflang', 'type', 'title', 'media', 'sizes', 'as'];

function positiveInt(raw, fallback) {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Resolve the JSON-LD caps from env.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{perBody: number, total: number}}
 */
export function jsonLdCaps(env = process.env) {
  const perBody = positiveInt(env.IBR_HEAD_JSONLD_MAX_BYTES, DEFAULT_JSONLD_MAX_BYTES);
  const total = Math.max(perBody, positiveInt(env.IBR_HEAD_JSONLD_TOTAL_MAX_BYTES, DEFAULT_JSONLD_TOTAL_MAX_BYTES));
  return { perBody, total };
}

/** Cut `text` to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, bytes: buf.length, truncated: false };
  let end = maxBytes;
  // back up off a UTF-8 continuation byte so the cut lands on a boundary
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString('utf8'), bytes: buf.length, truncated: true };
}

/**
 * Collect head metadata from a loaded Playwright page.
 *
 * Shape:
 *   {
 *     url, title,
 *     meta:   [{ name?, property?, itemprop?, 'http-equiv'?, charset?, content?, media? }],
 *     link:   [{ rel?, href?, hreflang?, type?, title?, media?, sizes?, as? }],
 *     jsonld: [{ text, bytes, truncated }]   // raw script bodies, size-capped
 *   }
 * Only attributes present on the element are emitted. `meta`/`link` come from
 * <head>; `jsonld` is read document-wide (publishers often emit it in <body>).
 * `truncated` on the object lists what was cut: { jsonld?: n, meta?: n, link?: n }.
 *
 * @param {import('playwright').Page} page
 * @param {{env?: NodeJS.ProcessEnv}} [opts]
 * @returns {Promise<object>}
 */
export async function collectHead(page, { env = process.env } = {}) {
  const caps = jsonLdCaps(env);
  const raw = await page.evaluate(({ metaAttrs, linkAttrs, attrMax, nodeMax, perBody, total }) => {
    // cut by UTF-16 units without splitting a surrogate pair
    const cut = (str, n) => {
      if (str.length <= n) return str;
      const code = str.charCodeAt(n - 1);
      return str.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
    };
    const pick = (el, names) => {
      const out = {};
      for (const n of names) {
        const v = el.getAttribute(n);
        if (v !== null) out[n] = cut(v, attrMax);
      }
      return out;
    };
    const root = document.head || document.documentElement;
    const metas = [...root.querySelectorAll('meta')];
    const links = [...root.querySelectorAll('link')];
    return {
      url: location.href,
      title: cut(document.title || '', attrMax),
      meta: metas.slice(0, nodeMax).map(el => pick(el, metaAttrs)),
      metaTotal: metas.length,
      link: links.slice(0, nodeMax).map(el => pick(el, linkAttrs)),
      linkTotal: links.length,
      // Cap inside the page: never ship megabytes of JSON-LD across the wire.
      ...(() => {
        const enc = new TextEncoder();
        const scripts = [...document.querySelectorAll('script[type="application/ld+json" i]')];
        let budget = total;
        const jsonld = [];
        let nonEmpty = 0;
        for (const el of scripts) {
          const body = (el.textContent || '').trim();
          if (!body) continue;
          nonEmpty++;
          if (jsonld.length >= nodeMax) continue;
          const bytes = enc.encode(body).length;
          // chars >= bytes/4..1, so perBody chars is a safe over-approximation
          // of perBody bytes; the exact UTF-8 cut happens on this side.
          const text = cut(body, Math.min(perBody, Math.max(budget, 0)));
          budget -= enc.encode(text).length;
          jsonld.push({ text, bytes });
        }
        return { jsonld, jsonldTotal: nonEmpty };
      })(),
    };
  }, { metaAttrs: META_ATTRS, linkAttrs: LINK_ATTRS, attrMax: ATTR_MAX_CHARS, nodeMax: NODE_MAX, perBody: caps.perBody, total: caps.total });

  let budget = caps.total;
  let cut = 0;
  const jsonld = [];
  for (const { text: body, bytes: originalBytes } of raw.jsonld) {
    const cutText = truncateUtf8(body, Math.min(caps.perBody, Math.max(budget, 0)));
    budget -= Buffer.byteLength(cutText.text, 'utf8');
    const truncated = cutText.truncated || originalBytes > Buffer.byteLength(cutText.text, 'utf8');
    if (truncated) cut++;
    jsonld.push({ text: cutText.text, bytes: originalBytes, truncated });
  }

  const head = {
    url: raw.url,
    title: raw.title,
    meta: raw.meta,
    link: raw.link,
    jsonld,
  };
  const truncated = {};
  if (cut) truncated.jsonld = cut;
  if (raw.metaTotal > raw.meta.length) truncated.meta = raw.metaTotal - raw.meta.length;
  if (raw.linkTotal > raw.link.length) truncated.link = raw.linkTotal - raw.link.length;
  if (raw.jsonldTotal > raw.jsonld.length) truncated.jsonldDropped = raw.jsonldTotal - raw.jsonld.length;
  if (Object.keys(truncated).length) head.truncated = truncated;
  return redactDeep(head);
}
