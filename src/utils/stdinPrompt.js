import fs from 'node:fs';

// How long a piped stdin may stay silent before ibr prints a stderr hint.
// Informational only: the read is never abandoned (a writer may be slow;
// only EOF ends it).
export const STDIN_HINT_MS = 1000;

// POSIX and MSVC value. fs.constants omits it on Windows, and Stats#isFIFO()
// is hard-wired to false there although libuv reports named pipes with it.
const S_IFIFO = fs.constants.S_IFIFO ?? 0o010000;

function isPipe(stat) {
  return stat.isFIFO() || stat.isSocket() || (stat.mode & fs.constants.S_IFMT) === S_IFIFO;
}

/**
 * Read the prompt from piped stdin; '' when stdin is a TTY, absent, or a
 * pipe, FIFO or socket that never delivers data. Pipes are read to EOF with
 * no idle timer; a hint goes to stderr while nothing has arrived.
 *
 * @returns {Promise<string>}
 */
export async function readPromptFromStdin() {
  const stat = fs.fstatSync(0);
  const hasPipedInput = stat.isFile() || isPipe(stat);

  if (process.stdin.isTTY || !hasPipedInput) {
    return '';
  }

  const hint = stat.isFile() ? null : setTimeout(() => {
    process.stderr.write('ibr: reading prompt from stdin; close stdin (Ctrl-D) or pass a prompt argument\n');
  }, STDIN_HINT_MS);
  hint?.unref();

  const chunks = [];
  try {
    for await (const chunk of process.stdin) {
      if (hint) clearTimeout(hint);
      chunks.push(chunk);
    }
  } finally {
    if (hint) clearTimeout(hint);
  }

  return Buffer.concat(chunks).toString('utf8').trim();
}
