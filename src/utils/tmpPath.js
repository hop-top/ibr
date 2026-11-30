import os from 'os';
import path from 'path';

/** Absolute path for a scratch file in the OS temp dir (no hardcoded /tmp). */
export function tmpPath(name) {
  return path.join(os.tmpdir(), name);
}
