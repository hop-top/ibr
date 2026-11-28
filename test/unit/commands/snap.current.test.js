/**
 * `ibr snap current` with BROWSER_REUSE_PAGE: reuse needs an open page.
 *
 * A freshly launched browser (no BROWSER_CDP_URL) has no page to reuse, so
 * "current" must fail early with CONFIG_ERROR instead of being passed to
 * page.goto() as a literal URL.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const resolveBrowser = vi.fn();
vi.mock('../../../src/browser/index.js', () => ({ resolveBrowser }));
vi.mock('../../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const { runDomCommand, assertReusablePage } =
  await import('../../../src/commands/snap.js');

function stubPage(url = 'about:blank') {
  return {
    url: () => url,
    goto: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async () => {}),
    evaluate: vi.fn(async () => null),
    locator: vi.fn(() => ({ ariaSnapshot: async () => '- heading "Hi"' })),
  };
}

function stubHandle(pages) {
  const context = {
    pages: () => pages,
    newPage: vi.fn(async () => stubPage()),
  };
  const browser = { contexts: () => [context], newContext: vi.fn() };
  return { browser, context, close: vi.fn(async () => {}) };
}

const ENV_KEYS = ['BROWSER_REUSE_PAGE', 'BROWSER_TAB_INDEX'];
let savedEnv;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  resolveBrowser.mockReset();
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

describe('assertReusablePage', () => {
  it('throws CONFIG_ERROR for current + reuse with no open page', () => {
    let err;
    try {
      assertReusablePage({ url: 'current', reusePage: true, openPages: 0, tabIndex: 0 });
    } catch (e) { err = e; }
    expect(err?.code).toBe('CONFIG_ERROR');
    expect(err.message).toContain('BROWSER_CDP_URL');
    expect(err.message).toContain('open page');
  });

  it('throws when BROWSER_TAB_INDEX points past the open pages', () => {
    expect(() => assertReusablePage({
      url: 'current', reusePage: true, openPages: 1, tabIndex: 1,
    })).toThrow('BROWSER_TAB_INDEX=1');
  });

  it('passes when a page exists at the tab index', () => {
    expect(() => assertReusablePage({
      url: 'current', reusePage: true, openPages: 2, tabIndex: 1,
    })).not.toThrow();
  });

  it('ignores real URLs and reuse off', () => {
    expect(() => assertReusablePage({
      url: 'https://example.com', reusePage: true, openPages: 0, tabIndex: 0,
    })).not.toThrow();
    expect(() => assertReusablePage({
      url: 'current', reusePage: false, openPages: 0, tabIndex: 0,
    })).not.toThrow();
  });
});

describe('runDomCommand with url "current"', () => {
  it('rejects with CONFIG_ERROR before opening or navigating a page when nothing is open', async () => {
    process.env.BROWSER_REUSE_PAGE = 'true';
    delete process.env.BROWSER_TAB_INDEX;
    const handle = stubHandle([]);
    resolveBrowser.mockResolvedValue(handle);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const err = await runDomCommand(['current']).catch(e => e);

    expect(err?.code).toBe('CONFIG_ERROR');
    expect(err.message).toContain('BROWSER_CDP_URL');
    expect(handle.context.newPage).not.toHaveBeenCalled();
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalledWith('=== DOM Tree ===\n');
  });

  it('reuses the open page without navigating', async () => {
    process.env.BROWSER_REUSE_PAGE = 'true';
    delete process.env.BROWSER_TAB_INDEX;
    const page = stubPage('http://127.0.0.1/page.html');
    const handle = stubHandle([page]);
    resolveBrowser.mockResolvedValue(handle);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await runDomCommand(['current', '--aria']);

    expect(page.goto).not.toHaveBeenCalled();
    expect(handle.context.newPage).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith('=== ARIA Snapshot ===\n');
  });
});

describe('runDomCommand with a real url', () => {
  it('navigates on load, then a bounded idle settle', async () => {
    delete process.env.BROWSER_REUSE_PAGE;
    const page = stubPage();
    const handle = stubHandle([]);
    handle.context.newPage.mockResolvedValue(page);
    resolveBrowser.mockResolvedValue(handle);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await runDomCommand(['https://example.com', '--aria']);

    expect(page.goto).toHaveBeenCalledWith('https://example.com', { waitUntil: 'load' });
    expect(page.waitForLoadState).toHaveBeenCalledWith('networkidle', {
      timeout: expect.any(Number),
    });
  });
});
