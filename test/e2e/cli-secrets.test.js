/**
 * CLI: {{secret:NAME}} read from the environment, never sent to the model,
 * never printed.
 */
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';
import { tmpdir } from 'os';
import { mkdtemp, rm, readdir, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startFakeAIServerE2E } from '../helpers/fakeAIServerE2E.js';
import { startStaticServer } from '../helpers/staticServer.js';

const CWD = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SECRET = 'Cl1-s3cret/never&leaks';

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
};

describe('cli secret placeholders', () => {
  let web;
  let tmp;
  let prompt;

  beforeAll(async () => {
    web = await startStaticServer();
    tmp = await mkdtemp(resolve(tmpdir(), 'ibr-cli-secret-'));
    prompt = `url: ${web.baseUrl}/login-form.html\ninstructions:\n  - fill the password field with {{secret:SITE_PASSWORD}}\n  - extract the echoed text\n`;
  }, 15000);

  afterAll(async () => {
    await web?.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it('fills from env; model, stdout, stderr, output file and cache never hold the value', async () => {
    const ai = await startFakeAIServerE2E([
      JSON.stringify({ url: `${web.baseUrl}/login-form.html`, instructions: [
        { name: 'fill', prompt: 'fill the password field with {{secret:SITE_PASSWORD}}' },
        { name: 'extract', prompt: 'extract the echoed text' },
      ] }),
      JSON.stringify({ elements: [{ role: 'textbox', name: 'Password' }], type: 'fill', value: '{{secret:SITE_PASSWORD}}', outcome: 'found' }),
      JSON.stringify([{ echoed: SECRET }]),
    ]);
    const out = resolve(tmp, 'out.json');
    try {
      const r = await runIbr(['--mode', 'aria', '-o', out], {
        ...BASE_ENV,
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: ai.baseUrl,
        CACHE_DIR: tmp,
        IBR_SECRET_SITE_PASSWORD: SECRET,
      }, prompt);
      expect(r.code, r.stderr).toBe(0);

      const sent = ai.requests.join('\n');
      expect(sent).not.toContain(SECRET);
      expect(sent).toContain('{{secret:SITE_PASSWORD}}');

      for (const text of [r.stdout, r.stderr, await readFile(out, 'utf8')]) {
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain(encodeURIComponent(SECRET));
      }
      expect(JSON.parse(await readFile(out, 'utf8'))[0][0].echoed).toBe('{{secret:SITE_PASSWORD}}');

      for (const f of await readdir(tmp, { recursive: true })) {
        if (/\.json$/.test(String(f))) expect(await readFile(resolve(tmp, String(f)), 'utf8')).not.toContain(SECRET);
      }
    } finally {
      await ai.close();
    }
  }, 60000);

  it('missing IBR_SECRET_<NAME>: non-zero exit, names the placeholder, no browser launch, no model call', async () => {
    const ai = await startFakeAIServerE2E([]);
    // A bogus browser binary: if ibr launched a browser before checking secrets the
    // failure would be a browser error instead of SECRET_MISSING.
    const env = {
      ...BASE_ENV, OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: ai.baseUrl, CACHE_DIR: tmp,
      BROWSER_EXECUTABLE_PATH: '/nonexistent/browser', IBR_SECRET_SITE_PASSWORD: '',
    };
    try {
      const r = await runIbr(['--mode', 'aria'], env, prompt);
      expect(r.code).not.toBe(0);
      const out = r.stdout + r.stderr;
      expect(out).toContain('{{secret:SITE_PASSWORD}}');
      expect(out).toContain('SECRET_MISSING');
      expect(out).not.toMatch(/BROWSER_NOT_FOUND|launch/i);
      expect(out).not.toContain('AI_PROVIDER');
      expect(ai.requests).toHaveLength(0);
    } finally {
      await ai.close();
    }
  }, 60000);

  it('arbitrary env vars are not reachable: {{secret:OPENAI_API_KEY}} is SECRET_MISSING', async () => {
    const ai = await startFakeAIServerE2E([]);
    const p = `url: ${web.baseUrl}/login-form.html\ninstructions:\n  - fill the password field with {{secret:OPENAI_API_KEY}}\n`;
    try {
      const r = await runIbr(['--mode', 'aria'], {
        ...BASE_ENV, OPENAI_API_KEY: 'sk-test-key-never-readable', OPENAI_BASE_URL: ai.baseUrl, CACHE_DIR: tmp,
      }, p);
      expect(r.code).not.toBe(0);
      expect(r.stdout + r.stderr).toContain('SECRET_MISSING');
      expect(r.stdout + r.stderr).not.toContain('sk-test-key-never-readable');
      expect(ai.requests).toHaveLength(0);
    } finally {
      await ai.close();
    }
  }, 60000);

  it('--daemon: unset IBR_SECRET_<NAME> fails locally with the export hint, before any daemon starts', async () => {
    const stateFile = resolve(tmp, 'never-created-server.json');
    const res = await new Promise((done) => {
      const proc = spawn('node', ['src/index.js', '--daemon', prompt], {
        env: { ...process.env, ...BASE_ENV, IBR_STATE_FILE: stateFile, IBR_SECRET_SITE_PASSWORD: '' },
        cwd: CWD, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      proc.stdout.on('data', d => { out += d; });
      proc.stderr.on('data', d => { out += d; });
      proc.on('close', code => done({ code, out }));
    });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('SECRET_MISSING');
    expect(res.out).toContain('IBR_SECRET_SITE_PASSWORD');
    expect(existsSync(stateFile)).toBe(false);
  }, 60000);
});
