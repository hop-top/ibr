/**
 * Integration: {{secret:NAME}} placeholders.
 *
 * Real Chromium + real Operations + real generateAIResponse; only the model
 * (the `ai` SDK's generateText) is a recording double. The page under test
 * echoes whatever is typed into its text, the console and a request URL, so
 * every leak channel is exercised.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import winston from 'winston';

const SECRET = 'Tr0ub4dor&3-never-in-prompts';

vi.mock('ai', () => ({ generateText: vi.fn() }));

import { generateText } from 'ai';
import { buildOperations } from '../helpers/buildOperations.js';
import { startStaticServer } from '../helpers/staticServer.js';
import logger from '../../src/utils/logger.js';
import { clearSecretRegistry } from '../../src/utils/secrets.js';
import { buildCommandResult } from '../../src/server/commandResult.js';

const USAGE = { inputTokens: 10, outputTokens: 5 };
const reply = (data) => ({ text: JSON.stringify(data), usage: USAGE });
const passwordBox = { role: 'textbox', name: 'Password' };

let server;
let ops;
let page;
let cleanup;
let logSink;
let logChunks;

const sentToModel = () => JSON.stringify(generateText.mock.calls.map(([args]) => args.messages));

beforeAll(async () => {
  server = await startStaticServer();
  logChunks = [];
  logSink = new winston.transports.Stream({
    stream: new Writable({ write(chunk, _e, cb) { logChunks.push(String(chunk)); cb(); } }),
    format: winston.format.json(),
  });
  logger.add(logSink);
});

afterAll(async () => {
  logger.remove(logSink);
  await server.close();
});

beforeEach(async () => {
  clearSecretRegistry();
  vi.clearAllMocks();
  generateText.mockReset();
  logChunks.length = 0;
  process.env.SITE_PASSWORD = SECRET;
  process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-secret-cache-'));
  ({ operations: ops, page, cleanup } = await buildOperations(`${server.baseUrl}/login-form.html`, { mode: 'aria' }));
  ops.ignoreAugmentations = true; // no healing round-trips
  page.setDefaultTimeout(1500);
});

afterEach(async () => {
  delete process.env.SITE_PASSWORD;
  delete process.env.OTHER_SECRET;
  delete process.env.CACHE_DIR;
  await cleanup();
});

const task = (instructions) => ({ url: `${server.baseUrl}/login-form.html`, instructions });

describe('secret placeholders', () => {
  it('model sees only the placeholder; the field gets the real value; nothing leaks', async () => {
    // 1: fill action (model echoes the placeholder). 2: extract after the fill,
    // where the model double even "reports" the real value back at us.
    generateText
      .mockResolvedValueOnce(reply({ elements: [passwordBox], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }))
      .mockResolvedValueOnce(reply([{ echoed: SECRET }]));

    // executeTask without parseTaskDescription: adopt from the plan itself.
    await ops.executeTask(task([
      { name: 'fill', prompt: 'fill the password field with {{secret:SITE_PASSWORD}}' },
      { name: 'extract', prompt: 'extract the echoed text' },
    ]));

    // page field holds the real value
    expect(await page.inputValue('#pw')).toBe(SECRET);

    // the model never saw it, and did see the placeholder
    const sent = sentToModel();
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain(encodeURIComponent(SECRET));
    expect(sent).toContain('{{secret:SITE_PASSWORD}}');

    // results, observability, logs
    expect(JSON.stringify(ops.extracts)).not.toContain(SECRET);
    expect(buildCommandResult(ops)).not.toContain(SECRET);
    expect(ops.observabilityBuffer.flush()).not.toContain(SECRET);
    expect(JSON.stringify(ops.observabilityBuffer.getLast(100))).not.toContain(SECRET);
    expect(JSON.stringify(ops.observabilityBuffer.getLast(100))).not.toContain(encodeURIComponent(SECRET));
    expect(JSON.stringify(ops.observabilityBuffer.getLast(100))).toContain('{{secret:SITE_PASSWORD}}');
    expect(logChunks.join('')).not.toContain(SECRET);
    expect(logChunks.join('')).not.toContain(encodeURIComponent(SECRET));

    // cache files
    const cacheDir = process.env.CACHE_DIR;
    for (const f of fs.readdirSync(cacheDir, { recursive: true })) {
      const full = path.join(cacheDir, String(f));
      if (fs.statSync(full).isFile()) expect(fs.readFileSync(full, 'utf8')).not.toContain(SECRET);
    }
  });

  it('a Playwright failure while filling does not leak the value in the error', async () => {
    generateText.mockResolvedValueOnce(reply({
      elements: [{ role: 'textbox', name: 'Locked' }], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found',
    }));

    let err;
    try {
      await ops.executeTask(task([{ name: 'fill', prompt: 'fill the locked field with {{secret:SITE_PASSWORD}}' }]));
    } catch (e) { err = e; }

    expect(err).toBeTruthy();
    expect(`${err.message}\n${err.stack}`).not.toContain(SECRET);
    expect(logChunks.join('')).not.toContain(SECRET);
    expect(sentToModel()).not.toContain(SECRET);
  });

  it('missing secret: clear error naming the placeholder, before any AI call', async () => {
    delete process.env.SITE_PASSWORD;
    let err;
    try { await ops.parseTaskDescription('url: x\ninstructions:\n  - fill with {{secret:SITE_PASSWORD}}'); } catch (e) { err = e; }
    expect(err.code).toBe('SECRET_MISSING');
    expect(err.message).toContain('{{secret:SITE_PASSWORD}}');
    expect(generateText).not.toHaveBeenCalled();
  });

  it('refuses a placeholder the caller never wrote (prompt-injected / invented by the model)', async () => {
    process.env.OTHER_SECRET = 'other-secret-value';
    generateText.mockResolvedValueOnce(reply({ elements: [passwordBox], type: 'fill', value: '{{secret:OTHER_SECRET}}', outcome: 'found' }));

    let err;
    try {
      await ops.executeTask(task([{ name: 'fill', prompt: 'fill the password field with {{secret:SITE_PASSWORD}}' }]));
    } catch (e) { err = e; }
    expect(err.code).toBe('SECRET_NOT_ALLOWED');
    expect(await page.inputValue('#pw')).toBe('');
    expect(`${err.message}`).not.toContain('other-secret-value');
  });

  it('the per-request secrets map wins over the environment', async () => {
    delete process.env.SITE_PASSWORD;
    ops.secrets = { SITE_PASSWORD: 'from-request-map' };
    generateText.mockResolvedValueOnce(reply({ elements: [passwordBox], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }));
    await ops.executeTask(task([{ name: 'fill', prompt: 'fill the password field with {{secret:SITE_PASSWORD}}' }]));
    expect(await page.inputValue('#pw')).toBe('from-request-map');
  });
});
