/**
 * readPromptFromStdin runs in a child process so fd 0 is a real pipe.
 *
 * The child arms the reader, then blocks its event loop past the idle
 * window, standing in for a process starved of CPU on a loaded machine.
 * The prompt is already buffered in the pipe by then, so it must still be
 * read rather than lost to the idle timer.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, dirname, join } from 'node:path';
import { describe, it, expect } from 'vitest';

// Well past any short idle window.
const STALL_MS = 250;
const STDIN_HINT_MS = 1000; // mirrors src/utils/stdinPrompt.js

const MODULE_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/utils/stdinPrompt.js'),
).href;

// Emulates Node on Windows: libuv's fstat reports a named pipe as mode
// S_IFIFO and nothing else, while Stats#isFIFO() and #isSocket() are
// hard-wired to false there.
const EMULATE_WIN32_STATS = `
  const { default: fs } = await import('node:fs');
  const realFstatSync = fs.fstatSync;
  fs.Stats.prototype.isFIFO = () => false;
  fs.Stats.prototype.isSocket = () => false;
  fs.fstatSync = (fd, ...rest) => {
    const stat = realFstatSync(fd, ...rest);
    if (fd !== 0 || stat.isFile() || stat.isCharacterDevice()) return stat;
    return Object.assign(Object.create(fs.Stats.prototype), stat, { mode: 0o010000 });
  };
`;

// Emulates a Windows synchronous pipe, whose read libuv starts on a
// thread-pool work item: data reaches the loop a few ms after readStart,
// not in the next poll phase.
const EMULATE_DEFERRED_READ_START = `
  const handle = process.stdin._handle;
  const realReadStart = handle.readStart;
  handle.readStart = function readStart() {
    setTimeout(() => realReadStart.call(handle), 10);
    return 0;
  };
`;

function runReader({
  input, endStdin = true, blockMs = 0, stdinFile, win32Stats = false, deferredReadStart = false,
  writeAfterMs = 0, closeAfterMs = null, withStderr = false,
}) {
  const script = `
    ${win32Stats ? EMULATE_WIN32_STATS : ''}
    ${deferredReadStart ? EMULATE_DEFERRED_READ_START : ''}
    const { readPromptFromStdin } = await import(${JSON.stringify(MODULE_URL)});
    const pending = readPromptFromStdin();
    const until = Date.now() + ${blockMs};
    while (Date.now() < until) { /* starve the loop */ }
    process.stdout.write(JSON.stringify(await pending));
    process.exit(0);
  `;
  return new Promise((resolveRun, reject) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: [stdinFile ? fs.openSync(stdinFile, 'r') : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(`reader exited ${code}: ${stderr}`));
      else resolveRun(withStderr ? { prompt: JSON.parse(stdout), stderr } : JSON.parse(stdout));
    });
    if (stdinFile) return;
    const feed = () => {
      if (input !== undefined) proc.stdin.write(input);
      if (endStdin) proc.stdin.end();
    };
    if (writeAfterMs > 0) setTimeout(feed, writeAfterMs);
    else feed();
    if (closeAfterMs !== null) setTimeout(() => proc.stdin.end(), closeAfterMs);
  });
}

describe('readPromptFromStdin', () => {
  it('reads a piped prompt', async () => {
    expect(await runReader({ input: 'url: http://x\n' })).toBe('url: http://x');
  });

  it('reads a buffered prompt even when the event loop stalls past the idle window', async () => {
    expect(await runReader({ input: 'url: http://x\n', blockMs: STALL_MS })).toBe('url: http://x');
  });

  it('reads a piped prompt when Stats#isFIFO() reports false (Windows)', async () => {
    expect(await runReader({ input: 'url: http://x\n', win32Stats: true })).toBe('url: http://x');
  });

  it('waits for a silent pipe closed without data (Windows stats) and returns empty', async () => {
    expect(await runReader({ closeAfterMs: 150, win32Stats: true })).toBe('');
  });

  it('reads a buffered prompt after a stall when the read starts asynchronously (Windows)', async () => {
    expect(await runReader({
      input: 'url: http://x\n', blockMs: STALL_MS, win32Stats: true, deferredReadStart: true,
    })).toBe('url: http://x');
  });

  it('reads a prompt redirected from a file even when the event loop stalls', async () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'ibr-stdin-'));
    const file = join(dir, 'prompt.txt');
    fs.writeFileSync(file, 'url: http://x\n');
    try {
      expect(await runReader({ stdinFile: file, blockMs: STALL_MS })).toBe('url: http://x');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([300, 1000])('reads a prompt written %i ms after the reader started', async (delay) => {
    expect(await runReader({ input: 'url: http://x\n', writeAfterMs: delay })).toBe('url: http://x');
  });

  it('returns empty when a silent pipe is closed without data', async () => {
    expect(await runReader({ closeAfterMs: 300 })).toBe('');
  });

  it('hints on stderr while a silent pipe stays open, then still reads the prompt', async () => {
    const out = await runReader({
      input: 'url: http://x\n', writeAfterMs: STDIN_HINT_MS + 700, withStderr: true,
    });
    expect(out.prompt).toBe('url: http://x');
    expect(out.stderr).toMatch(/reading prompt from stdin/);
  });

  it('prints no hint when data arrives promptly', async () => {
    const out = await runReader({ input: 'url: http://x\n', withStderr: true });
    expect(out.stderr).toBe('');
  });
});
