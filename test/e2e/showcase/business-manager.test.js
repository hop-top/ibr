import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { startFromCassette } from '../helpers/vcr.js';
import { startStaticServer } from '../../helpers/staticServer.js';
import { expectExitOk } from '../../helpers/expectExitOk.js';

const CWD = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function runIbr(args, env = {}) {
  return new Promise((resolve) => {
    const proc = spawn('node', ['src/index.js', ...args], {
      env: { ...process.env, ...env },
      cwd: CWD,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
    proc.stdin.end();
  });
}

// Objects with a title from the "Extracted data:" log block, at any depth.
function extractedPapers(stdout) {
  // eslint-disable-next-line no-control-regex
  const plain = stdout.replace(/\x1b\[[0-9;]*m/g, '');
  const m = plain.match(/Extracted data:\n([\s\S]*?) \{"service":"ibr"\}/);
  if (!m) return [];
  const found = [];
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (typeof v.title === 'string' && v.title) found.push(v);
      else Object.values(v).forEach(walk);
    }
  };
  walk(JSON.parse(m[1]));
  return found;
}

const TEST_ENV = {
  BROWSER_HEADLESS: 'true',
  BROWSER_SLOWMO: '0',
  BROWSER_TIMEOUT: '30000',
  CACHE_ENABLED: 'false',
  LOG_LEVEL: 'info',
  OPENAI_API_KEY: 'test-key',
  XRR_MODE: 'passthrough',
};

describe('Showcase: Business Manager Personas', () => {
  let ai;
  let testTmpDir, augmentationsFile;

  beforeEach(async () => {
    testTmpDir = path.join(os.tmpdir(), `ibr-showcase-biz-${Date.now()}`);
    augmentationsFile = path.join(testTmpDir, 'augmentations.json');
    await fs.mkdir(testTmpDir, { recursive: true });
  });

  it('066: Competitor Pricing Audit (archive.org vs live)', async () => {
    // Saved copy of the Wayback page, served locally: live web.archive.org
    // availability must not decide the test outcome.
    const snapshotPath = '/web/20231001000000/https://miniflux.app/pricing';
    const web = await startStaticServer({
      routes: { [snapshotPath]: 'archive-org-snapshot-pricing.html' },
    });
    ai = await startFromCassette('showcase-066-pricing-audit', { SERVER_URL: web.baseUrl });
    
    const prompt = `
url: ${web.baseUrl}${snapshotPath}
instructions:
  - extract all pricing plan names
  - navigate to https://miniflux.app/pricing
  - extract current pricing plan names
    `;

    const result = await runIbr(
      [prompt],
      { 
        ...TEST_ENV, 
        OPENAI_BASE_URL: ai.baseUrl,
      }
    );

    await ai.close();
    await web.close();

    expectExitOk(result);
  }, 90000);

  it('067: OSS Contributor Enrichment (GitHub)', async () => {
    ai = await startFromCassette('showcase-067-github-contributors');
    
    const prompt = `
url: https://github.com/microsoft/playwright
instructions:
  - extract the number of stars
    `;

    const result = await runIbr(
      [prompt],
      { 
        ...TEST_ENV, 
        OPENAI_BASE_URL: ai.baseUrl,
      }
    );

    await ai.close();

    expectExitOk(result);
  }, 90000);

  it('068: ArXiv AI Research Feed (arxiv tool)', async () => {
    // Saved copy of the arxiv results page for this query: the live page
    // varies per client IP (institution banner), which changes the hashed
    // extraction request and misses the cassette.
    const web = await startStaticServer({
      routes: { '/search/advanced': 'arxiv-search-results.html' },
    });
    ai = await startFromCassette('showcase-068-arxiv-tool', { SERVER_URL: web.baseUrl });

    const query = [
      '"WebArena: A Realistic Web Environment for Building Autonomous Agents"',
      '"Mind2Web: Towards a Generalist Agent for the Web"',
      '"WebShop: Towards Scalable Real-World Web Interaction with Grounded Language Agents"',
    ].join(' OR ');
    const result = await runIbr(
      ['tool', 'arxiv', '--param', `query=${query}`, '--param', 'max_results=2'],
      {
        ...TEST_ENV,
        OPENAI_BASE_URL: ai.baseUrl,
        IBR_TOOL_BASE_URL: web.baseUrl,
      }
    );

    await ai.close();
    await web.close();

    expectExitOk(result);
    expect(extractedPapers(result.stdout).length).toBeGreaterThanOrEqual(1);
  }, 180000);
});
