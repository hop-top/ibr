/**
 * `--head-json <path|->`: raw head metadata of the loaded page, alongside the
 * normal extraction, from the page the browser already has (no second fetch).
 */
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';
import { tmpdir } from 'os';
import { mkdtemp, rm, readFile } from 'fs/promises';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startFakeAIServerE2E } from '../helpers/fakeAIServerE2E.js';
import { startStaticServer } from '../helpers/staticServer.js';
import { expectExitOk } from '../helpers/expectExitOk.js';

const CWD = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function runIbr(args, env, stdinData) {
  return new Promise((done) => {
    const proc = spawn('node', ['src/index.js', ...args], {
      env: { ...process.env, ...env },
      cwd: CWD,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('close', code => done({ code, stdout, stderr }));
    proc.stdin.write(stdinData);
    proc.stdin.end();
  });
}

const BASE_ENV = {
  BROWSER_HEADLESS: 'true',
  BROWSER_SLOWMO: '0',
  BROWSER_TIMEOUT: '5000',
  INSTRUCTION_EXECUTION_DELAY_MS: '0',
  INSTRUCTION_EXECUTION_JITTER_MS: '0',
  PAGE_LOADING_DELAY_MS: '0',
  LOG_LEVEL: 'error',
};

describe('cli --head-json', () => {
  let web;
  let tmp;
  let env;
  let prompt;
  let ai;

  const startAi = async () => {
    await ai?.close();
    ai = await startFakeAIServerE2E([
      JSON.stringify({ url: `${web.baseUrl}/head-metadata.html`, instructions: [{ name: 'extract', prompt: 'get the heading' }] }),
      JSON.stringify([{ h: 'Head metadata fixture' }]),
    ]);
    env = { ...BASE_ENV, OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: ai.baseUrl, CACHE_DIR: tmp };
  };

  beforeAll(async () => {
    web = await startStaticServer();
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-head-'));
    prompt = `url: ${web.baseUrl}/head-metadata.html\ninstructions:\n  - get the heading\n`;
  }, 15000);

  afterAll(async () => {
    await ai?.close();
    await web?.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it('writes the head document to <path>', async () => {
    await startAi();
    const out = resolve(tmp, 'sub', 'head.json');
    const r = await runIbr(['--mode', 'dom', '--head-json', out], env, prompt);
    expectExitOk(r);
    const head = JSON.parse(await readFile(out, 'utf8'));
    expect(head.link).toContainEqual({ rel: 'canonical', href: 'https://example.com/posts/1' });
    expect(head.meta).toContainEqual({ name: 'author', content: 'Ada Lovelace' });
    expect(JSON.parse(head.jsonld[0].text)['@type']).toBe('Article');
  }, 60000);

  it('"-" leaves stdout as exactly the head JSON document', async () => {
    await startAi();
    const r = await runIbr(['--mode', 'dom', '--quiet', '--head-json', '-'], env, prompt);
    expectExitOk(r);
    const head = JSON.parse(r.stdout);
    expect(head.title).toBe('Head metadata fixture');
  }, 60000);

  it('without the flag no head is collected', async () => {
    await startAi();
    const r = await runIbr(['--mode', 'dom'], env, prompt);
    expectExitOk(r);
    expect(r.stdout + r.stderr).not.toContain('application/ld+json');
  }, 60000);

  it('missing value is a CONFIG_ERROR', async () => {
    await startAi();
    const r = await runIbr(['--head-json'], env, prompt);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('--head-json flag requires a path value');
  }, 30000);
});
