/**
 * `ibr snap <url>` end to end against a stubbed browser: navigation,
 * context selection, DOM output with -i / -d / -s, annotated screenshot
 * and plain aria output.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';
const resolveBrowser = vi.fn();
vi.mock('../../../src/browser/index.js', () => ({ resolveBrowser }));
vi.mock('../../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
const captureOutlinedScreenshot = vi.fn(async () => {});
const AnnotationService = vi.fn(function AnnotationService(page) {
  this.page = page;
  this.captureOutlinedScreenshot = captureOutlinedScreenshot;
});
vi.mock('../../../src/services/AnnotationService.js', () => ({ AnnotationService }));

const { runDomCommand } = await import('../../../src/commands/snap.js');

const HTML = `<html><head><title>T</title></head><body>
<div id="wrap"><p>Intro</p><a href="/next">Next</a></div>
<section><span aria-label="Close">x</span><p>plain</p></section>
<div role="dialog"></div>
</body></html>`;

function stubPage({ url = 'about:blank', html = HTML, aria = '- main' } = {}) {
  return {
    url: () => url,
    goto: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async () => {}),
    content: vi.fn(async () => html),
    evaluate: vi.fn(async () => null),
    locator: vi.fn(() => ({ ariaSnapshot: async () => aria })),
  };
}

function stubHandle({ pages = [], context: ctx, contexts } = {}) {
  const context = ctx === undefined
    ? { pages: () => pages, newPage: vi.fn(async () => stubPage()) }
    : ctx;
  const browser = {
    contexts: () => contexts ?? (context ? [context] : []),
    newContext: vi.fn(async () => ({ pages: () => [], newPage: vi.fn(async () => stubPage()) })),
  };
  return { browser, context: undefined, close: vi.fn(async () => {}), _context: context };
}

let stdout;
let stderr;
const ENV_KEYS = ['BROWSER_REUSE_PAGE', 'BROWSER_TAB_INDEX'];
let savedEnv;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  resolveBrowser.mockReset();
  captureOutlinedScreenshot.mockClear();
  AnnotationService.mockClear();
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

function out() {
  return stdout.mock.calls.map(([c]) => String(c)).join('');
}

function domJson() {
  const text = out();
  expect(text.startsWith('=== DOM Tree ===\n')).toBe(true);
  return JSON.parse(text.slice('=== DOM Tree ===\n'.length));
}

function tags(tree) {
  const acc = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    acc.push(n.n);
    for (const c of n.c || []) walk(c);
  })(tree);
  return acc;
}

describe('runDomCommand — navigation and page selection', () => {
  it('opens a new page in the first context, navigates, and closes the browser', async () => {
    const page = stubPage();
    const handle = stubHandle();
    handle._context.newPage.mockResolvedValue(page);
    resolveBrowser.mockResolvedValue(handle);

    await runDomCommand(['https://example.com']);

    expect(resolveBrowser.mock.calls[0][1]).toMatchObject({ headless: true });
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.goto.mock.calls[0][0]).toBe('https://example.com');
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('passes browser config through, keeping headless unless overridden', async () => {
    const handle = stubHandle();
    resolveBrowser.mockResolvedValue(handle);
    await runDomCommand(['https://example.com'], { headless: false, channel: 'x' });
    expect(resolveBrowser.mock.calls[0][1]).toEqual({ headless: false, channel: 'x' });
  });

  it('creates a context when the browser has none', async () => {
    const handle = stubHandle({ context: null, contexts: [] });
    resolveBrowser.mockResolvedValue(handle);
    await runDomCommand(['https://example.com']);
    expect(handle.browser.newContext).toHaveBeenCalledTimes(1);
  });

  it('prefers the handle context over browser contexts', async () => {
    const page = stubPage();
    const own = { pages: () => [], newPage: vi.fn(async () => page) };
    const handle = stubHandle();
    handle.context = own;
    resolveBrowser.mockResolvedValue(handle);

    await runDomCommand(['https://example.com']);

    expect(own.newPage).toHaveBeenCalledTimes(1);
    expect(handle._context.newPage).not.toHaveBeenCalled();
  });

  it('reuses the page at BROWSER_TAB_INDEX and skips navigation when the URL matches', async () => {
    process.env.BROWSER_REUSE_PAGE = 'TRUE';
    process.env.BROWSER_TAB_INDEX = '1';
    const first = stubPage({ url: 'https://a.test/' });
    const second = stubPage({ url: 'https://b.test/' });
    resolveBrowser.mockResolvedValue(stubHandle({ pages: [first, second] }));

    await runDomCommand(['https://b.test/']);

    expect(second.goto).not.toHaveBeenCalled();
    expect(second.content).toHaveBeenCalled();
    expect(first.content).not.toHaveBeenCalled();
  });

  it('navigates a reused page when the URL differs', async () => {
    process.env.BROWSER_REUSE_PAGE = 'true';
    const page = stubPage({ url: 'https://a.test/' });
    resolveBrowser.mockResolvedValue(stubHandle({ pages: [page] }));

    await runDomCommand(['https://b.test/']);

    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.goto.mock.calls[0][0]).toBe('https://b.test/');
  });

  it('closes the browser when navigation fails', async () => {
    const page = stubPage();
    page.goto.mockRejectedValue(new Error('net::ERR_NAME_NOT_RESOLVED'));
    const handle = stubHandle();
    handle._context.newPage.mockResolvedValue(page);
    resolveBrowser.mockResolvedValue(handle);

    await expect(runDomCommand(['https://nope.invalid'])).rejects.toThrow('ERR_NAME_NOT_RESOLVED');
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});

describe('runDomCommand — DOM output', () => {
  function withPage(page) {
    const handle = stubHandle();
    handle._context.newPage.mockResolvedValue(page);
    resolveBrowser.mockResolvedValue(handle);
    return handle;
  }

  it('prints the compact simplified tree without empty keys', async () => {
    withPage(stubPage());
    await runDomCommand(['https://example.com']);
    const tree = domJson();
    expect(tree.n).toBe('HTML');
    expect(tags(tree)).toEqual(expect.arrayContaining(['BODY', 'DIV', 'P', 'A', 'SECTION', 'SPAN']));
    expect(out()).not.toContain('"c":[]');
  });

  it('-i keeps interactive tags, aria-label/role nodes and their ancestors only', async () => {
    withPage(stubPage());
    await runDomCommand(['https://example.com', '-i']);
    const tree = domJson();
    const kept = tags(tree);
    expect(kept).toEqual(expect.arrayContaining(['HTML', 'BODY', 'A', 'SPAN']));
    expect(kept).not.toContain('P');
    expect(kept).not.toContain('HEAD');
    const roles = [];
    (function walk(n) { if (n.a?.role) roles.push(n.a.role); (n.c || []).forEach(walk); })(tree);
    expect(roles).toEqual(['dialog']);
  });

  it('-i prints null when nothing is interactive', async () => {
    withPage(stubPage({ html: '<html><body><p>only text</p></body></html>' }));
    await runDomCommand(['https://example.com', '-i']);
    expect(out()).toBe('=== DOM Tree ===\nnull\n');
  });

  it('-d truncates the tree at the given depth', async () => {
    withPage(stubPage());
    await runDomCommand(['https://example.com', '-d', '1']);
    const tree = domJson();
    const body = tree.c.find(c => c.n === 'BODY');
    expect(body).toBeDefined();
    expect(body.c).toBeUndefined();
  });

  it('-s scopes the tree to the selector subtree via the live page', async () => {
    const page = stubPage();
    page.evaluate.mockResolvedValue({
      html: '<div id="wrap"><p>Intro</p><a href="/next">Next</a></div>',
      xpath: '/HTML/BODY/DIV',
    });
    withPage(page);

    await runDomCommand(['https://example.com', '-s', '#wrap']);

    expect(page.evaluate.mock.calls[0][1]).toBe('#wrap');
    expect(page.content).not.toHaveBeenCalled();
    const tree = domJson();
    expect(tree.n).toBe('DIV');
    expect(tree.a).toEqual({ id: 'wrap' });
  });

  it('-a writes an outlined screenshot for the tree xpaths and reports the path', async () => {
    const page = stubPage();
    withPage(page);

    await runDomCommand(['https://example.com', '-a']);

    expect(AnnotationService).toHaveBeenCalledWith(page);
    const [xpaths, outPath] = captureOutlinedScreenshot.mock.calls[0];
    expect(outPath).toBe(join(tmpdir(), 'ibr-dom-annotated.png'));
    expect(xpaths[0]).toMatch(/^\/HTML/);
    expect(xpaths.length).toBeGreaterThan(5);
    expect(stderr).toHaveBeenCalledWith(`Annotated screenshot: ${join(tmpdir(), 'ibr-dom-annotated.png')}\n`);
  });
});

describe('runDomCommand — aria output', () => {
  it('prints the full aria snapshot of the body', async () => {
    const page = stubPage({ aria: '- heading "Hi" [level=1]\n- button "Go"' });
    const handle = stubHandle();
    handle._context.newPage.mockResolvedValue(page);
    resolveBrowser.mockResolvedValue(handle);

    await runDomCommand(['https://example.com', '--aria']);

    expect(page.locator).toHaveBeenCalledWith('body');
    expect(out()).toBe('=== ARIA Snapshot ===\n- heading "Hi" [level=1]\n- button "Go"\n');
  });
});
