import { describe, it, expect, beforeEach } from 'vitest';
import {
  findSecretNames, hasSecretPlaceholder, resolveSecret, assertSecretsAvailable,
  substituteSecrets, redact, redactDeep, redactedJson, scrubError, clearSecretRegistry,
} from '../../../src/utils/secrets.js';

const VALUE = 'p@ss w0rd/&"<x>';

beforeEach(() => clearSecretRegistry());

describe('placeholders', () => {
  it('finds unique names', () => {
    expect(findSecretNames('a {{secret:A}} b {{secret:B_1}} {{secret:A}}')).toEqual(['A', 'B_1']);
    expect(findSecretNames('{{secret:1bad}} {{ secret:X }} {{param}}')).toEqual([]);
    expect(hasSecretPlaceholder('x {{secret:A}}')).toBe(true);
    expect(hasSecretPlaceholder('plain')).toBe(false);
  });
});

describe('resolveSecret', () => {
  it('reads env, request map wins', () => {
    expect(resolveSecret('PW', { env: { PW: 'env' } })).toBe('env');
    expect(resolveSecret('PW', { env: { PW: 'env' }, secrets: { PW: 'map' } })).toBe('map');
  });

  it('missing/empty: error names the placeholder, never a value', () => {
    for (const env of [{}, { PW: '' }]) {
      let err;
      try { resolveSecret('PW', { env }); } catch (e) { err = e; }
      expect(err.code).toBe('SECRET_MISSING');
      expect(err.message).toContain('{{secret:PW}}');
    }
  });

  it('assertSecretsAvailable fails fast on the first unset name', () => {
    expect(() => assertSecretsAvailable('x {{secret:NOPE}}', { env: {} })).toThrow(/\{\{secret:NOPE\}\}/);
    expect(assertSecretsAvailable('no placeholders', { env: {} })).toEqual([]);
  });
});

describe('substituteSecrets', () => {
  it('replaces only allowed names', () => {
    const env = { A: 'aaa', OPENAI_API_KEY: 'sk-live' };
    expect(substituteSecrets('x-{{secret:A}}-y', { allowed: new Set(['A']), env })).toBe('x-aaa-y');
    let err;
    try { substituteSecrets('{{secret:OPENAI_API_KEY}}', { allowed: new Set(['A']), env }); } catch (e) { err = e; }
    expect(err.code).toBe('SECRET_NOT_ALLOWED');
    expect(err.message).not.toContain('sk-live');
  });

  it('passes plain text through untouched', () => {
    expect(substituteSecrets('hello', { allowed: new Set() })).toBe('hello');
    expect(substituteSecrets(undefined, { allowed: new Set() })).toBeUndefined();
  });
});

describe('redaction', () => {
  beforeEach(() => resolveSecret('PW', { env: { PW: VALUE } }));

  it('swaps the value and its JSON / URL / HTML encodings for the placeholder', () => {
    const forms = [VALUE, JSON.stringify(VALUE).slice(1, -1), encodeURIComponent(VALUE), VALUE.replace(/ /g, '+')];
    for (const f of forms) expect(redact(`a ${f} b`)).toBe('a {{secret:PW}} b');
    expect(redact('&lt;x&gt;')).toBe('&lt;x&gt;'); // partial fragments are not secrets
  });

  it('redactDeep copies, never mutates, and scrubs keys + nested values', () => {
    const input = { [VALUE]: [VALUE, { n: `v=${VALUE}` }], ok: 1 };
    const out = redactDeep(input);
    expect(JSON.stringify(out)).not.toContain(VALUE);
    expect(JSON.stringify(out)).toContain('{{secret:PW}}');
    expect(Object.keys(input)[0]).toBe(VALUE);
  });

  it('redactedJson and scrubError', () => {
    expect(redactedJson({ a: VALUE })).not.toContain(JSON.stringify(VALUE).slice(1, -1));
    const e = scrubError(new Error(`locator.fill: fill("${VALUE}")`));
    expect(e.message).not.toContain(VALUE);
    expect(e.stack).not.toContain(VALUE);
  });

  it('no registered secret: strings pass through by reference', () => {
    clearSecretRegistry();
    const o = { a: 'x' };
    expect(redactDeep(o)).toBe(o);
    expect(redact('x')).toBe('x');
  });
});
