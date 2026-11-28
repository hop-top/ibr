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

// Well past STDIN_IDLE_MS.
const STALL_MS = 250;

const MODULE_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/utils/stdinPrompt.js'),
).href;

function runReader({ input, endStdin = true, blockMs = 0, stdinFile }) {
  const script = `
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
      else resolveRun(JSON.parse(stdout));
    });
    if (stdinFile) return;
    if (input !== undefined) proc.stdin.write(input);
    if (endStdin) proc.stdin.end();
  });
}

describe('readPromptFromStdin', () => {
  it('reads a piped prompt', async () => {
    expect(await runReader({ input: 'url: http://x\n' })).toBe('url: http://x');
  });

  it('reads a buffered prompt even when the event loop stalls past the idle window', async () => {
    expect(await runReader({ input: 'url: http://x\n', blockMs: STALL_MS })).toBe('url: http://x');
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

  it('returns empty for a silent pipe that is never written or closed', async () => {
    const started = Date.now();
    expect(await runReader({ endStdin: false })).toBe('');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
