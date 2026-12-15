/**
 * Persisted stores redact only the entry being written (never rewrite the
 * whole file, never corrupt unrelated entries).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AugmentationEngine } from '../../src/services/AugmentationEngine.js';
import { resolveSecret, clearSecretRegistry } from '../../src/utils/secrets.js';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-aug-redact-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); clearSecretRegistry(); });

describe('AugmentationEngine persistence', () => {
  it('redacts the upserted rule, leaves unrelated stored rules byte-identical, file stays valid JSON', async () => {
    const file = path.join(dir, 'augmentations.json');
    const existing = { id: 'old', urlPattern: '*', note: 'selector #item-1234 stays' };
    fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [existing] }));
    const engine = new AugmentationEngine({ filePath: file });
    await engine.init();

    resolveSecret('PW', { env: { IBR_SECRET_PW: '1234' } });
    await engine.upsertRule({ id: 'new', urlPattern: '*', note: 'typed 1234 here' });

    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(stored.rules.find(r => r.id === 'old')).toEqual(existing);
    expect(stored.rules.find(r => r.id === 'new').note).toBe('typed {{secret:PW}} here');
  });
});
