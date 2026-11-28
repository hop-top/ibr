/**
 * Integration: post-navigation settle against real Chromium.
 *
 * A page that keeps the network busy forever (long-poll that never answers)
 * must still navigate within load + settle cap; a page that idles quickly
 * must not wait the full cap; a document that never loads must still error.
 */

import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { chromium } from 'playwright';
import { navigateAndSettle } from '../../src/utils/navigation.js';

const BUSY_HTML = `<!doctype html><title>busy</title><h1>busy</h1>
<script>
  // Long-poll that never answers, re-armed forever: network never idles.
  (function poll() { fetch('/hang?' + Math.random()).finally(poll); })();
</script>`;

const QUIET_HTML = '<!doctype html><title>quiet</title><h1>quiet</h1>';

let server;
let baseUrl;
let browser;
const hung = new Set();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/busy') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(BUSY_HTML);
    } else if (p === '/quiet') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(QUIET_HTML);
    } else {
      // /hang (and /never-load): hold the response open.
      hung.add(res);
      res.on('close', () => hung.delete(res));
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
}, 30000);

afterAll(async () => {
  await browser?.close();
  for (const res of hung) res.destroy();
  server?.closeAllConnections?.();
  await new Promise(r => server.close(r));
});

async function withPage(fn) {
  const page = await browser.newPage();
  try {
    return await fn(page);
  } finally {
    await page.close();
  }
}

describe('navigateAndSettle (real browser)', () => {
  it('fixture sanity: busy page never reaches networkidle', async () => {
    await withPage(async (page) => {
      await expect(
        page.goto(`${baseUrl}/busy`, { waitUntil: 'networkidle', timeout: 4000 }),
      ).rejects.toThrow(/Timeout/);
    });
  }, 15000);

  it('busy page navigates within load + settle cap', async () => {
    await withPage(async (page) => {
      const settleMs = 1000;
      const t0 = Date.now();
      await navigateAndSettle(page, `${baseUrl}/busy`, { settleMs });
      const elapsed = Date.now() - t0;
      expect(await page.textContent('h1')).toBe('busy');
      expect(elapsed).toBeGreaterThanOrEqual(settleMs - 50);
      expect(elapsed).toBeLessThan(settleMs + 2500);
    });
  }, 15000);

  it('quiet page is not delayed to the cap', async () => {
    await withPage(async (page) => {
      const settleMs = 8000;
      const t0 = Date.now();
      await navigateAndSettle(page, `${baseUrl}/quiet`, { settleMs });
      const elapsed = Date.now() - t0;
      expect(await page.textContent('h1')).toBe('quiet');
      expect(elapsed).toBeLessThan(3000);
    });
  }, 15000);

  it('document that never loads still errors', async () => {
    await withPage(async (page) => {
      page.setDefaultNavigationTimeout(1500);
      await expect(
        navigateAndSettle(page, `${baseUrl}/never-load`, { settleMs: 500 }),
      ).rejects.toThrow(/Timeout 1500ms/);
    });
  }, 15000);

  it('unreachable host still errors', async () => {
    await withPage(async (page) => {
      await expect(
        navigateAndSettle(page, 'http://127.0.0.1:1/', { settleMs: 500 }),
      ).rejects.toThrow(/net::ERR_/);
    });
  }, 15000);
});
