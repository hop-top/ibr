import { describe, it, expect } from 'vitest';
import os from 'os';
import path from 'path';
import { tmpPath } from '../../src/utils/tmpPath.js';

describe('tmpPath', () => {
  it('joins name onto os.tmpdir() with the platform separator', () => {
    expect(tmpPath('ibr-x.png')).toBe(path.join(os.tmpdir(), 'ibr-x.png'));
    expect(path.isAbsolute(tmpPath('a.png'))).toBe(true);
  });
});
