/**
 * SnapshotDiffer — dom-mode add/remove/modify detection, aria-mode line
 * diffing, mode-mismatch guard, history cap and staleness.
 *
 * Aria lines here use the role-only form (`- listitem: text`) and unnamed
 * structure lines; names in Playwright's output are double-quoted, which the
 * named-role key does not parse yet, so named-line modify detection is not
 * pinned.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { SnapshotDiffer } from '../../../src/utils/SnapshotDiffer.js';

function node(x, n, { t = '', a = {}, c = [] } = {}) {
  return { x, n, t, a, c };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SnapshotDiffer.computeDiff — dom mode', () => {
  const xpaths = ['/HTML', '/HTML/BODY', '/HTML/BODY/BUTTON', '/HTML/BODY/P'];

  function baseline() {
    return node(0, 'HTML', {
      c: [node(1, 'BODY', {
        c: [
          node(2, 'BUTTON', { t: 'Save', a: { 'aria-disabled': 'true' } }),
          node(3, 'P', { t: 'hello' }),
        ],
      })],
    });
  }

  it('reports added nodes with their path and defaults missing attrs', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(baseline(), xpaths);

    const curr = baseline();
    curr.c[0].c.push({ x: 4, n: 'A' });
    const r = differ.computeDiff(curr, [...xpaths, '/HTML/BODY/A']);

    expect(r.added).toEqual([{ x: 4, n: 'A', a: {}, t: undefined, path: '/HTML/BODY/A' }]);
    expect(r.removed).toEqual([]);
    expect(r.modified).toEqual([]);
    expect(r.summary).toBe('Added 1, removed 0, modified 0');
  });

  it('reports removed nodes by path', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(baseline(), xpaths);

    const curr = baseline();
    curr.c[0].c.pop();
    const r = differ.computeDiff(curr, xpaths.slice(0, 3));

    expect(r.removed).toEqual([{ x: 3, path: '/HTML/BODY/P' }]);
    expect(r.largeChange).toBe(false);
  });

  it('reports text and semantic attribute changes as one modification', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(baseline(), xpaths);

    const curr = baseline();
    curr.c[0].c[0] = node(2, 'BUTTON', { t: 'Saved', a: { 'aria-disabled': 'false' } });
    const r = differ.computeDiff(curr, xpaths);

    expect(r.modified).toEqual([{
      x: 2,
      path: '/HTML/BODY/BUTTON',
      changes: { t: ['Save', 'Saved'], a: { 'aria-disabled': ['true', 'false'] } },
    }]);
  });

  it('treats a missing text as empty when comparing', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot({ x: 0, n: 'DIV' }, ['/DIV']);
    const r = differ.computeDiff({ x: 0, n: 'DIV', t: '' }, ['/DIV']);
    expect(r.modified).toEqual([]);
  });

  it('ignores non-semantic attribute changes', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(node(0, 'DIV', { a: { class: 'a' } }), ['/DIV']);
    const r = differ.computeDiff(node(0, 'DIV', { a: { class: 'b' } }), ['/DIV']);
    expect(r.modified).toEqual([]);
  });

  it('flags largeChange when more than half the nodes are added or removed', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(baseline(), xpaths);
    const r = differ.computeDiff(node(0, 'HTML'), ['/HTML']);
    expect(r.removed).toHaveLength(3);
    expect(r.largeChange).toBe(true);
  });

  it('keys nodes by index when no xpaths are given', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(node(0, 'DIV', { c: [node(1, 'SPAN')] }), null);
    const r = differ.computeDiff(node(0, 'DIV'));
    expect(r.removed).toEqual([{ x: 1, path: '1' }]);
  });

  it('skips non-object children and nodes without an index', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(node(0, 'DIV', { c: ['text', null, { n: 'SPAN' }] }), ['/DIV']);
    const r = differ.computeDiff(node(0, 'DIV'), ['/DIV']);
    expect(r).toMatchObject({ added: [], removed: [], modified: [], largeChange: false });
  });

  it('diffs against the most recent capture', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(node(0, 'DIV', { t: 'one' }), ['/DIV']);
    differ.captureSnapshot(node(0, 'DIV', { t: 'two' }), ['/DIV']);
    const r = differ.computeDiff(node(0, 'DIV', { t: 'two' }), ['/DIV']);
    expect(r.modified).toEqual([]);
  });
});

describe('SnapshotDiffer.computeDiff — aria mode', () => {
  it('reports added and removed lines, ignoring blank lines', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- banner\n\n- main\n- contentinfo', null, 'aria');
    const r = differ.computeDiff('- banner\n- main\n- navigation\n', null);
    expect(r.added).toEqual(['- navigation']);
    expect(r.removed).toEqual(['- contentinfo']);
    expect(r.modified).toEqual([]);
    expect(r.summary).toBe('Added 1, removed 1, modified 0');
  });

  it('reports a role-only line whose content changed as modified', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- list:\n  - listitem: first', null, 'aria');
    const r = differ.computeDiff('- list:\n  - listitem: second', null);
    expect(r.modified).toEqual([{ prev: '  - listitem: first', curr: '  - listitem: second' }]);
    expect(r.added).toEqual([]);
    expect(r.removed).toEqual([]);
  });

  it('reports a double-quoted named line with changed state as modified', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- checkbox "Accept terms"', null, 'aria');
    const r = differ.computeDiff('- checkbox "Accept terms" [checked]', null);
    expect(r.modified).toEqual([
      { prev: '- checkbox "Accept terms"', curr: '- checkbox "Accept terms" [checked]' },
    ]);
    expect(r.added).toEqual([]);
    expect(r.removed).toEqual([]);
  });

  it('does not collide same-role role-only lines', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- list:\n  - listitem: a\n  - listitem: b', null, 'aria');
    const r = differ.computeDiff('- list:\n  - listitem: a\n  - listitem: c', null);
    expect(r.modified).toEqual([{ prev: '  - listitem: b', curr: '  - listitem: c' }]);
    expect(r.added).toEqual([]);
    expect(r.removed).toEqual([]);
  });

  it('reports a removed duplicate role-only line', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- row: a\n- row: b', null, 'aria');
    const r = differ.computeDiff('- row: a', null);
    expect(r.removed).toEqual(['- row: b']);
    expect(r.modified).toEqual([]);
  });

  it('keeps same-name lines under different parents distinct', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- nav:\n  - link "Home"\n- footer:\n  - link "Home"', null, 'aria');
    const r = differ.computeDiff('- nav:\n  - link "Home" [current]\n- footer:\n  - link "Home"', null);
    expect(r.modified).toEqual([{ prev: '  - link "Home"', curr: '  - link "Home" [current]' }]);
  });

  it('flags largeChange relative to the previous line count', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- banner\n- main', null, 'aria');
    expect(differ.computeDiff('- banner\n- main', null).largeChange).toBe(false);
    expect(differ.computeDiff('- region\n- form', null).largeChange).toBe(true);
  });

  it('treats an empty baseline as one line so any addition is large', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('', null, 'aria');
    const r = differ.computeDiff('- main', null);
    expect(r.added).toEqual(['- main']);
    expect(r.largeChange).toBe(true);
  });

  it('stringifies a non-string aria capture', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot({ toString: () => '- main' }, null, 'aria');
    expect(differ.history[0].snapshot).toBe('- main');
    expect(differ.computeDiff('- main', null).summary).toBe('Added 0, removed 0, modified 0');
  });
});

describe('SnapshotDiffer.computeDiff — mode mismatch', () => {
  it('forces a full snapshot when an aria baseline gets a dom tree', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot('- main', null, 'aria');
    const r = differ.computeDiff(node(0, 'DIV'), ['/DIV']);
    expect(r.largeChange).toBe(true);
    expect(r.summary).toContain('Mode mismatch');
  });

  it('forces a full snapshot when a dom baseline gets an aria string', () => {
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(node(0, 'DIV'), ['/DIV']);
    const r = differ.computeDiff('- main', null);
    expect(r.largeChange).toBe(true);
    expect(r.summary).toContain('Mode mismatch');
  });
});

describe('SnapshotDiffer history', () => {
  it('keeps only the five most recent captures', () => {
    const differ = new SnapshotDiffer();
    for (let i = 0; i < 7; i++) differ.captureSnapshot(`- item${i}`, null, 'aria');
    expect(differ.history.map(h => h.snapshot)).toEqual(
      ['- item2', '- item3', '- item4', '- item5', '- item6']
    );
  });

  it('stops offering a diff once the last capture is five minutes old', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const differ = new SnapshotDiffer();
    differ.captureSnapshot(node(0, 'DIV'), ['/DIV']);

    vi.setSystemTime(new Date('2026-01-01T00:04:59Z'));
    expect(differ.shouldUseDiff()).toBe(true);
    vi.setSystemTime(new Date('2026-01-01T00:05:00Z'));
    expect(differ.shouldUseDiff()).toBe(false);
  });
});
