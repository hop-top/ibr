/**
 * Daemon /command: {{secret:NAME}} placeholders and raw head metadata.
 *
 * The model is a real HTTP server (fake OpenAI-compatible endpoint) that
 * records every request body, so "the model never sees the value" is asserted
 * on the bytes that actually left the process.
 */

import { readFileSync, statSync, existsSync, unlinkSync, openSync, readSync, closeSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startFakeAIServerE2E } from '../helpers/fakeAIServerE2E.js';
import { startStaticServer } from '../helpers/staticServer.js';
import { startDaemon, stopDaemon } from '../helpers/daemon.js';

// File logs are opt-in (IBR_LOG_DIR); the daemon writes them to a throwaway dir.
const LOG_DIR = mkdtempSync(join(tmpdir(), 'ibr-e2e-daemon-logs-'));
const COMBINED_LOG = join(LOG_DIR, 'combined.log');
const SECRET = 'Daem0n-s3cret/never&leaks';

const stateFile = `/tmp/ibr-e2e-daemon-secrets-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;

function logSize() {
  try { return statSync(COMBINED_LOG).size; } catch { return 0; }
}
function logSince(offset) {
  if (!existsSync(COMBINED_LOG)) return '';
  const size = logSize();
  const fd = openSync(COMBINED_LOG, 'r');
  try {
    const buf = Buffer.alloc(Math.max(size - offset, 0));
    readSync(fd, buf, 0, buf.length, offset);
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}

describe('daemon: secret placeholders + head metadata', () => {
  let web;
  let ai;
  let daemon;

  const post = (body) => fetch(`http://127.0.0.1:${daemon.port}/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
    body: JSON.stringify(body),
  });

  beforeAll(async () => {
    web = await startStaticServer();
    const loginUrl = `${web.baseUrl}/login-form.html`;
    ai = await startFakeAIServerE2E([
      // 1: task plan (placeholder preserved by the model)
      JSON.stringify({ url: loginUrl, instructions: [
        { name: 'fill', prompt: 'fill the password field with {{secret:SITE_PASSWORD}}' },
        { name: 'extract', prompt: 'extract the echoed text' },
      ] }),
      // 2: fill action (model echoes the placeholder)
      JSON.stringify({ elements: [{ role: 'textbox', name: 'Password' }], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }),
      // 3: extract; the double "reports" the real value back
      JSON.stringify([{ echoed: SECRET }]),
      // 4-5: second request, head only (extract)
      JSON.stringify({ url: `${web.baseUrl}/head-metadata.html`, instructions: [{ name: 'extract', prompt: 'get the heading' }] }),
      JSON.stringify([{ h: 'Head metadata fixture' }]),
      // 6-7: third request, no secrets; the model double reports the earlier request's value
      JSON.stringify({ url: `${web.baseUrl}/head-metadata.html`, instructions: [{ name: 'extract', prompt: 'get the heading' }] }),
      JSON.stringify([{ h: SECRET }]),
    ]);
    daemon = await startDaemon(stateFile, {
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: ai.baseUrl,
      BROWSER_HEADLESS: 'true',
      BROWSER_SLOWMO: '0',
      BROWSER_TIMEOUT: '5000',
      CACHE_ENABLED: 'false',
      INSTRUCTION_EXECUTION_DELAY_MS: '0',
      INSTRUCTION_EXECUTION_JITTER_MS: '0',
      PAGE_LOADING_DELAY_MS: '0',
      BROWSER_CHANNEL: 'playwright-chromium',
      // the daemon must never read secrets from its own environment, even IBR_SECRET_*
      IBR_SECRET_SITE_PASSWORD: 'daemon-env-value-must-not-be-used',
      IBR_LOG_DIR: LOG_DIR,
    });
  }, 40000);

  afterAll(async () => {
    stopDaemon(daemon);
    if (existsSync(stateFile)) unlinkSync(stateFile);
    await ai?.close();
    await web?.close();
    rmSync(LOG_DIR, { recursive: true, force: true });
  });

  it('daemon ignores its own environment: no secrets map means SECRET_MISSING', async () => {
    const before = ai.requests.length;
    const res = await post({ command: 'task', args: ['url: x\ninstructions:\n  - fill with {{secret:SITE_PASSWORD}}'] });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('SECRET_MISSING');
    expect(body.error).toContain('{{secret:SITE_PASSWORD}}');
    expect(ai.requests.length).toBe(before);
  }, 30000);

  it('request-supplied secret: filled locally; value absent from model traffic, response and daemon log', async () => {
    const logOffset = logSize();
    const res = await post({
      command: 'task',
      args: ['url: login\ninstructions:\n  - fill the password field with {{secret:SITE_PASSWORD}}\n  - extract the echoed text'],
      secrets: { SITE_PASSWORD: SECRET },
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);

    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(encodeURIComponent(SECRET));
    expect(JSON.parse(text).extracts[0][0].echoed).toBe('{{secret:SITE_PASSWORD}}');

    const sent = ai.requests.join('\n');
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain(encodeURIComponent(SECRET));
    expect(sent).toContain('{{secret:SITE_PASSWORD}}');

    const log = logSince(logOffset);
    expect(log.length).toBeGreaterThan(0);
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain(encodeURIComponent(SECRET));
  }, 60000);

  it('malformed secrets/head fields are rejected with 400', async () => {
    let res = await post({ command: 'task', args: ['p'], secrets: { 'bad name': 'x' } });
    expect(res.status).toBe(400);
    res = await post({ command: 'task', args: ['p'], secrets: { A: 1 } });
    expect(res.status).toBe(400);
    res = await post({ command: 'task', args: ['p'], head: 'yes' });
    expect(res.status).toBe(400);
  }, 15000);

  it('head: true adds head next to extracts', async () => {
    const res = await post({ command: 'task', args: ['url: head\ninstructions:\n  - get the heading'], head: true });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text);
    expect(body.extracts).toEqual([[{ h: 'Head metadata fixture' }]]);
    expect(body.head.link).toContainEqual({ rel: 'canonical', href: 'https://example.com/posts/1' });
    expect(body.head.meta).toContainEqual({ property: 'og:title', content: 'Fixture OG title' });
    expect(JSON.parse(body.head.jsonld[0].text)['@type']).toBe('Article');
  }, 60000);

  it('a request\'s secret is released when it ends: a later request no longer redacts that value', async () => {
    // Earlier requests held SECRET and had it redacted. This request holds nothing,
    // so the same text must come back verbatim (the registry did not leak across requests).
    const res = await post({ command: 'task', args: ['url: head\ninstructions:\n  - get the heading'] });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text).extracts[0][0].h).toBe(SECRET);
  }, 60000);
});
