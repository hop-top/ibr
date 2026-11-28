/**
 * Engine parity matrix: Playwright bundled Chromium vs Camoufox.
 *
 * Runs the same probe set against:
 *   (a) playwright + bundled chromium  (baseline)
 *   (b) Camoufox via ibr's resolver (BROWSER_CHANNEL=camoufox)
 *
 * Each probe records: pass | degraded | broken, plus timing and a
 * compact result fingerprint. Needs network (public fixture sites) and a
 * user-installed Camoufox (set CAMOUFOX_MODULE_PATH if the camoufox package
 * is not resolvable from the repo).
 *
 * Run:
 *   node test/e2e/engine-parity/run.js [out.json]
 *   PARITY_MATRIX_OUT=out.json node test/e2e/engine-parity/run.js
 *
 * The matrix JSON is written to the given path (argument wins over env);
 * without one only the table is printed.
 */

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

import { resolveBrowser } from '../../../src/browser/index.js';

const OUT_PATH = process.argv[2] || process.env.PARITY_MATRIX_OUT || null;

// Cold Camoufox launch runs a host GPU probe first (8-14 s measured).
const CAMOUFOX_LAUNCH_TIMEOUT_MS = 30000;

// ─── URL fixtures ──────────────────────────────────────────────────────────

const URLS = {
  static_simple: 'https://example.com',
  static_text:   'https://www.iana.org/help/example-domains',
  js_simple:     'https://news.ycombinator.com',
  form_login:    'https://quotes.toscrape.com/login',
};

// ─── Probe definitions ─────────────────────────────────────────────────────
//
// Each probe runs against a {browser, context, page} and returns a
// { ok: bool, value?: any, error?: string } shape. Outer harness times
// the call and classifies.

const PROBES = [
  {
    id: 'goto_static',
    desc: 'page.goto(example.com) + content() length',
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const html = await page.content();
      return { ok: html.includes('Example Domain'), value: { len: html.length } };
    },
  },
  {
    id: 'goto_jsheavy',
    desc: 'page.goto(HN) + content() length',
    url: URLS.js_simple,
    run: async ({ page }) => {
      await page.goto(URLS.js_simple, { waitUntil: 'load', timeout: 20000 });
      const html = await page.content();
      return { ok: html.length > 1000, value: { len: html.length } };
    },
  },
  {
    id: 'evaluate_title',
    desc: 'page.evaluate(() => document.title)',
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const title = await page.evaluate(() => document.title);
      return { ok: title === 'Example Domain', value: { title } };
    },
  },
  {
    id: 'querySelector_h1',
    desc: 'page.locator(h1).textContent()',
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const text = await page.locator('h1').first().textContent({ timeout: 5000 });
      return { ok: /Example Domain/i.test(text || ''), value: { text } };
    },
  },
  {
    id: 'screenshot',
    desc: 'page.screenshot() to buffer',
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const buf = await page.screenshot({ timeout: 10000 });
      return { ok: Buffer.isBuffer(buf) && buf.length > 0, value: { bytes: buf.length } };
    },
  },
  {
    id: 'aria_snapshot',
    desc: "page.locator('body').ariaSnapshot()",
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const snap = await page.locator('body').ariaSnapshot({ timeout: 10000 });
      return { ok: typeof snap === 'string' && snap.length > 0, value: { len: snap?.length ?? 0 } };
    },
  },
  {
    id: 'getByRole_link',
    desc: "page.getByRole('link').first().textContent()",
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const text = await page.getByRole('link').first().textContent({ timeout: 5000 });
      return { ok: typeof text === 'string', value: { text } };
    },
  },
  {
    id: 'getByText',
    desc: "page.getByText('More information').first().isVisible()",
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const visible = await page.getByText('More information').first().isVisible({ timeout: 5000 });
      return { ok: visible === true, value: { visible } };
    },
  },
  {
    id: 'cookies_set_get',
    desc: 'context.addCookies + context.cookies roundtrip',
    url: URLS.static_simple,
    run: async ({ page, context }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      await context.addCookies([{
        name: 'ibr_probe', value: 'present', url: URLS.static_simple,
      }]);
      const cookies = await context.cookies(URLS.static_simple);
      const found = cookies.find((c) => c.name === 'ibr_probe');
      return { ok: !!found && found.value === 'present', value: { count: cookies.length } };
    },
  },
  {
    id: 'console_event',
    desc: "page.on('console') captures evaluate-emitted log",
    url: URLS.static_simple,
    run: async ({ page }) => {
      const logs = [];
      page.on('console', (msg) => logs.push(msg.text()));
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      await page.evaluate(() => console.log('ibr-probe-marker'));
      // Give event loop a tick for the console event to flush.
      await new Promise((r) => setTimeout(r, 250));
      return { ok: logs.includes('ibr-probe-marker'), value: { logs } };
    },
  },
  {
    id: 'request_event',
    desc: "page.on('request') captures top-level navigation",
    url: URLS.static_simple,
    run: async ({ page }) => {
      const reqs = [];
      page.on('request', (r) => reqs.push(r.url()));
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      return { ok: reqs.some((u) => u.includes('example.com')), value: { count: reqs.length } };
    },
  },
  {
    id: 'click_anchor',
    desc: "Input dispatch — page.locator('a').first().click()",
    url: URLS.static_simple,
    run: async ({ page }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const before = page.url();
      await page.locator('a').first().click({ timeout: 5000 });
      // Either nav happened or click was dispatched cleanly.
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      const after = page.url();
      return { ok: true, value: { before, after, navigated: before !== after } };
    },
  },
  {
    id: 'form_fill_submit',
    desc: 'fill + submit on quotes.toscrape login',
    url: URLS.form_login,
    run: async ({ page }) => {
      await page.goto(URLS.form_login, { waitUntil: 'load', timeout: 20000 });
      await page.locator('#username').fill('admin', { timeout: 5000 });
      await page.locator('#password').fill('admin', { timeout: 5000 });
      await page.evaluate(() => document.querySelector('form').submit());
      await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
      const html = await page.content();
      return { ok: /Logout|logout/.test(html), value: { len: html.length } };
    },
  },
  {
    id: 'newpage_event',
    desc: "context.on('page') fires on window.open",
    url: URLS.static_simple,
    run: async ({ page, context }) => {
      await page.goto(URLS.static_simple, { waitUntil: 'load', timeout: 15000 });
      const popupPromise = new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), 5000);
        context.on('page', (p) => { clearTimeout(t); resolve(p); });
      });
      await page.evaluate(() => window.open('about:blank', '_blank'));
      const popup = await popupPromise;
      return { ok: !!popup, value: { fired: !!popup } };
    },
  },
  {
    id: 'evaluate_page_global',
    desc: 'page global set by a page script visible to page.evaluate',
    url: 'about:blank (setContent)',
    run: async ({ page }) => {
      await page.setContent(
        '<html><body><script>window.ibrProbeGlobal = 42;</script><p>global</p></body></html>',
        { waitUntil: 'load', timeout: 10000 },
      );
      const value = await page.evaluate(() => window.ibrProbeGlobal);
      return { ok: value === 42, value: { value: value ?? null } };
    },
  },
];

// ─── Backend abstraction ───────────────────────────────────────────────────

async function withChromium(fn) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      return await fn({ browser, context, page });
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

async function withCamoufox(fn) {
  const env = { ...process.env, BROWSER_CHANNEL: 'camoufox' };
  const handle = await resolveBrowser(env, { headless: true, timeout: CAMOUFOX_LAUNCH_TIMEOUT_MS });
  try {
    const context = handle.context ?? (await handle.browser.newContext());
    try {
      const page = await context.newPage();
      return await fn({ browser: handle.browser, context, page });
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

// ─── Classification ────────────────────────────────────────────────────────
//
// pass:     probe.ok === true
// degraded: probe ran without throwing but returned ok:false or partial
// broken:   probe threw / timed out
// skipped:  test runner couldn't even start the backend

function classify(result) {
  if (result.thrown) return 'broken';
  if (result.value && result.value.ok === true) return 'pass';
  return 'degraded';
}

// ─── Runner ────────────────────────────────────────────────────────────────

async function runProbeOnBackend(backend, probe) {
  const start = Date.now();
  const out = { id: probe.id, durationMs: 0, value: null, thrown: null };
  try {
    out.value = await backend(async (ctx) => probe.run(ctx));
  } catch (err) {
    out.thrown = String(err && (err.message || err));
  }
  out.durationMs = Date.now() - start;
  out.verdict = classify(out);
  return out;
}

async function main() {
  const startedAt = new Date().toISOString();
  console.error(`[parity] starting ${PROBES.length} probes × 2 backends`);

  const chromiumResults = [];
  for (const probe of PROBES) {
    process.stderr.write(`[chromium] ${probe.id} ... `);
    const r = await runProbeOnBackend((fn) => withChromium(fn), probe);
    chromiumResults.push(r);
    process.stderr.write(`${r.verdict} (${r.durationMs}ms)\n`);
  }

  const camoufoxResults = [];
  let camoufoxLaunchErr = null;
  let camoufoxVersion = null;
  // Check Camoufox launches at all before running every probe.
  try {
    await withCamoufox(async ({ browser }) => { camoufoxVersion = browser.version(); });
  } catch (err) {
    camoufoxLaunchErr = String(err && (err.message || err));
    console.error(`[camoufox] launch smoke FAILED: ${camoufoxLaunchErr}`);
  }

  if (!camoufoxLaunchErr) {
    for (const probe of PROBES) {
      process.stderr.write(`[camoufox] ${probe.id} ... `);
      const r = await runProbeOnBackend((fn) => withCamoufox(fn), probe);
      camoufoxResults.push(r);
      process.stderr.write(`${r.verdict} (${r.durationMs}ms)\n`);
    }
  }

  const matrix = {
    startedAt,
    finishedAt: new Date().toISOString(),
    camoufoxVersion,
    camoufoxLaunchErr,
    backends: {
      chromium: { results: chromiumResults },
      camoufox: { results: camoufoxResults },
    },
    summary: summarize(chromiumResults, camoufoxResults),
  };

  if (OUT_PATH) {
    const outPath = path.resolve(OUT_PATH);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(matrix, null, 2));
    console.error(`\n[parity] wrote ${outPath}`);
  } else {
    console.error('\n[parity] no output path given (argument or PARITY_MATRIX_OUT); matrix not saved');
  }

  printTable(matrix);
}

function summarize(chrom, subject) {
  const byId = new Map();
  for (const r of chrom) byId.set(r.id, { chromium: r });
  for (const r of subject) byId.set(r.id, { ...byId.get(r.id), camoufox: r });
  const totals = { pass: 0, degraded: 0, broken: 0 };
  for (const [, pair] of byId) {
    const v = pair.camoufox?.verdict ?? 'broken';
    totals[v] = (totals[v] || 0) + 1;
  }
  return totals;
}

function printTable({ backends, summary, camoufoxLaunchErr }) {
  const w = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log('\n=== Parity matrix ===\n');
  console.log(w('probe', 24), w('chromium', 18), w('camoufox', 18), 'note');
  console.log('-'.repeat(80));
  const byId = new Map();
  for (const r of backends.chromium.results) byId.set(r.id, { c: r });
  for (const r of backends.camoufox.results) byId.set(r.id, { ...byId.get(r.id), o: r });
  for (const [id, { c, o }] of byId) {
    const note = o?.thrown ? o.thrown.slice(0, 40) : '';
    console.log(
      w(id, 24),
      w(`${c?.verdict ?? '-'} (${c?.durationMs ?? 0}ms)`, 18),
      w(`${o?.verdict ?? '-'} (${o?.durationMs ?? 0}ms)`, 18),
      note
    );
  }
  console.log('-'.repeat(80));
  console.log(`camoufox totals: pass=${summary.pass} degraded=${summary.degraded} broken=${summary.broken}`);
  if (camoufoxLaunchErr) console.log(`camoufox launch error: ${camoufoxLaunchErr}`);
}

main().catch((err) => {
  console.error('[parity] fatal:', err);
  process.exit(1);
});
