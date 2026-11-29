#!/usr/bin/env node
/**
 * Extract page-map cache benchmark on real pages (DOM mode).
 *
 * Runs ibr per step with a throwaway CACHE_DIR per scenario and records
 * --stats-json (tokenUsage, cache, map_created/map_reused/map_family_reused),
 * wall time, and output. For family probation steps, replays the family map
 * offline against the page and records raw-vs-LLM mismatch examples.
 *
 * Usage:
 *   node bench/extract-cache.js [--scenarios a,b] [--ibr-dir <dir>]
 *        [--out bench/results/extract-cache.json] [--cache-root <dir>]
 *        [--gap-ms 4000] [--list]
 *
 * --legacy  baseline ibr without stats/family flags (tokens come from the meter)
 * --llm-upstream <url>  meter LLM tokens via proxy (e.g. http://localhost:11434, https://api.anthropic.com)
 * LLM via env (e.g. Ollama): AI_PROVIDER=openai OPENAI_BASE_URL=... AI_MODEL=...
 * env ANTHROPIC_WORKSPACE_ID: injected by the proxy as anthropic-workspace-id (keys not scoped to a workspace)
 * --max-runs <n>  stop after the first n runs (execution order)
 * --ibr-dir runs an alternate ibr checkout (pre-cache baseline).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const q = (url, ask) => `url: ${url}\ninstructions:\n  - extract ${ask}\n`;
const BOOK = 'the comic title and the permanent link text';
const QUOTES = 'the text and author of each quote';
const HN = 'the title and points of each story';
const G = (n) => `https://xkcd.com/${n}/`;

// step: { url, ask, family?, label }
const steps = (specs) => specs;
export const SCENARIOS = {
  'same-url': steps([
    { label: 'cold', url: G(927), ask: BOOK },
    { label: 'warm1', url: G(927), ask: BOOK },
    { label: 'warm2', url: G(927), ask: BOOK },
    { label: 'warm3', url: G(927), ask: BOOK },
  ]),
  'list': steps([
    { label: 'cold', url: 'https://quotes.toscrape.com/page/1/', ask: QUOTES },
    { label: 'warm1', url: 'https://quotes.toscrape.com/page/1/', ask: QUOTES },
    { label: 'warm2', url: 'https://quotes.toscrape.com/page/1/', ask: QUOTES },
  ]),
  'family-detail': steps([
    { label: 'create', url: G(927), ask: BOOK, family: true },
    { label: 'probation', url: G(1205), ask: BOOK, family: true },
    { label: 'reuse1', url: G(353), ask: BOOK, family: true },
    { label: 'reuse2', url: G(303), ask: BOOK, family: true },
  ]),
  'family-list': steps([
    { label: 'create', url: 'https://quotes.toscrape.com/page/1/', ask: QUOTES, family: true },
    { label: 'probation', url: 'https://quotes.toscrape.com/page/2/', ask: QUOTES, family: true },
    { label: 'reuse1', url: 'https://quotes.toscrape.com/page/3/', ask: QUOTES, family: true },
    { label: 'reuse2', url: 'https://quotes.toscrape.com/page/4/', ask: QUOTES, family: true },
  ]),
  'optional-rows': steps([
    { label: 'cold', url: 'https://news.ycombinator.com/news', ask: HN },
    { label: 'warm1', url: 'https://news.ycombinator.com/news', ask: HN },
    { label: 'warm2', url: 'https://news.ycombinator.com/news', ask: HN },
  ]),
  'baseline-cold': steps([
    { label: 'detail', url: G(927), ask: BOOK },
    { label: 'list', url: 'https://quotes.toscrape.com/page/1/', ask: QUOTES },
    { label: 'hn', url: 'https://news.ycombinator.com/news', ask: HN },
  ]),
};

function parseArgs(argv) {
  const o = { scenarios: Object.keys(SCENARIOS), ibrDir: ROOT, out: path.join(HERE, 'results', 'extract-cache.json'), cacheRoot: null, gapMs: 4000, maxRuns: Infinity };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--scenarios') o.scenarios = argv[++i].split(',');
    else if (a === '--ibr-dir') o.ibrDir = path.resolve(argv[++i]);
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--cache-root') o.cacheRoot = argv[++i];
    else if (a === '--legacy') o.legacy = true; // pre-cache ibr: no --stats-json/--extract-family/--obey-robots
    else if (a === '--llm-upstream') o.upstream = argv[++i];
    else if (a === '--max-runs') o.maxRuns = Number(argv[++i]); // first N runs in execution order, across scenarios
    else if (a === '--gap-ms') o.gapMs = Number(argv[++i]);
    else if (a === '--list') { console.log(Object.keys(SCENARIOS).join('\n')); process.exit(0); }
  }
  return o;
}

// Metering proxy: ibr's tokenUsage reads 0 with ai@7 (usage.inputTokens, not
// promptTokens), so count tokens from upstream usage (chat or responses API).
async function startMeter(upstream) {
  const meter = { calls: 0, prompt: 0, completion: 0, reset() { this.calls = 0; this.prompt = 0; this.completion = 0; } };
  const up = new URL(upstream);
  const server = http.createServer((req, res) => {
    // node:http has no headers timeout, unlike fetch (slow thinking models)
    const { 'accept-encoding': _ae, ...fwd } = req.headers; // keep upstream body uncompressed for usage parsing
    const out = (up.protocol === 'https:' ? https : http).request({ hostname: up.hostname, port: up.port || undefined, path: req.url, method: req.method, headers: { ...fwd, host: up.host, ...(process.env.ANTHROPIC_WORKSPACE_ID ? { 'anthropic-workspace-id': process.env.ANTHROPIC_WORKSPACE_ID } : {}) } }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        const body = Buffer.concat(chunks);
        try {
          const u = JSON.parse(body.toString()).usage;
          if (u) { meter.calls++; meter.prompt += u.prompt_tokens ?? u.input_tokens ?? 0; meter.completion += u.completion_tokens ?? u.output_tokens ?? 0; }
        } catch { /* not json */ }
        res.writeHead(r.statusCode, r.headers);
        res.end(body);
      });
    });
    out.on('error', (e) => { res.writeHead(502); res.end(String(e)); });
    res.on('close', () => { if (!res.writableFinished) out.destroy(); }); // abort runaway generations when ibr is killed
    req.pipe(out);
  });
  server.requestTimeout = 0; server.headersTimeout = 0; server.timeout = 0;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  meter.url = `http://127.0.0.1:${server.address().port}`;
  meter.close = () => server.close();
  return meter;
}

const TIMEOUT_MS = Number(process.env.BENCH_STEP_TIMEOUT_MS || 300000); // hung LLM generations
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runIbr(ibrDir, args, env, stdin) {
  return new Promise((done) => {
    const t0 = Date.now();
    const p = spawn('node', ['src/index.js', ...args], { cwd: ibrDir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, TIMEOUT_MS);
    p.stdout.on('data', () => {});
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => { clearTimeout(timer); done({ code: timedOut ? 'timeout' : code, ms: Date.now() - t0, stderr: err.slice(-600) }); });
    p.stdin.end(stdin);
  });
}

async function readJson(f) { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return null; } }

async function listMaps(cacheDir) {
  const dir = path.join(cacheDir, 'extract');
  const out = {};
  try {
    for (const f of await fs.readdir(dir)) out[f] = await readJson(path.join(dir, f));
  } catch { /* none */ }
  return out;
}

// Replay a cached map's schema against the live page, raw text (mirrors Operations#runMap).
async function replaySchema(url, schema) {
  const { chromium } = await import('playwright');
  const b = await chromium.launch();
  try {
    const page = await b.newPage();
    await page.goto(url, { waitUntil: 'load' });
    return await page.evaluate((s) => {
      const textOf = (node) => {
        if (!node) return null;
        const own = Array.from(node.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
        return own || (node.textContent || '').trim();
      };
      const xp = (e, ctx) => document.evaluate(e, ctx, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (s.kind === 'list') {
        const snap = document.evaluate(`${s.container}/${s.rowTag}`, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        const out = [];
        for (let i = 0; i < snap.snapshotLength; i++) {
          const row = snap.snapshotItem(i);
          const item = {};
          for (const [f, segs] of Object.entries(s.fields)) item[f] = textOf(segs.length ? xp(`./${segs.join('/')}`, row) : row);
          out.push(item);
        }
        return out;
      }
      return s.items.map((it) => Object.fromEntries(Object.entries(it).map(([f, e]) => [f, textOf(xp(e, document))])));
    }, schema);
  } finally { await b.close(); }
}

const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
function diffExamples(replayed, llm, max = 4) {
  const ex = [];
  if (replayed.length !== llm.length) ex.push({ lengthMismatch: [replayed.length, llm.length] });
  for (let i = 0; i < Math.min(replayed.length, llm.length) && ex.length < max; i++) {
    for (const k of new Set([...Object.keys(replayed[i] || {}), ...Object.keys(llm[i] || {})])) {
      if (norm(replayed[i]?.[k]) !== norm(llm[i]?.[k])) { ex.push({ row: i, field: k, replayed: replayed[i]?.[k] ?? null, llm: llm[i]?.[k] ?? null }); if (ex.length >= max) break; }
    }
  }
  return ex;
}

async function main() {
  const o = parseArgs(process.argv);
  const cacheRoot = o.cacheRoot || await fs.mkdtemp(path.join(os.tmpdir(), 'ibr-bench-cache-'));
  const results = { meta: { date: new Date().toISOString(), node: process.version, provider: process.env.AI_PROVIDER || null, model: process.env.AI_MODEL || null, maxRuns: Number.isFinite(o.maxRuns) ? o.maxRuns : null, ibrDir: path.basename(o.ibrDir) }, scenarios: {} };
  const meter = o.upstream ? await startMeter(o.upstream) : null;
  const baseEnv = { BROWSER_HEADLESS: 'true', BROWSER_SLOWMO: '0', BROWSER_CHANNEL: 'playwright-chromium', LOG_LEVEL: 'error', CACHE_ENABLED: 'true' };

  let runCount = 0;
  for (const name of o.scenarios) {
    if (runCount >= o.maxRuns) break;
    const cacheDir = path.join(cacheRoot, name);
    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.mkdir(cacheDir, { recursive: true });
    const isBaseline = name.startsWith('baseline');
    const rows = [];
    for (const [i, s] of SCENARIOS[name].entries()) {
      if (runCount >= o.maxRuns) break;
      runCount++;
      if (isBaseline) await fs.rm(cacheDir, { recursive: true, force: true }); // every step cold
      meter?.reset();
      const before = await listMaps(cacheDir);
      const statsPath = path.join(cacheDir, `stats-${i}.json`);
      const outPath = path.join(cacheDir, `out-${i}.json`);
      const args = o.legacy ? ['--mode', 'dom', '-o', outPath]
        : ['--mode', 'dom', '--obey-robots', '--stats-json', statsPath, '-o', outPath, ...(s.family ? ['--extract-family'] : [])];
      const r = await runIbr(o.ibrDir, args, { ...baseEnv, CACHE_DIR: cacheDir, ...(meter ? { OPENAI_BASE_URL: `${meter.url}/v1`, ANTHROPIC_BASE_URL: `${meter.url}/v1` } : {}) }, q(s.url, s.ask));
      const stats = await readJson(statsPath);
      const output = await readJson(outPath);
      const row = { step: s.label, url: s.url, exit: r.code, ms: r.ms, tokenUsage: stats?.tokenUsage ?? null,
        cache: stats?.cache ?? stats?.stats?.cache ?? null, map_created: stats?.map_created ?? null,
        map_reused: stats?.map_reused ?? null, map_family_reused: stats?.map_family_reused ?? null, output };
      if (meter) row.llm = { calls: meter.calls, prompt: meter.prompt, completion: meter.completion };
      if (r.code !== 0) row.stderr = r.stderr;
      // probation mismatch capture: a family entry present before, gone/changed after, no verified reuse
      if (s.family && s.label.startsWith('probation')) {
        const fam = Object.values(before).find((e) => e?.metadata?.family && e.schema);
        const after = await listMaps(cacheDir);
        const stillThere = fam && Object.values(after).some((e) => e?.metadata?.family?.verified);
        row.probation = fam ? (stillThere ? 'verified' : 'mismatch') : 'no-family-entry';
        if (fam && !stillThere) {
          try {
            const flat = Array.isArray(output) ? output.flat() : [];
            row.mismatchExamples = diffExamples(await replaySchema(s.url, fam.schema), flat);
          } catch (e) { row.mismatchProbeError = String(e.message).slice(0, 200); }
        }
      }
      rows.push(row);
      console.error(`[${name}/${s.label}] exit=${r.code} ${r.ms}ms llm=${JSON.stringify(row.llm)} created=${row.map_created} reused=${row.map_reused} fam=${row.map_family_reused}`);
      await sleep(o.gapMs);
    }
    results.scenarios[name] = rows;
  }
  meter?.close();
  await fs.mkdir(path.dirname(o.out), { recursive: true });
  await fs.writeFile(o.out, JSON.stringify(results, null, 2));
  console.error(`wrote ${o.out}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
