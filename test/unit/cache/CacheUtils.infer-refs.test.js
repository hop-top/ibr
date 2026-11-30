/**
 * Deterministic ref inference: fields whose `_x` ref is missing/invalid are
 * resolved by exact-equality search of the live DOM. Unique match only (or
 * one-per-row alignment); ambiguity skips with ref_ambiguous.
 */
import { describe, it, expect } from 'vitest';
import { buildExtractMap, EXTRACT_MAP_VERSION } from '../../../src/cache/CacheUtils.js';

const ROOT = { x: 0, n: 'HTML', t: '', a: {}, c: [] };
const live = (o) => new Map(Object.entries(o).map(([x, v]) => [Number(x),
  typeof v === 'string' ? { own: v, text: v, attrs: {} } : { own: v.own ?? '', text: v.text ?? v.own ?? '', attrs: v.attrs ?? {} }]));
const codes = (skips) => [...new Set(skips.map(s => s.code))];
const build = (items, refs, xp, lv, extra = {}) => {
  const skips = [];
  const info = {};
  const map = buildExtractMap(items, refs, xp, ROOT, lv, skips, { candidates: lv, info, ...extra });
  return { map, skips, info };
};

// HTML0 BODY1 H1=2 P=3 SPAN=4
const XP = ['/HTML', '/HTML/BODY', '/HTML/BODY/H1', '/HTML/BODY/P', '/HTML/BODY/SPAN'];

describe('inference: scalar fields', () => {
  it('unique exact match with no _x at all', () => {
    const lv = live({ 2: 'Hello World', 3: 'Price: $5' });
    const { map, info } = build([{ title: 'Hello World', price: 'Price: $5' }], undefined, XP, lv);
    expect(map).toEqual({ schemaVersion: EXTRACT_MAP_VERSION, kind: 'items',
      items: [{ title: '/HTML/BODY/H1', price: '/HTML/BODY/P' }] });
    expect(info.inferred).toEqual([{ record: 0, field: 'title' }, { record: 0, field: 'price' }]);
  });

  it('whitespace-collapsed exact match; attribute source', () => {
    const lv = live({ 2: '  Hello \n World ', 4: { own: '', text: '', attrs: { 'data-ts': '2024-05-01' } } });
    const { map } = build([{ t: 'Hello World', d: '2024-05-01' }], [{}], XP, lv);
    expect(map.items[0]).toEqual({ t: '/HTML/BODY/H1', d: { xpath: '/HTML/BODY/SPAN', attr: 'data-ts' } });
  });

  it('no fuzzy: case / substring do not match', () => {
    const lv = live({ 2: 'Hello World' });
    const { map, skips } = build([{ t: 'hello world' }], undefined, XP, lv);
    expect(map).toBeNull();
    expect(codes(skips)).toEqual(['value_not_found']);
  });

  it('two nodes with same text: ref_ambiguous, never guess', () => {
    const lv = live({ 2: 'Same text', 3: 'Same text' });
    const { map, skips } = build([{ t: 'Same text' }], undefined, XP, lv);
    expect(map).toBeNull();
    expect(skips).toEqual([expect.objectContaining({ code: 'ref_ambiguous', field: 't', record: 0 })]);
  });

  it('wrapper with same textContent as its only text node is ambiguous (tier 2 vs own)', () => {
    // own-text node wins over wrapper whose own text is empty
    const lv = live({ 1: { own: '', text: 'Only text' }, 2: 'Only text' });
    const { map } = build([{ t: 'Only text' }], undefined, XP, lv);
    expect(map.items[0].t).toBe('/HTML/BODY/H1');
  });

  it('textContent-only wrappers: two nested => ambiguous', () => {
    const lv = live({ 1: { own: '', text: 'Joined' }, 3: { own: '', text: 'Joined' } });
    const { map, skips } = build([{ t: 'Joined' }], undefined, XP, lv);
    expect(map).toBeNull();
    expect(codes(skips)).toEqual(['ref_ambiguous']);
  });

  it.each(['', 'a', 'ab', '  '])('generic value %j is ambiguous', (v) => {
    const lv = live({ 2: v.trim() || 'zz' , 3: 'other text' });
    lv.set(2, { own: v.trim(), text: v, attrs: {} });
    const { map, skips } = build([{ t: v }], undefined, XP, lv);
    expect(map).toBeNull();
    expect(codes(skips)).toEqual(['ref_ambiguous']);
  });

  it('pure number appearing twice is ambiguous; once is accepted', () => {
    const two = build([{ n: '12345' }], undefined, XP, live({ 2: '12345', 3: '12345' }));
    expect(codes(two.skips)).toEqual(['ref_ambiguous']);
    const one = build([{ n: '12345' }], undefined, XP, live({ 2: '12345', 3: 'x1234' }));
    expect(one.map.items[0].n).toBe('/HTML/BODY/H1');
  });

  it('two records with equal values cannot share one node', () => {
    const xp = [...XP];
    const { map, skips } = build([{ t: 'Same text' }, { t: 'Same text' }], undefined, xp, live({ 2: 'Same text' }));
    expect(map).toBeNull();
    expect(skips.map(s => s.code)).toEqual(['ref_ambiguous', 'ref_ambiguous']);
  });

  it('invalid refs (non-integer, out of range) are inferred', () => {
    const lv = live({ 2: 'Hello World', 3: 'Price: $5' });
    const { map } = build([{ a: 'Hello World', b: 'Price: $5' }], [{ a: 'two', b: 99 }], XP, lv);
    expect(map.items[0]).toEqual({ a: '/HTML/BODY/H1', b: '/HTML/BODY/P' });
  });

  it('mixed: fields with _x keep it, others inferred', () => {
    const lv = live({ 2: 'Hello World', 3: 'Price: $5' });
    const { map, info } = build([{ a: 'Hello World', b: 'Price: $5' }], [{ a: 2 }], XP, lv);
    expect(map.items[0]).toEqual({ a: '/HTML/BODY/H1', b: '/HTML/BODY/P' });
    expect(info.inferred).toEqual([{ record: 0, field: 'b' }]);
  });

  it('a valid ref whose node does not match falls back to inference (unique)', () => {
    const lv = live({ 2: 'Hello World', 3: 'Price: $5' });
    const { map, info } = build([{ a: 'Hello World' }], [{ a: 3 }], XP, lv);
    expect(map.items[0].a).toBe('/HTML/BODY/H1');
    expect(info.inferred).toEqual([{ record: 0, field: 'a', refMismatch: true }]);
  });

  it('a mismatching ref with several matches: ref_ambiguous; no match: value_not_found', () => {
    const amb = build([{ a: 'Same text' }], [{ a: 4 }], XP, live({ 2: 'Same text', 3: 'Same text', 4: 'other' }));
    expect(codes(amb.skips)).toEqual(['ref_ambiguous']);
    const none = build([{ a: 'Nowhere' }], [{ a: 4 }], XP, live({ 2: 'Same text', 4: 'other' }));
    expect(codes(none.skips)).toEqual(['value_not_found']);
  });

  it('list field with one mismatching element is re-inferred whole', () => {
    const xpl = ['/HTML', '/HTML/BODY', '/HTML/BODY/UL', '/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]'];
    const { map } = build([{ tags: ['javascript', 'stylesheet'] }], [{ tags: [3, 3] }], xpl, live({ 3: 'javascript', 4: 'stylesheet' }));
    expect(map.items[0].tags).toEqual(['/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]']);
  });

  it('no candidates provided: legacy ref_missing', () => {
    const lv = live({ 2: 'Hello World' });
    const skips = [];
    expect(buildExtractMap([{ a: 'Hello World' }], undefined, XP, ROOT, lv, skips)).toBeNull();
    expect(codes(skips)).toEqual(['ref_missing']);
  });
});

describe('inference: list-valued fields', () => {
  // UL2 LI1=3 LI2=4 LI3=5
  const XPL = ['/HTML', '/HTML/BODY', '/HTML/BODY/UL', '/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]', '/HTML/BODY/UL/LI[3]'];
  it('each element unique', () => {
    const lv = live({ 3: 'javascript', 4: 'stylesheet' });
    const { map } = build([{ tags: ['javascript', 'stylesheet'] }], undefined, XPL, lv);
    expect(map.items[0].tags).toEqual(['/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]']);
  });
  it('duplicate element values are ambiguous', () => {
    const lv = live({ 3: 'javascript', 4: 'stylesheet' });
    const { map, skips } = build([{ tags: ['javascript', 'javascript'] }], undefined, XPL, lv);
    expect(map).toBeNull();
    expect(codes(skips)).toEqual(['ref_ambiguous']);
  });
  it('element with 2 nodes is ambiguous', () => {
    const lv = live({ 3: 'javascript', 4: 'javascript' });
    const { skips } = build([{ tags: ['javascript'] }], undefined, XPL, lv);
    expect(codes(skips)).toEqual(['ref_ambiguous']);
  });
  it('wrong-length ref array is inferred anew', () => {
    const lv = live({ 3: 'javascript', 4: 'stylesheet' });
    const { map } = build([{ tags: ['javascript', 'stylesheet'] }], [{ tags: [3] }], XPL, lv);
    expect(map.items[0].tags).toEqual(['/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]']);
  });
});

describe('inference: row-aligned pages', () => {
  // UL2; row k: LI=3+3k A=4+3k SPAN=5+3k  (k=0..2)
  const xp = ['/HTML', '/HTML/BODY', '/HTML/BODY/UL'];
  for (let k = 1; k <= 3; k++) xp.push(`/HTML/BODY/UL/LI[${k}]`, `/HTML/BODY/UL/LI[${k}]/A`, `/HTML/BODY/UL/LI[${k}]/SPAN`);
  const rows = (status) => live({ 4: 'Alpha item', 5: status[0], 7: 'Beta item', 8: status[1], 10: 'Gamma item', 11: status[2] });

  it('duplicate values resolved one-per-row in record order -> list map', () => {
    const lv = rows(['In stock', 'Sold out', 'In stock']);
    const items = [
      { name: 'Alpha item', status: 'In stock' }, { name: 'Beta item', status: 'Sold out' }, { name: 'Gamma item', status: 'In stock' }];
    const { map, info } = build(items, undefined, xp, lv);
    expect(map.kind).toBe('list');
    expect(map.container).toBe('/HTML/BODY/UL');
    expect(map.rowTag).toBe('LI');
    expect(map.fields).toEqual({ name: ['A'], status: ['SPAN'] });
    expect(info.inferred).toHaveLength(6);
  });

  it('mixed: name has _x, duplicated status inferred by row', () => {
    const lv = rows(['In stock', 'In stock', 'In stock']);
    const items = [{ name: 'Alpha item', status: 'In stock' }, { name: 'Beta item', status: 'In stock' }, { name: 'Gamma item', status: 'In stock' }];
    const { map } = build(items, [{ name: 4 }, { name: 7 }, { name: 10 }], xp, lv);
    expect(map.kind).toBe('list');
    expect(map.fields.status).toEqual(['SPAN']);
  });

  it('records out of document order: no alignment -> ref_ambiguous', () => {
    const lv = rows(['In stock', 'Sold out', 'In stock']);
    const items = [
      { name: 'Beta item', status: 'Sold out' }, { name: 'Alpha item', status: 'In stock' }, { name: 'Gamma item', status: 'In stock' }];
    const { map, skips } = build(items, undefined, xp, lv);
    expect(map).toBeNull();
    expect(codes(skips)).toContain('ref_ambiguous');
  });

  it('fewer records than rows: ambiguous', () => {
    const lv = rows(['In stock', 'In stock', 'In stock']);
    const items = [{ name: 'Alpha item', status: 'In stock' }, { name: 'Beta item', status: 'In stock' }];
    const { map, skips } = build(items, undefined, xp, lv);
    expect(map).toBeNull();
    expect(codes(skips)).toEqual(['ref_ambiguous']);
  });

  it('short values accepted when row-aligned', () => {
    const lv = rows(['ok', 'ok', 'ok']);
    const items = [{ name: 'Alpha item', s: 'ok' }, { name: 'Beta item', s: 'ok' }, { name: 'Gamma item', s: 'ok' }];
    const { map } = build(items, undefined, xp, lv);
    expect(map.kind).toBe('list');
    expect(map.fields.s).toEqual(['SPAN']);
  });

  it('short pure numbers accepted when row-aligned', () => {
    const lv = rows(['7', '7', '7']);
    const items = [{ name: 'Alpha item', n: '7' }, { name: 'Beta item', n: '7' }, { name: 'Gamma item', n: '7' }];
    expect(build(items, undefined, xp, lv).map.fields.n).toEqual(['SPAN']);
  });

  it('short value that cannot be row-aligned stays ambiguous', () => {
    const lv = rows(['ok', 'ok', 'ok']);
    const items = [{ name: 'Alpha item', s: 'ok' }, { name: 'Beta item', s: 'ok' }];
    expect(codes(build(items, undefined, xp, lv).skips)).toEqual(['ref_ambiguous']);
  });

  it('short list elements (tags js/go) row-aligned -> mapped', () => {
    const xt = ['/HTML', '/HTML/BODY', '/HTML/BODY/UL'];
    const l = {};
    let x = 3;
    [['Alpha item', 'js', 'go'], ['Beta item', 'js', 'py'], ['Gamma item', 'go']].forEach((r, k) => {
      const li = `/HTML/BODY/UL/LI[${k + 1}]`;
      xt.push(li, `${li}/A`); x++; l[x++] = r[0];
      r.slice(1).forEach((t, j) => { xt.push(`${li}/SPAN[${j + 1}]`); l[x++] = t; });
    });
    const items = [{ name: 'Alpha item', tags: ['js', 'go'] }, { name: 'Beta item', tags: ['js', 'py'] }, { name: 'Gamma item', tags: ['go'] }];
    const { map } = build(items, undefined, xt, live(l));
    expect(map).not.toBeNull();
    expect(map.kind).toBe('items');
    expect(map.items[1].tags).toEqual(['/HTML/BODY/UL/LI[2]/SPAN[1]', '/HTML/BODY/UL/LI[2]/SPAN[2]']);
  });
});
