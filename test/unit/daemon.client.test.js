/**
 * Daemon client: request extras (secrets / head) and --head-json handling.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requestExtras, sendCommand } from '../../src/daemon.js';

describe('requestExtras', () => {
  afterEach(() => {
    delete process.env.IBR_SECRET_SITE_PASSWORD;
    delete process.env.OPENAI_API_KEY_COPY;
  });

  it('forwards IBR_SECRET_<NAME> for each placeholder in the prompt, nothing else', () => {
    process.env.IBR_SECRET_SITE_PASSWORD = 'forwarded-value';
    process.env.OTHER_PW = 'not-prefixed';
    const extras = requestExtras('fill {{secret:SITE_PASSWORD}} and {{secret:OTHER_PW}} and {{secret:UNSET_ONE}}', {});
    expect(extras).toEqual({ secrets: { SITE_PASSWORD: 'forwarded-value' } });
    delete process.env.OTHER_PW;
  });

  it('adds head when requested, no secrets key when none apply', () => {
    expect(requestExtras('plain prompt', { head: true })).toEqual({ head: true });
    expect(requestExtras('plain prompt', { headPath: '/tmp/x' })).toEqual({ head: true });
    expect(requestExtras('plain prompt', {})).toEqual({});
  });
});

describe('sendCommand --head-json', () => {
  let server;
  let port;
  let lastBody;
  let tmp;
  const RESULT = { extracts: [[{ a: 1 }]], head: { title: 'T', meta: [], link: [], jsonld: [] } };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-daemon-client-'));
    server = http.createServer((req, res) => {
      let b = '';
      req.on('data', c => { b += c; });
      req.on('end', () => {
        lastBody = JSON.parse(b);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(JSON.stringify(RESULT));
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });

  afterAll(async () => {
    await new Promise(r => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function run(opts) {
    const out = [];
    const err = [];
    let code;
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((c) => { out.push(String(c)); return true; });
    const ewrite = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { err.push(String(c)); return true; });
    const exit = vi.spyOn(process, 'exit').mockImplementation((c) => { code = c; throw Object.assign(new Error('exit'), { exitCode: c }); });
    try {
      await sendCommand('url: x', port, 'tok', 0, opts).catch(e => { if (e.message !== 'exit') throw e; });
    } finally {
      write.mockRestore();
      ewrite.mockRestore();
      exit.mockRestore();
    }
    return { stdout: out.join(''), stderr: err.join(''), code };
  }

  it('<path>: writes the head document, stdout keeps the full result, request asks for head', async () => {
    const file = path.join(tmp, 'sub', 'head.json');
    const { stdout, stderr, code } = await run({ headPath: file });
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(lastBody.head).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(RESULT.head);
    expect(JSON.parse(stdout)).toEqual(RESULT);
  });

  it('"-": stdout is exactly the head document, same as the non-daemon CLI', async () => {
    const { stdout, stderr, code } = await run({ headPath: '-' });
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual(RESULT.head);
  });

  it('no head option: full result, no head requested', async () => {
    const { stdout, code } = await run({});
    expect(code).toBe(0);
    expect(lastBody.head).toBeUndefined();
    expect(JSON.parse(stdout)).toEqual(RESULT);
  });
});
