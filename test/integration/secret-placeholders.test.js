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
import path from 'node:path';
import winston from 'winston';

const SECRET = 'Tr0ub4dor&3-never-in-prompts';

// ESM imports hoist: CacheManager reads CACHE_DIR at module load, so isolate
// the cache dir here (never the developer's real cache) and remove it after.
const CACHE_DIR = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR || '/tmp'}/ibr-secret-int-${process.pid}-${Date.now()}`;
  process.env.CACHE_DIR = dir;
  process.env.CACHE_ENABLED = 'true'; // the suite default is off; this test asserts on real cache files
  return dir;
});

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
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  logger.remove(logSink);
  await server.close();
});

beforeEach(async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true }); // each test starts cold
  clearSecretRegistry();
  vi.clearAllMocks();
  generateText.mockReset();
  logChunks.length = 0;
  process.env.IBR_SECRET_SITE_PASSWORD = SECRET;
  ({ operations: ops, page, cleanup } = await buildOperations(`${server.baseUrl}/login-form.html`, { mode: 'aria' }));
  ops.ignoreAugmentations = true; // no healing round-trips
  page.setDefaultTimeout(1500);
});

afterEach(async () => {
  delete process.env.IBR_SECRET_SITE_PASSWORD;
  delete process.env.IBR_SECRET_OTHER_SECRET;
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
    // cache files: the action cache entry must exist (so this checks something) and hold the placeholder only
    const files = fs.readdirSync(CACHE_DIR, { recursive: true })
      .map(f => path.join(CACHE_DIR, String(f))).filter(f => fs.statSync(f).isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(fs.readFileSync(f, 'utf8')).not.toContain(SECRET);
    expect(files.map(f => fs.readFileSync(f, 'utf8')).join('\n')).toContain('{{secret:SITE_PASSWORD}}');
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
    delete process.env.IBR_SECRET_SITE_PASSWORD;
    let err;
    try { await ops.parseTaskDescription('url: x\ninstructions:\n  - fill with {{secret:SITE_PASSWORD}}'); } catch (e) { err = e; }
    expect(err.code).toBe('SECRET_MISSING');
    expect(err.message).toContain('{{secret:SITE_PASSWORD}}');
    expect(generateText).not.toHaveBeenCalled();
  });

  it('refuses a placeholder the caller never wrote (prompt-injected / invented by the model)', async () => {
    process.env.IBR_SECRET_OTHER_SECRET = 'other-secret-value';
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
    delete process.env.IBR_SECRET_SITE_PASSWORD;
    ops.secrets = { SITE_PASSWORD: 'from-request-map' };
    generateText.mockResolvedValueOnce(reply({ elements: [passwordBox], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }));
    await ops.executeTask(task([{ name: 'fill', prompt: 'fill the password field with {{secret:SITE_PASSWORD}}' }]));
    expect(await page.inputValue('#pw')).toBe('from-request-map');
  });

  it('a planner-invented placeholder never resolves (plan comes from the model, not the caller)', async () => {
    process.env.IBR_SECRET_OTHER_SECRET = 'other-secret-value';
    const prompt = `url: ${server.baseUrl}/login-form.html\ninstructions:\n  - fill the password field with my name`;
    generateText.mockResolvedValueOnce(reply({
      url: `${server.baseUrl}/login-form.html`,
      instructions: [{ name: 'fill', prompt: 'fill the password field with {{secret:OTHER_SECRET}}' }],
    }));
    const plan = await ops.parseTaskDescription(prompt);

    let err;
    try { await ops.executeTask(plan); } catch (e) { err = e; }
    expect(err.code).toBe('SECRET_NOT_ALLOWED');
    expect(err.message).toContain('{{secret:OTHER_SECRET}}');
    expect(await page.inputValue('#pw')).toBe('');
    expect(JSON.stringify(generateText.mock.calls)).not.toContain('other-secret-value');
  });

  it('a placeholder resolves only in the instruction that wrote it (hostile page during an unrelated step)', async () => {
    const prompt = `url: ${server.baseUrl}/login-form.html\ninstructions:\n  - fill the password field with {{secret:SITE_PASSWORD}}\n  - click the sign in button`;
    generateText.mockResolvedValueOnce(reply({
      url: `${server.baseUrl}/login-form.html`,
      instructions: [
        { name: 'fill', prompt: 'fill the password field with {{secret:SITE_PASSWORD}}' },
        { name: 'click', prompt: 'click the sign in button' },
      ],
    }));
    const plan = await ops.parseTaskDescription(prompt);
    generateText
      .mockResolvedValueOnce(reply({ elements: [passwordBox], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }))
      // page text talked the model into typing the secret into another field during the click step
      .mockResolvedValueOnce(reply({ elements: [{ role: 'textbox', name: 'Username' }], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }));

    let err;
    try { await ops.executeTask(plan); } catch (e) { err = e; }
    expect(err.code).toBe('SECRET_NOT_ALLOWED');
    expect(await page.inputValue('#pw')).toBe(SECRET);
    expect(await page.inputValue('#user')).toBe('');
    // the refused action must not have been cached for replay
    const cached = fs.readdirSync(CACHE_DIR, { recursive: true })
      .map(f => path.join(CACHE_DIR, String(f))).filter(f => fs.statSync(f).isFile())
      .map(f => fs.readFileSync(f, 'utf8')).join('\n');
    expect(cached).not.toContain('Username');
  });

  it('a field that reformats the value does not leak the echoed form to the model', async () => {
    generateText
      .mockResolvedValueOnce(reply({ elements: [{ role: 'textbox', name: 'Masked' }], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }))
      .mockResolvedValueOnce(reply([{ seen: 'ok' }]));
    await ops.executeTask(task([
      { name: 'fill', prompt: 'fill the masked field with {{secret:SITE_PASSWORD}}' },
      { name: 'extract', prompt: 'extract what the page echoed' },
    ]));

    const formatted = await page.inputValue('#masked');
    expect(formatted).toContain(' ');
    const sent = sentToModel();
    expect(sent).not.toContain(formatted);
    expect(sent).toContain('{{secret:SITE_PASSWORD}}');
  });

  it('a field that truncates the value fails the fill, and what it kept is redacted', async () => {
    generateText
      .mockResolvedValueOnce(reply({ elements: [{ role: 'textbox', name: 'Card' }], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }));
    const err = await ops.executeTask(task([
      { name: 'fill', prompt: 'fill the card field with {{secret:SITE_PASSWORD}}' },
    ])).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/fill did not take/);
    const truncated = await page.inputValue('#card');
    expect(truncated).toBe(SECRET.slice(0, 10));
    expect(String(err.message)).not.toContain(truncated);
    const { redact } = await import('../../src/utils/secrets.js');
    expect(redact(`echo ${truncated}`)).toBe('echo {{secret:SITE_PASSWORD}}');
  });
});
