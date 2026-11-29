/**
 * Per-LLM-call timeout (AI_CALL_TIMEOUT_MS): a hung model endpoint fails the
 * run with a machine-readable AI_TIMEOUT error instead of blocking.
 */
import { spawn } from 'child_process';
import http from 'node:http';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startStaticServer } from '../helpers/staticServer.js';

const CWD = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function startHangingAIServer() {
  const sockets = new Set();
  const server = http.createServer(() => { /* never respond */ });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  })));
}

function runIbr(args, env = {}) {
  return new Promise((resolve) => {
    const proc = spawn('node', ['src/index.js', ...args], {
      env: { ...process.env, ...env },
      cwd: CWD,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('close', code => resolve({ code, stdout, stderr }));
  });
}

describe('cli AI call timeout', () => {
  let web;
  beforeAll(async () => { web = await startStaticServer(); }, 15000);
  afterAll(async () => { await web.close(); });

  it('hung model endpoint + AI_CALL_TIMEOUT_MS=1000 exits 1 with AI_TIMEOUT', async () => {
    const ai = await startHangingAIServer();
    const started = Date.now();
    const result = await runIbr(
      [`go to ${web.baseUrl}/slow-page.html and extract dynamic content`],
      {
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: ai.baseUrl,
        BROWSER_HEADLESS: 'true',
        BROWSER_SLOWMO: '0',
        CACHE_ENABLED: 'false',
        LOG_LEVEL: 'error',
        AI_CALL_TIMEOUT_MS: '1000',
      },
    );
    ai.close();
    expect(result.code).toBe(1);
    const m = result.stderr.match(/\{"error":\{.*"code":"AI_TIMEOUT".*\}\}/s);
    expect(m).toBeTruthy();
    expect(JSON.parse(m[0]).error.code).toBe('AI_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(20000);
  }, 30000);
});
