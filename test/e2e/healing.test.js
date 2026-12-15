import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { startFromCassette } from './helpers/vcr.js';
import { startStaticServer } from '../helpers/staticServer.js';
import logger from '../../src/utils/logger.js';
import { expectExitOk } from '../helpers/expectExitOk.js';

const CWD = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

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

const TEST_ENV = {
  BROWSER_HEADLESS: 'true',
  BROWSER_SLOWMO: '0',
  BROWSER_TIMEOUT: '5000',
  LOG_LEVEL: 'info',
  OPENAI_API_KEY: 'test-key',
  XRR_MODE: 'passthrough',
};

describe('E2E — Self-Healing', () => {
  let web, ai;
  let testTmpDir, augmentationsFile, learningsFile;

  beforeAll(async () => {
    web = await startStaticServer();
  }, 15000);

  afterAll(async () => {
    await web.close();
  });

  beforeEach(async () => {
    testTmpDir = path.join(os.tmpdir(), `ibr-e2e-heal-${Date.now()}`);
    augmentationsFile = path.join(testTmpDir, 'augmentations.json');
    learningsFile = path.join(testTmpDir, 'learnings.json');
    await fs.mkdir(testTmpDir, { recursive: true });
    web.requests.length = 0;
  });

  it('should trigger Heal Mode and use learnings for intuition', async () => {
    // Sequence:
    // 1. Site A: Parse, Click Fail, Heal, Click Success
    // 2. Site B: Parse, Click Fail, Heal (guided by A), Click Success
    ai = await startFromCassette('healing-intuition-test', { SERVER_URL: web.baseUrl });

    const env = { 
      ...TEST_ENV, 
      IBR_AUGMENTATIONS_FILE: augmentationsFile,
      IBR_LEARNINGS_FILE: learningsFile,
      OPENAI_BASE_URL: ai.baseUrl,
    };

    // --- Site A ---
    const resultA = await runIbr([`url: ${web.baseUrl}/paywall-a.html\ninstructions:\n - click #target`], env);
    const combinedA = resultA.stdout + resultA.stderr;
    expect(combinedA).toContain('HealingService: initiating Heal Mode');
    expect(combinedA).toContain('HealingService: found successful fix');
    // Dynamic in-browser bypass: after the fix is verified live, the original
    // action is retried against the healed page and succeeds.
    expect(combinedA).toContain('Retrying action after successful heal');
    expectExitOk(resultA);

    // Verify learning was saved
    const learnings = JSON.parse(await fs.readFile(learningsFile, 'utf8'));
    expect(Object.keys(learnings).length).toBe(1);

    // The healed rule is persisted into the augmentations store for reuse
    // on future runs (upsertRule), distinct from the learnings index.
    const augAfterA = JSON.parse(await fs.readFile(augmentationsFile, 'utf8'));
    expect(Array.isArray(augAfterA.rules)).toBe(true);
    expect(augAfterA.rules.some(r => r.id === 'auto-fix-paywall-a')).toBe(true);
    
    // --- Site B ---
    const resultB = await runIbr([`url: ${web.baseUrl}/paywall-b.html\ninstructions:\n - click #target`], env);
    const combinedB = resultB.stdout + resultB.stderr;
    expect(combinedB).toContain('HealingService: initiating Heal Mode');
    expect(combinedB).toContain('HealingService: found successful fix');
    expectExitOk(resultB);

    await ai.close();

    // Verify learningsFile has both (or updated)
    const finalLearnings = JSON.parse(await fs.readFile(learningsFile, 'utf8'));
    expect(Object.keys(finalLearnings).length).toBeGreaterThan(0);
  }, 120000);

  it('relocates a relabelled target on the same page and emits element.relocated', async () => {
    // Sequence: parse, action (stale descriptor "Field to search" matches
    // nothing), single re-ask with a fresh snapshot (returns "Field").
    ai = await startFromCassette('healing-relocate-relabelled', { SERVER_URL: web.baseUrl });

    const env = {
      ...TEST_ENV,
      IBR_AUGMENTATIONS_FILE: augmentationsFile,
      IBR_LEARNINGS_FILE: learningsFile,
      OPENAI_BASE_URL: ai.baseUrl,
      NDJSON_STREAM: 'true',
    };

    const result = await runIbr([`url: ${web.baseUrl}/relabelled-select.html\ninstructions:\n - click combobox "Field to search"`], env);
    await ai.close();

    expectExitOk(result);
    const events = result.stderr
      .split('\n')
      .filter(line => line.startsWith('{'))
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
    const relocated = events.filter(e => e.event === 'element.relocated');
    expect(relocated).toHaveLength(1);
    expect(relocated[0]).toMatchObject({
      from: JSON.stringify({ role: 'combobox', name: 'Field to search' }),
      to: JSON.stringify({ role: 'combobox', name: 'Field' }),
      via: 'reask',
    });
    expect(typeof relocated[0].step).toBe('number');
    // Nothing persisted: a relocation is not an augmentation rule.
    await expect(fs.readFile(augmentationsFile, 'utf8')).rejects.toThrow();
  }, 60000);

  const ndjson = (stderr) => stderr
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);

  /** Poll the fixture server for the outcome beacons a page sent before it closed. */
  async function expectOutcome(values) {
    const want = values.map((v) => `/outcome.html?v=${encodeURIComponent(v)}`);
    const seen = () => web.requests.filter((u) => u.startsWith('/outcome.html'));
    for (let i = 0; i < 40 && seen().length < want.length; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 300)); // let a wrong extra beacon arrive
    // Exactly these reports, nothing else.
    expect(seen()).toEqual(want);
  }

  const heal = (extra = {}) => ({
    ...TEST_ENV,
    IBR_AUGMENTATIONS_FILE: augmentationsFile,
    IBR_LEARNINGS_FILE: learningsFile,
    OPENAI_BASE_URL: ai.baseUrl,
    ...extra,
  });

  it('fails with ELEMENT_NOT_FOUND when the model reports not_found and nothing heals it', async () => {
    ai = await startFromCassette('healing-not-found-fails', { SERVER_URL: web.baseUrl });
    const result = await runIbr([`url: ${web.baseUrl}/continue-only.html\ninstructions:\n - click the Submit button`], heal());
    await ai.close();

    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('ELEMENT_NOT_FOUND');
    expect(result.stdout + result.stderr).toContain('HealingService: initiating Heal Mode');
    expect(web.requests.filter((u) => u.startsWith('/outcome.html'))).toEqual([]); // nothing was clicked
  }, 60000);

  it('re-asks after not_found and acts on the element the fresh snapshot offers', async () => {
    ai = await startFromCassette('healing-not-found-reask', { SERVER_URL: web.baseUrl });
    const result = await runIbr([`url: ${web.baseUrl}/continue-only.html\ninstructions:\n - click the Submit button`], heal({ NDJSON_STREAM: 'true' }));
    await ai.close();

    expectExitOk(result);
    const relocated = ndjson(result.stderr).filter(e => e.event === 'element.relocated');
    expect(relocated).toHaveLength(1);
    expect(relocated[0]).toMatchObject({ via: 'reask' });
    await expectOutcome(['continued']); // the page really got the click
  }, 60000);

  it('fills the visible input, never the inert hidden one sharing its label', async () => {
    ai = await startFromCassette('healing-inert-trap', { SERVER_URL: web.baseUrl });
    const result = await runIbr([`url: ${web.baseUrl}/inert-trap.html\ninstructions:\n - enter jad@example.com in the email field`], heal());
    await ai.close();

    expectExitOk(result);
    expect(result.stdout + result.stderr).toContain('narrowed to the one usable candidate');
    // The page's own report, exactly: the visible input got the text, and the
    // inert trap (first in the DOM) got nothing.
    await expectOutcome(['visible:jad@example.com']);
  }, 60000);

  it('fills behind an open modal dialog only after healing removed it', async () => {
    ai = await startFromCassette('healing-dialog-modal', { SERVER_URL: web.baseUrl });
    const result = await runIbr([`url: ${web.baseUrl}/dialog-modal.html\ninstructions:\n - enter jad@example.com in the email field`], heal());
    await ai.close();

    expectExitOk(result);
    expect(result.stdout + result.stderr).toContain('HealingService: found successful fix');
    // The field holds the text (not swallowed by the modal), reported once.
    await expectOutcome(['behind:jad@example.com']);
  }, 60000);

  it('picks the exact "Continue" button over "Continue with ..." substring matches', async () => {
    ai = await startFromCassette('healing-exact-name', { SERVER_URL: web.baseUrl });
    const result = await runIbr([`url: ${web.baseUrl}/continue-buttons.html\ninstructions:\n - click Continue`], heal());
    await ai.close();

    expectExitOk(result);
    expect(result.stdout + result.stderr).toContain('exact accessible name');
    // Exactly the "Continue" button was clicked (title 'plain'), no substring match.
    await expectOutcome(['plain']);
  }, 60000);

  it('waits for a non-numeric wait prompt as a condition, polling the page', async () => {
    ai = await startFromCassette('healing-wait-condition', { SERVER_URL: web.baseUrl });
    const result = await runIbr([`url: ${web.baseUrl}/delayed-results.html\ninstructions:\n - wait until the results heading appears`], heal({ IBR_WAIT_TIMEOUT_MS: '20000', IBR_WAIT_POLL_MS: '300' }));
    await ai.close();

    expectExitOk(result);
    expect(result.stdout + result.stderr).toContain('Waiting until');
    // A condition is judged with a yes/no verdict prompt.
    expect(ai.requests.filter((b) => b.includes('Condition: until the results heading appears'))).toHaveLength(2);
  }, 60000);

  it('fails with EXTRACT_EMPTY when a tool declares fields and the page yields none', async () => {
    const toolFile = path.join(testTmpDir, 'empty-fields.yaml');
    await fs.writeFile(toolFile, [
      'name: empty-fields',
      'description: extract that comes back empty',
      `url: "${web.baseUrl}/continue-only.html"`,
      'fields:',
      '  - title',
      '  - price',
      'instructions:',
      '  - extract the product title and price',
      '',
    ].join('\n'));
    ai = await startFromCassette('healing-extract-empty', { SERVER_URL: web.baseUrl });
    const result = await runIbr(['tool', toolFile], heal());
    await ai.close();

    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('EXTRACT_EMPTY');
    expect(result.stdout + result.stderr).toContain('HealingService: initiating Heal Mode');
  }, 60000);
});
