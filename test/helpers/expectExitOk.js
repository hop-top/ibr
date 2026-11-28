import { expect } from 'vitest';

const TAIL_LINES = 40;

function tail(text, n = TAIL_LINES) {
  // eslint-disable-next-line no-control-regex
  const plain = String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  return plain.split('\n').slice(-n).join('\n');
}

/**
 * Assert a spawned ibr exited 0; on failure, the message carries the
 * tail of stderr (and stdout) so CI logs show why it failed.
 *
 * @param {{ code: number|null, stdout?: string, stderr?: string }} result
 */
export function expectExitOk(result) {
  const message = [
    `ibr exited ${result.code}`,
    `--- stderr (last ${TAIL_LINES} lines) ---`,
    tail(result.stderr) || '(empty)',
    `--- stdout (last ${TAIL_LINES} lines) ---`,
    tail(result.stdout) || '(empty)',
  ].join('\n');
  expect(result.code, message).toBe(0);
}
