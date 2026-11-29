/**
 * List-valued extract fields (array of refs per field) + skip reason codes.
 */
import { describe, it, expect } from 'vitest';
import {
  buildExtractMap,
  stripExtractRefs,
  extractsMatch,
  alignToStoredNames,
  describeSkip,
  EXTRACT_MAP_VERSION,
} from '../../../src/cache/CacheUtils.js';

const ROOT = { x: 0, n: 'HTML', t: '', a: {}, c: [] };
const live = (o) => new Map(Object.entries(o).map(([x, v]) => [Number(x),
  typeof v === 'string' ? { own: v, text: v, attrs: {} } : { own: v.own ?? '', text: v.text ?? v.own ?? '', attrs: v.attrs ?? {} }]));
const codes = (skips) => skips.map(s => s.code);

// HTML0 BODY1 H1=2 UL3 LI[1]=4 LI[2]=5
const XP1 = ['/HTML', '/HTML/BODY', '/HTML/BODY/H1', '/HTML/BODY/UL', '/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]'];
const LIVE1 = live({ 2: 'Title', 4: 'js', 5: 'css' });

describe('version', () => {
  it('schema version bumped for list-field shape', () => expect(EXTRACT_MAP_VERSION).toBe(4));
});

describe('stripExtractRefs with array refs', () => {
  it('keeps array refs per field', () => {
    const { items, refs } = stripExtractRefs([{ tags: ['a', 'b'], _x: { tags: [4, 5] } }]);
    expect(items).toEqual([{ tags: ['a', 'b'] }]);
    expect(refs).toEqual([{ tags: [4, 5] }]);
  });
});

describe('buildExtractMap: list-valued fields', () => {
  it('items kind: ordered per-element sources', () => {
    const m = buildExtractMap([{ title: 'Title', tags: ['js', 'css'] }], [{ title: 2, tags: [4, 5] }], XP1, ROOT, LIVE1);
    expect(m).toEqual({ schemaVersion: EXTRACT_MAP_VERSION, kind: 'items', items: [
      { title: '/HTML/BODY/H1', tags: ['/HTML/BODY/UL/LI[1]', '/HTML/BODY/UL/LI[2]'] }] });
  });

  it('element read from attribute stored as {xpath, attr}', () => {
    const lv = live({ 2: 'Title', 4: { own: '', attrs: { title: 'js' } }, 5: 'css' });
    const m = buildExtractMap([{ title: 'Title', tags: ['js', 'css'] }], [{ title: 2, tags: [4, 5] }], XP1, ROOT, lv);
    expect(m.items[0].tags).toEqual([{ xpath: '/HTML/BODY/UL/LI[1]', attr: 'title' }, '/HTML/BODY/UL/LI[2]']);
  });

  it('element value must match its node exactly', () => {
    const skips = [];
    expect(buildExtractMap([{ tags: ['js', 'nope'] }], [{ tags: [4, 5] }], XP1, ROOT, LIVE1, skips)).toBeNull();
    expect(skips).toEqual([expect.objectContaining({ code: 'value_not_found', field: 'tags', index: 1, record: 0, xpath: '/HTML/BODY/UL/LI[2]' })]);
  });

  // rows: HTML0 BODY1 UL2, row k (0-based): LI=3+4k A=4+4k SPAN[1]=5+4k SPAN[2]=6+4k (+SPAN[3] when extra)
  const rowsXp = (spans) => {
    const xp = ['/HTML', '/HTML/BODY', '/HTML/BODY/UL'];
    const idx = [];
    spans.forEach((n, k) => {
      const li = `/HTML/BODY/UL/LI[${k + 1}]`;
      xp.push(li, `${li}/A`);
      const first = xp.length;
      for (let s = 1; s <= n; s++) xp.push(n > 1 ? `${li}/SPAN[${s}]` : `${li}/SPAN`);
      idx.push({ a: first - 1, spans: Array.from({ length: n }, (_, s) => first + s) });
    });
    return { xp, idx };
  };
  const rowsLive = (idx, taken) => {
    const o = {};
    idx.forEach((r, k) => { o[r.a] = `N${k}`; r.spans.forEach((x, s) => { o[x] = `t${k}${s}`; }); });
    return { lv: live(o), items: idx.map((r, k) => ({ name: `N${k}`, tags: r.spans.slice(0, taken ?? r.spans.length).map((_, s) => `t${k}${s}`) })),
      refs: idx.map(r => ({ name: r.a, tags: r.spans.slice(0, taken ?? r.spans.length) })) };
  };

  it('rows: all siblings extracted -> repeated sub-selector (variable length)', () => {
    const { xp, idx } = rowsXp([2, 3, 2]);
    const { lv, items, refs } = rowsLive(idx);
    const m = buildExtractMap(items, refs, xp, ROOT, lv);
    expect(m).toEqual({ schemaVersion: EXTRACT_MAP_VERSION, kind: 'list', container: '/HTML/BODY/UL', rowTag: 'LI',
      fields: { name: ['A'], tags: { each: { segs: [], tag: 'SPAN' } } } });
  });

  it('rows: incomplete sibling set (some SPANs not extracted) -> fixed per-index, no sub-selector', () => {
    const { xp, idx } = rowsXp([3, 3, 3]);
    const { lv, items, refs } = rowsLive(idx, 2);
    const m = buildExtractMap(items, refs, xp, ROOT, lv);
    expect(m.kind).toBe('list');
    expect(m.fields.tags).toEqual({ list: [['SPAN[1]'], ['SPAN[2]']] });
  });

  it('rows: varying counts and incomplete -> falls back to items map', () => {
    const { xp, idx } = rowsXp([3, 3, 3]);
    const { lv, items, refs } = rowsLive(idx, 2);
    items[1].tags = items[1].tags.slice(0, 1); refs[1].tags = refs[1].tags.slice(0, 1);
    expect(buildExtractMap(items, refs, xp, ROOT, lv).kind).toBe('items');
  });

  it('rows: single element per row is not generalized (fixed index)', () => {
    const { xp, idx } = rowsXp([1, 1, 1]);
    const { lv, items, refs } = rowsLive(idx);
    const m = buildExtractMap(items, refs, xp, ROOT, lv);
    expect(m.kind).toBe('list');
    expect(m.fields.tags).toEqual({ list: [['SPAN']] });
  });

  it('rows: elements out of document order -> fixed index, not sub-selector', () => {
    const { xp, idx } = rowsXp([2, 2, 2]);
    const { lv, items, refs } = rowsLive(idx);
    items.forEach(i => i.tags.reverse()); refs.forEach(r => r.tags.reverse());
    const m = buildExtractMap(items, refs, xp, ROOT, lv);
    expect(m.fields.tags).toEqual({ list: [['SPAN[2]'], ['SPAN[1]']] });
  });
});

describe('buildExtractMap skip reasons', () => {
  const run = (items, refs, extra = {}) => {
    const skips = [];
    const r = buildExtractMap(items, refs, extra.xp ?? XP1, extra.tree ?? ROOT, extra.live ?? LIVE1, skips);
    return { r, skips };
  };

  it('no_items', () => {
    const { r, skips } = run([], []);
    expect(r).toBeNull();
    expect(codes(skips)).toEqual(['no_items']);
  });
  it('ref_missing: no _x for the record', () => {
    expect(codes(run([{ a: 'js' }], [null]).skips)).toEqual(['ref_missing']);
  });
  it('ref_missing: field absent from _x', () => {
    const { skips } = run([{ a: 'js', b: 'css' }], [{ a: 4 }]);
    expect(skips).toEqual([expect.objectContaining({ code: 'ref_missing', field: 'b' })]);
  });
  it('ref_not_integer', () => {
    expect(codes(run([{ a: 'js' }], [{ a: '4' }]).skips)).toEqual(['ref_not_integer']);
  });
  it('ref_out_of_range', () => {
    expect(codes(run([{ a: 'js' }], [{ a: 99 }]).skips)).toEqual(['ref_out_of_range']);
  });
  it('ref_out_of_range / ref_not_integer inside an array ref', () => {
    expect(codes(run([{ a: ['js', 'css'] }], [{ a: [4, 99] }]).skips)).toEqual(['ref_out_of_range']);
    expect(codes(run([{ a: ['js', 'css'] }], [{ a: [4, 'x'] }]).skips)).toEqual(['ref_not_integer']);
  });
  it('ref_not_array: list value, scalar ref', () => {
    expect(codes(run([{ a: ['js', 'css'] }], [{ a: 4 }]).skips)).toEqual(['ref_not_array']);
  });
  it('ref_array_for_scalar', () => {
    expect(codes(run([{ a: 'js' }], [{ a: [4] }]).skips)).toEqual(['ref_array_for_scalar']);
  });
  it('ref_count_mismatch: array ref length != value length', () => {
    expect(codes(run([{ a: ['js', 'css'] }], [{ a: [4] }]).skips)).toEqual(['ref_count_mismatch']);
  });
  it('empty_list: empty array value has no source', () => {
    expect(codes(run([{ a: [] }], [{ a: [] }]).skips)).toEqual(['empty_list']);
  });
  it('value_not_found carries field, record, xpath', () => {
    const { skips } = run([{ a: 'zzz' }], [{ a: 4 }]);
    expect(skips).toEqual([{ code: 'value_not_found', field: 'a', record: 0, xpath: '/HTML/BODY/UL/LI[1]' }]);
    expect(describeSkip(skips[0])).toContain('field "a" value not found in node text/attributes (xpath /HTML/BODY/UL/LI[1])');
  });
  it('reports every failing field, not just the first', () => {
    const { skips } = run([{ a: 'zzz', b: 'yyy' }], [{ a: 4, b: 5 }]);
    expect(skips.map(s => s.field)).toEqual(['a', 'b']);
  });
});

describe('extractsMatch with array values', () => {
  it('normalizes elements, order significant', () => {
    expect(extractsMatch([{ t: ['a ', ' b'] }], [{ t: ['a', 'b'] }])).toBe(true);
    expect(extractsMatch([{ t: ['a', 'b'] }], [{ t: ['b', 'a'] }])).toBe(false);
    expect(extractsMatch([{ t: ['a', 'b'] }], [{ t: ['a'] }])).toBe(false);
  });
  it('field names ignored; array multiset alongside scalars', () => {
    expect(extractsMatch([{ n: 'x', tags: ['a', 'b'] }], [{ tags2: ['a', 'b'], name: 'x' }])).toBe(true);
  });
});

describe('alignToStoredNames with array values', () => {
  it('re-keys array fields and their array refs', () => {
    const r = alignToStoredNames([{ t: ['a', 'b'], n: 'x' }], [{ tags: ['a', 'b'], name: 'x' }], [{ tags: [1, 2], name: 3 }]);
    expect(r).toEqual({ items: [{ t: ['a', 'b'], n: 'x' }], refs: [{ t: [1, 2], n: 3 }] });
  });
});
