import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  createSecretScope, registerSecret,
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
    expect(resolveSecret('PW', { env: { IBR_SECRET_PW: 'env-value' } })).toBe('env-value');
    expect(resolveSecret('PW', { env: { IBR_SECRET_PW: 'env-value' }, secrets: { PW: 'map-value' } })).toBe('map-value');
  });

  it('reads ONLY IBR_SECRET_<NAME>: no arbitrary env var is reachable', () => {
    const env = { OPENAI_API_KEY: 'sk-live-aaaa', AWS_SECRET_ACCESS_KEY: 'aws-bbbb', PW: 'plain-name' };
    for (const name of ['OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'PW']) {
      let err;
      try { resolveSecret(name, { env }); } catch (e) { err = e; }
      expect(err.code).toBe('SECRET_MISSING');
      expect(err.message).not.toContain('sk-live-aaaa');
    }
  });

  it('daemon mode (useEnv: false) ignores the environment entirely', () => {
    const env = { IBR_SECRET_PW: 'env-value' };
    expect(() => resolveSecret('PW', { env, useEnv: false })).toThrow(/request "secrets" map/);
    expect(resolveSecret('PW', { env, useEnv: false, secrets: { PW: 'map-value' } })).toBe('map-value');
  });

  it('refuses values under 4 chars (SECRET_TOO_SHORT)', () => {
    let err;
    try { resolveSecret('PW', { env: { IBR_SECRET_PW: 'abc' } }); } catch (e) { err = e; }
    expect(err.code).toBe('SECRET_TOO_SHORT');
    expect(err.message).not.toContain('abc');
  });

  it('missing/empty: error names the placeholder, never a value', () => {
    for (const env of [{}, { IBR_SECRET_PW: '' }]) {
      let err;
      try { resolveSecret('PW', { env }); } catch (e) { err = e; }
      expect(err.code).toBe('SECRET_MISSING');
      expect(err.message).toContain('{{secret:PW}}');
    }
  });

  it('assertSecretsAvailable fails fast on the first unset name', () => {
    expect(() => assertSecretsAvailable('x {{secret:NOPE}}', { env: {} })).toThrow(/\{\{secret:NOPE\}\}.*IBR_SECRET_NOPE/);
    expect(assertSecretsAvailable('no placeholders', { env: {} })).toEqual([]);
  });
});

describe('substituteSecrets', () => {
  it('replaces only allowed names', () => {
    const env = { IBR_SECRET_A: 'aaaa', IBR_SECRET_OPENAI_API_KEY: 'sk-live' };
    expect(substituteSecrets('x-{{secret:A}}-y', { allowed: new Set(['A']), env })).toBe('x-aaaa-y');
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
  beforeEach(() => resolveSecret('PW', { env: { IBR_SECRET_PW: VALUE } }));

  it('swaps the value and its JSON / URL / HTML encodings for the placeholder', () => {
    const forms = [VALUE, JSON.stringify(VALUE).slice(1, -1), encodeURIComponent(VALUE), VALUE.replace(/ /g, '+')];
    for (const f of forms) expect(redact(`a ${f} b`)).toBe('a {{secret:PW}} b');
    expect(redact('&lt;x&gt;')).toBe('&lt;x&gt;'); // partial fragments are not secrets
  });

  it('covers form-encoding, strict RFC3986, lowercase hex, base64 and double-encoded JSON', () => {
    clearSecretRegistry();
    const v = 'p@ss word!"\\q(1)*';
    resolveSecret('PW', { env: { IBR_SECRET_PW: v } });
    const lower = (x) => x.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());
    const strict = encodeURIComponent(v).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const forms = [
      new URLSearchParams({ k: v }).toString().slice(2),
      strict, lower(strict), lower(encodeURIComponent(v)),
      Buffer.from(v).toString('base64'),
      JSON.stringify(JSON.stringify(v).slice(1, -1)).slice(1, -1),
    ];
    for (const f of forms) expect(redact(`x ${f} y`), f).toBe('x {{secret:PW}} y');
  });

  it('redactedJson stays valid JSON when the secret looks like data', () => {
    clearSecretRegistry();
    resolveSecret('N', { env: { IBR_SECRET_N: '1234' } });
    resolveSecret('T', { env: { IBR_SECRET_T: 'true' } });
    const out = redactedJson({ prompt: 12345, ok: true, s: 'a1234b', t: 'true' }, 2);
    expect(JSON.parse(out)).toEqual({ prompt: 12345, ok: true, s: 'a{{secret:N}}b', t: '{{secret:T}}' });
  });

  it('a scope releases its values: plaintext no longer retained, others untouched', () => {
    clearSecretRegistry();
    const a = createSecretScope();
    const b = createSecretScope();
    resolveSecret('A', { env: { IBR_SECRET_A: 'alpha-value' }, scope: a });
    resolveSecret('B', { env: { IBR_SECRET_B: 'bravo-value' }, scope: b });
    resolveSecret('A2', { env: { IBR_SECRET_A2: 'alpha-value' }, scope: b }); // same value, two holders
    expect(redact('alpha-value bravo-value')).toBe('{{secret:A}} {{secret:B}}');
    a.release();
    expect(redact('alpha-value')).toBe('{{secret:A}}'); // b still holds it
    b.release();
    expect(redact('alpha-value bravo-value')).toBe('alpha-value bravo-value');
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

  it('redactDeep keeps a "__proto__" key instead of dropping it', () => {
    const input = JSON.parse('{"__proto__":{"v":"p@ss w0rd/&\\"<x>"},"a":1}');
    const out = redactDeep(input);
    expect(Object.keys(out)).toContain('__proto__');
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toContain('{{secret:PW}}');
  });
});

describe('short values', () => {
  it('warns once per name for values of 4-5 chars', () => {
    clearSecretRegistry();
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      resolveSecret('SHORTY', { env: { IBR_SECRET_SHORTY: 'abcd' } });
      resolveSecret('SHORTY', { env: { IBR_SECRET_SHORTY: 'abcd' } });
      resolveSecret('LONGER', { env: { IBR_SECRET_LONGER: 'abcdef' } });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toContain('{{secret:SHORTY}}');
      expect(spy.mock.calls[0][0]).not.toContain('abcd ');
    } finally {
      spy.mockRestore();
    }
  });

  it('a scope can register a short readback (min 1) while the default still refuses it', () => {
    clearSecretRegistry();
    const scope = createSecretScope();
    scope.register('PW', 'abc');
    expect(redact('abc')).toBe('abc');
    scope.register('PW', 'abc', { min: 1 });
    expect(redact('typed abc')).toBe('typed {{secret:PW}}');
    scope.release();
    expect(redact('abc')).toBe('abc');
  });
});
