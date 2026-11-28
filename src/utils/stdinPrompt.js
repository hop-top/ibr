import { once } from 'node:events';
import fs from 'node:fs';

// How long a piped-but-silent stdin may stay quiet before ibr treats the
// invocation as having no prompt (instead of blocking forever).
export const STDIN_IDLE_MS = 50;

// POSIX and MSVC value. fs.constants omits it on Windows, and Stats#isFIFO()
// is hard-wired to false there although libuv reports named pipes with it.
const S_IFIFO = fs.constants.S_IFIFO ?? 0o010000;

function isPipe(stat) {
  return stat.isFIFO() || stat.isSocket() || (stat.mode & fs.constants.S_IFMT) === S_IFIFO;
}

/**
 * Resolves false after STDIN_IDLE_MS of listening. The timer measures wall
 * time from arming, but the read only starts on a later tick (on Windows
 * synchronous pipes, on a thread-pool work item), so a loop stalled past the
 * window (CPU contention) would expire it before any data could arrive. A
 * timer that fires that late restarts the window once, from now.
 *
 * @returns {Promise<false>}
 */
function idleWindow() {
  return new Promise((resolve) => {
    const armedAt = Date.now();
    setTimeout(() => {
      const stalled = Date.now() - armedAt >= 2 * STDIN_IDLE_MS;
      if (stalled) setTimeout(() => resolve(false), STDIN_IDLE_MS);
      else resolve(false);
    }, STDIN_IDLE_MS);
  });
}

/**
 * Read the prompt from piped stdin; '' when stdin is a TTY, absent, or a
 * pipe that stays silent for STDIN_IDLE_MS.
 *
 * @returns {Promise<string>}
 */
export async function readPromptFromStdin() {
  const stat = fs.fstatSync(0);
  const hasPipedInput = stat.isFile() || isPipe(stat);

  if (process.stdin.isTTY || !hasPipedInput) {
    return '';
  }

  // A regular file never blocks; read it whatever the timing.
  const stdinReady = stat.isFile() || await Promise.race([
    once(process.stdin, 'readable').then(() => true),
    once(process.stdin, 'end').then(() => true),
    idleWindow(),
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
