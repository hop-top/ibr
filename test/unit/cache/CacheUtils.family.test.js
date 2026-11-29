import { describe, it, expect } from 'vitest';
import { inferUrlPattern, extractsMatch } from '../../../src/cache/CacheUtils.js';

describe('inferUrlPattern', () => {
  it.each([
    ['https://a.com/item/123', 'https://a.com/item/<num>'],
    ['https://a.com/item/456?x=1#f', 'https://a.com/item/<num>'],
    ['https://a.com/item/456/', 'https://a.com/item/<num>'],
    ['https://a.com/u/550e8400-e29b-41d4-a716-446655440000/p', 'https://a.com/u/<uuid>/p'],
    ['https://a.com/o/9f86d081884c7d659a2feaa0c55ad015', 'https://a.com/o/<id>'],
    ['https://a.com/o/01ARZ3NDEKTSV4RRFFQ69G5FAV', 'https://a.com/o/<id>'],
    ['https://a.com/o/ab12cd34ef56', 'https://a.com/o/<id>'],
    ['https://a.com/archive/2024-03-09', 'https://a.com/archive/<date>'],
    ['https://a.com/blog/2024', 'https://a.com/blog/<num>'],
    ['https://a.com/a/1/b/2', 'https://a.com/a/<num>/b/<num>'],
  ])('%s -> %s', (url, expected) => {
    expect(inferUrlPattern(url)).toBe(expected);
  });

  it.each([
    'https://a.com/blog/about',
    'https://a.com/category/shoes',
    'https://a.com/post/my-great-article-2024',
    'https://a.com/iphone-15-pro-max',
    'https://a.com/en/about',
    'https://a.com/fr-CA/shop',
    'https://a.com/v2/users',
    'https://a.com/',
    'https://a.com',
    'https://a.com/o/abcdefghijklm',
    'not a url',
  ])('no wildcard -> null: %s', (url) => {
    expect(inferUrlPattern(url)).toBeNull();
  });

  it('long token with digit+letter is an id; letters-only is not', () => {
    expect(inferUrlPattern('https://a.com/o/123456789012a')).toBe('https://a.com/o/<id>');
    expect(inferUrlPattern('https://a.com/o/abcdefghijklm')).toBeNull();
  });

  it('keeps locale prefix literal so locales are separate families', () => {
    expect(inferUrlPattern('https://a.com/en/item/1')).toBe('https://a.com/en/item/<num>');
    expect(inferUrlPattern('https://a.com/fr/item/1')).toBe('https://a.com/fr/item/<num>');
  });

  it('origin is part of the pattern', () => {
    expect(inferUrlPattern('https://a.com/i/1')).not.toBe(inferUrlPattern('https://b.com/i/1'));
    expect(inferUrlPattern('http://a.com/i/1')).not.toBe(inferUrlPattern('https://a.com/i/1'));
  });
});

describe('extractsMatch (probation comparison)', () => {
  const A = [{ title: 'T', price: '$1' }];
  it('equal', () => expect(extractsMatch(A, [{ title: 'T', price: '$1' }])).toBe(true));
  it('trims and collapses whitespace', () => {
    expect(extractsMatch([{ t: 'a  b\n c ' }], [{ t: ' a b c' }])).toBe(true);
  });
  it('coerces scalars to string', () => {
    expect(extractsMatch([{ n: 10 }], [{ n: '10' }])).toBe(true);
  });
  it('case sensitive', () => expect(extractsMatch([{ t: 'A' }], [{ t: 'a' }])).toBe(false));
  it('different item count', () => expect(extractsMatch(A, [...A, ...A])).toBe(false));
  it('different field count', () => expect(extractsMatch(A, [{ title: 'T' }])).toBe(false));
  it('renamed fields with equal values match', () => {
    expect(extractsMatch(
      [{ 'comic title': 'Standards', 'permanent link': 'https://x/927/' }],
      [{ 'comic title': 'Standards', 'permanent link text': 'https://x/927/' }]
    )).toBe(true);
  });
  it('renamed and reordered fields match', () => {
    expect(extractsMatch([{ a: '1', b: '2' }], [{ y: '2', x: '1' }])).toBe(true);
  });
  it('renamed fields with a different value do not match', () => {
    expect(extractsMatch([{ a: '1', b: '2' }], [{ x: '1', y: '3' }])).toBe(false);
  });
  it('duplicate values are a multiset, not a set', () => {
    expect(extractsMatch([{ a: '1', b: '1' }], [{ x: '1', y: '2' }])).toBe(false);
  });
  it('different value', () => expect(extractsMatch(A, [{ title: 'T', price: '$2' }])).toBe(false));
  it('order of items matters', () => {
    expect(extractsMatch([{ a: '1' }, { a: '2' }], [{ a: '2' }, { a: '1' }])).toBe(false);
  });
  it('field order does not matter', () => {
    expect(extractsMatch([{ a: '1', b: '2' }], [{ b: '2', a: '1' }])).toBe(true);
  });
  it('non-arrays / empty are never a match', () => {
    expect(extractsMatch(null, A)).toBe(false);
    expect(extractsMatch([], [])).toBe(false);
  });
});
