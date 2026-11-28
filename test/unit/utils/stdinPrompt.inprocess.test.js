/**
 * readPromptFromStdin decision logic in-process: which fd 0 kinds count as
 * piped input, TTY short-circuit, idle window and its one-time restart
 * after a stalled loop. fd 0 is faked via fs.fstatSync and process.stdin
 * is swapped for a PassThrough; the subprocess suite covers real pipes.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { readPromptFromStdin, STDIN_IDLE_MS } from '../../../src/utils/stdinPrompt.js';

const S_IFIFO = 0o010000;
const S_IFCHR = 0o020000;

const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin');

function fakeStat({ file = false, fifo = false, socket = false, mode = 0 } = {}) {
  return { isFile: () => file, isFIFO: () => fifo, isSocket: () => socket, mode };
}

function useStdin(stat, { isTTY = false } = {}) {
  vi.spyOn(fs, 'fstatSync').mockImplementation((fd) => {
    expect(fd).toBe(0);
    return stat;
  });
  const stream = new PassThrough();
  if (isTTY) stream.isTTY = true;
  Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, get: () => stream });
  return stream;
}

function busyWait(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* stall the loop */ }
}

afterEach(() => {
  Object.defineProperty(process, 'stdin', realStdin);
  vi.restoreAllMocks();
});

describe('readPromptFromStdin (in-process)', () => {
  it('returns empty for a TTY without reading', async () => {
    const stdin = useStdin(fakeStat({ mode: S_IFCHR }), { isTTY: true });
    const read = vi.spyOn(stdin, 'read');
    expect(await readPromptFromStdin()).toBe('');
    expect(read).not.toHaveBeenCalled();
  });

  it('returns empty when fd 0 is neither a file nor a pipe', async () => {
    useStdin(fakeStat({ mode: S_IFCHR }));
    expect(await readPromptFromStdin()).toBe('');
  });

  it('returns empty for a TTY even if fstat says pipe', async () => {
    useStdin(fakeStat({ fifo: true }), { isTTY: true });
    expect(await readPromptFromStdin()).toBe('');
  });

  it('reads a regular file immediately, joining chunks and trimming', async () => {
    const stdin = useStdin(fakeStat({ file: true }));
    stdin.write('  url: http://x\n');
    stdin.write('extract title\n\n');
    stdin.end();
    expect(await readPromptFromStdin()).toBe('url: http://x\nextract title');
  });

  it('reads a FIFO', async () => {
    const stdin = useStdin(fakeStat({ fifo: true }));
    stdin.end('prompt from fifo\n');
    expect(await readPromptFromStdin()).toBe('prompt from fifo');
  });

  it('reads a socket', async () => {
    const stdin = useStdin(fakeStat({ socket: true }));
    stdin.end('prompt from socket');
    expect(await readPromptFromStdin()).toBe('prompt from socket');
  });

  it('reads a pipe identified only by S_IFIFO mode bits (Windows)', async () => {
    const stdin = useStdin(fakeStat({ mode: S_IFIFO }));
    stdin.end('win pipe');
    expect(await readPromptFromStdin()).toBe('win pipe');
  });

  it('returns empty for an already-ended empty pipe', async () => {
    const stdin = useStdin(fakeStat({ fifo: true }));
    stdin.end();
    expect(await readPromptFromStdin()).toBe('');
  });

  it('gives up on a silent pipe after the idle window', async () => {
    useStdin(fakeStat({ fifo: true }));
    const started = Date.now();
    expect(await readPromptFromStdin()).toBe('');
    expect(Date.now() - started).toBeGreaterThanOrEqual(STDIN_IDLE_MS - 5);
  });

  it('restarts the idle window once when the loop stalled past it', async () => {
    const stdin = useStdin(fakeStat({ fifo: true }));
    const pending = readPromptFromStdin();
    busyWait(STDIN_IDLE_MS * 3);
    // Arrives after the first window has expired, inside the restarted one.
    setTimeout(() => stdin.end('late prompt'), STDIN_IDLE_MS / 2);
    expect(await pending).toBe('late prompt');
  });
});
