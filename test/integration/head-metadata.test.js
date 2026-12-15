/**
 * Integration: raw head metadata (meta / link / JSON-LD) of the loaded page.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { buildOperations } from '../helpers/buildOperations.js';
import { startStaticServer } from '../helpers/staticServer.js';
import { extractionResponse } from '../helpers/aiResponses.js';
import { collectHead } from '../../src/utils/headMetadata.js';
import { buildCommandResult } from '../../src/server/commandResult.js';

vi.mock('../../src/ai/provider.js', () => ({ generateAIResponse: vi.fn() }));
import { generateAIResponse } from '../../src/ai/provider.js';

let server;
let page;
let cleanup;
let ops;

beforeAll(async () => {
  server = await startStaticServer();
});

afterAll(async () => {
  await server.close();
});

afterEach(async () => {
  vi.clearAllMocks();
  await cleanup?.();
});

const url = () => `${server.baseUrl}/head-metadata.html`;

describe('collectHead', () => {
  it('returns every meta, link and JSON-LD body from the loaded page', async () => {
    ({ page, cleanup } = await buildOperations(url()));
    const head = await collectHead(page);

    expect(head.url).toBe(url());
    expect(head.title).toBe('Head metadata fixture');

    expect(head.meta).toEqual(expect.arrayContaining([
      { charset: 'UTF-8' },
      { name: 'description', content: 'A page with a rich head.' },
      { name: 'author', content: 'Ada Lovelace' },
      { property: 'og:title', content: 'Fixture OG title' },
      { property: 'article:published_time', content: '2024-05-01T10:00:00Z' },
      { itemprop: 'datePublished', content: '2024-05-01' },
      { 'http-equiv': 'content-language', content: 'en' },
    ]));

    expect(head.link).toEqual(expect.arrayContaining([
      { rel: 'canonical', href: 'https://example.com/posts/1' },
      { rel: 'author', href: 'https://example.com/authors/ada' },
      { rel: 'alternate', hreflang: 'fr', href: 'https://example.com/fr/posts/1' },
      { rel: 'alternate', type: 'application/rss+xml', title: 'Feed', href: '/feed.xml' },
      { rel: 'stylesheet', href: '/site.css' },
    ]));

    // head JSON-LD first, then the body-placed one; non-ld+json scripts ignored
    expect(head.jsonld).toHaveLength(2);
    expect(JSON.parse(head.jsonld[0].text)).toMatchObject({ '@type': 'Article', headline: 'Fixture' });
    expect(JSON.parse(head.jsonld[1].text)).toMatchObject({ '@type': 'WebSite' });
    expect(head.jsonld.every(j => j.truncated === false)).toBe(true);
    expect(head.truncated).toBeUndefined();
  });

  it('size-caps JSON-LD bodies, flags truncation, keeps UTF-8 intact', async () => {
    ({ page, cleanup } = await buildOperations(url()));
    await page.evaluate(() => {
      const s = document.createElement('script');
      s.type = 'application/ld+json';
      s.textContent = JSON.stringify({ big: '€'.repeat(5000) });
      document.head.appendChild(s);
    });
    const head = await collectHead(page, { env: { IBR_HEAD_JSONLD_MAX_BYTES: '1000' } });
    const big = head.jsonld.find(j => j.truncated);
    expect(big).toBeTruthy();
    expect(Buffer.byteLength(big.text, 'utf8')).toBeLessThanOrEqual(1000);
    expect(big.bytes).toBeGreaterThan(10000);
    expect(big.text).not.toContain('�');
    expect(head.truncated).toEqual({ jsonld: 1 });
    // the small ones are untouched
    expect(head.jsonld.filter(j => !j.truncated)).toHaveLength(2);
  });
});

describe('collectHead caps inside the page', () => {
  it('never ships oversized JSON-LD across the wire; caps the count; reports what was dropped', async () => {
    ({ page, cleanup } = await buildOperations(url()));
    await page.evaluate(() => {
      const big = document.createElement('script');
      big.type = 'application/ld+json';
      big.textContent = JSON.stringify({ big: 'x'.repeat(3 * 1024 * 1024) });
      document.head.appendChild(big);
      for (let i = 0; i < 600; i++) {
        const s = document.createElement('script');
        s.type = 'application/ld+json';
        s.textContent = JSON.stringify({ n: i });
        document.body.appendChild(s);
      }
    });
    const original = page.evaluate.bind(page);
    let wire = 0;
    page.evaluate = async (...args) => {
      const out = await original(...args);
      wire = JSON.stringify(out).length;
      return out;
    };

    const head = await collectHead(page, { env: { IBR_HEAD_JSONLD_MAX_BYTES: '2000', IBR_HEAD_JSONLD_TOTAL_MAX_BYTES: '20000' } });

    expect(wire).toBeLessThan(100 * 1024); // not 3 MiB
    const bigEntry = head.jsonld.find(j => j.bytes > 3 * 1024 * 1024);
    expect(bigEntry.truncated).toBe(true);
    expect(Buffer.byteLength(bigEntry.text)).toBeLessThanOrEqual(2000);
    expect(head.jsonld.length).toBeLessThanOrEqual(500);
    expect(head.truncated.jsonldDropped).toBeGreaterThan(0);
    expect(head.jsonld.reduce((n, j) => n + Buffer.byteLength(j.text), 0)).toBeLessThanOrEqual(20000);
  });
});

describe('collectHead text cuts', () => {
  it('caps the title and never splits a surrogate pair when cutting attributes or JSON-LD', async () => {
    ({ page, cleanup } = await buildOperations(url()));
    await page.evaluate(() => {
      document.title = 'T' + '\u{1F600}'.repeat(5000); // 1 + 2*5000 UTF-16 units
      const m = document.createElement('meta');
      m.name = 'odd';
      m.content = 'a' + '\u{1F600}'.repeat(5000); // cut at 4096 lands inside a pair
      document.head.appendChild(m);
      const s = document.createElement('script');
      s.type = 'application/ld+json';
      s.textContent = '"' + 'a' + '\u{1F600}'.repeat(5000) + '"';
      document.head.appendChild(s);
    });
    const head = await collectHead(page, { env: { IBR_HEAD_JSONLD_MAX_BYTES: '4097', IBR_HEAD_JSONLD_TOTAL_MAX_BYTES: '100000' } });
    expect(head.title.length).toBeLessThanOrEqual(4096);
    expect(head.title.isWellFormed()).toBe(true);
    const odd = head.meta.find(m => m.name === 'odd');
    expect(odd.content.length).toBeLessThanOrEqual(4096);
    expect(odd.content.isWellFormed()).toBe(true);
    for (const j of head.jsonld) expect(j.text.isWellFormed()).toBe(true);
  });
});

describe('task result', () => {
  it('head is absent unless requested', async () => {
    ({ operations: ops, cleanup } = await buildOperations(url()));
    generateAIResponse.mockResolvedValueOnce(extractionResponse({ h: 'Head metadata fixture' }));
    await ops.executeTask({ url: url(), instructions: [{ name: 'extract', prompt: 'extract the heading' }] });
    expect(ops.head).toBeNull();
    expect(JSON.parse(buildCommandResult(ops))).not.toHaveProperty('head');
  });

  it('head: true returns head next to extracts, from the already-loaded page', async () => {
    ({ operations: ops, cleanup } = await buildOperations(url()));
    ops.captureHead = true;
    generateAIResponse.mockResolvedValueOnce(extractionResponse({ h: 'Head metadata fixture' }));
    await ops.executeTask({ url: url(), instructions: [{ name: 'extract', prompt: 'extract the heading' }] });

    const result = JSON.parse(buildCommandResult(ops));
    expect(result.extracts).toEqual([[{ h: 'Head metadata fixture' }]]);
    expect(result.head.link).toContainEqual({ rel: 'canonical', href: 'https://example.com/posts/1' });
    expect(result.head.jsonld).toHaveLength(2);
    // no AI call is spent on it: the only call was the extract
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
  });
});
