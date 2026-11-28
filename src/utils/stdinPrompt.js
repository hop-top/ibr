import { once } from 'node:events';
import fs from 'node:fs';

// How long a piped-but-silent stdin may stay quiet before ibr treats the
// invocation as having no prompt (instead of blocking forever).
export const STDIN_IDLE_MS = 50;

/**
 * Read the prompt from piped stdin; '' when stdin is a TTY, absent, or a
 * pipe that stays silent for STDIN_IDLE_MS.
 *
 * @returns {Promise<string>}
 */
export async function readPromptFromStdin() {
  const stat = fs.fstatSync(0);
  const hasPipedInput = stat.isFIFO() || stat.isFile() || stat.isSocket();

  if (process.stdin.isTTY || !hasPipedInput) {
    return '';
  }

  // A regular file never blocks; read it whatever the timing.
  // For a pipe, the idle verdict is deferred by one setImmediate: each loop
  // turn runs timers before polling I/O, so when the loop stalls past the
  // window (CPU contention), a bare timer would beat a prompt already
  // buffered in the pipe. The poll phase between them delivers it first.
  const stdinReady = stat.isFile() || await Promise.race([
    once(process.stdin, 'readable').then(() => true),
    once(process.stdin, 'end').then(() => true),
    new Promise((resolve) => setTimeout(() => setImmediate(() => resolve(false)), STDIN_IDLE_MS)),
  ]);

  if (!stdinReady) {
    return '';
  }

  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString('utf8').trim();
}
