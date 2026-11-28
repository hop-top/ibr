/**
 * `url: current` in a task prompt with BROWSER_REUSE_PAGE needs an open page.
 *
 * Drives src/index.js run() in-process (argv[1] = index.js so the module's
 * main guard fires) with every collaborator stubbed: the browser handle's
 * context has no pages, as with a freshly launched browser. run() must fail
 * with CONFIG_ERROR before executing the task.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.resolve(__dirname, '../../src/index.js');

const executeTask = vi.fn(async () => {});
const fatalExit = vi.fn(async () => {});
const context = {
  pages: vi.fn(() => []),
  newPage: vi.fn(async () => ({ url: () => 'about:blank', on: vi.fn() })),
  on: vi.fn(),
  addCookies: vi.fn(),
};
const handle = {
  browser: { contexts: () => [context], newContext: vi.fn() },
  context,
  close: vi.fn(async () => {}),
};

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('../../src/ai/provider.js', () => ({ createAIProvider: vi.fn(() => ({})) }));
vi.mock('../../src/utils/validation.js', () => ({
  validateEnvironmentVariables: vi.fn(),
  validateBrowserConfig: vi.fn(c => c),
}));
vi.mock('../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/utils/cookieImport.js', () => ({
  importCookies: vi.fn(),
  getSupportedCookieBrowsersHelpText: vi.fn(() => 'chrome'),
}));
vi.mock('../../src/utils/upgrader.js', () => ({
  createUpgrader: () => ({
    notifyIfAvailable: vi.fn(async () => {}),
    runUpgradeCLI: vi.fn(),
  }),
}));
vi.mock('../../src/utils/fatalExit.js', () => ({ fatalExit }));
vi.mock('../../src/services/WsmAdapter.js', () => ({
  wsmAdapter: { getBrowserProfile: vi.fn(async () => null) },
}));
vi.mock('../../src/browser/resolvers/InfraManager.js', () => ({
  infraManager: { init: vi.fn(async () => {}) },
}));
vi.mock('../../src/browser/index.js', () => ({
  resolveBrowser: vi.fn(async () => handle),
}));
vi.mock('../../src/Operations.js', () => ({
  Operations: vi.fn(function Operations() {
    return {
      ctx: {},
      domSimplifier: {},
      annotationService: {},
      visualRepresenter: { annotationService: {} },
      dialogManager: {},
      tokenUsage: { prompt: 0, completion: 0, total: 0 },
      extracts: [],
      parseTaskDescription: vi.fn(async () => ({
        url: 'current',
        instructions: [{ name: 'extract', prompt: 'title' }],
      })),
      executeTask,
    };
  }),
}));

const ENV_KEYS = ['BROWSER_REUSE_PAGE', 'BROWSER_TAB_INDEX', 'EXECUTION_TIMEOUT_MS', 'IBR_DAEMON'];
let savedArgv;
let savedEnv;

beforeAll(async () => {
  savedArgv = process.argv;
  savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  process.env.BROWSER_REUSE_PAGE = 'true';
  delete process.env.BROWSER_TAB_INDEX;
  delete process.env.EXECUTION_TIMEOUT_MS;
  delete process.env.IBR_DAEMON;
  process.argv = [process.execPath, INDEX, 'url: current\ninstructions:\n  - extract the title'];
  await import('../../src/index.js');
  await vi.waitFor(() => {
    if (fatalExit.mock.calls.length + executeTask.mock.calls.length === 0) {
      throw new Error('run() still pending');
    }
  }, { timeout: 5000 });
});

afterAll(() => {
  process.argv = savedArgv;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('ibr "url: current" with BROWSER_REUSE_PAGE and no open page', () => {
  it('fails with CONFIG_ERROR naming BROWSER_CDP_URL', () => {
    expect(fatalExit).toHaveBeenCalledTimes(1);
    const err = fatalExit.mock.calls[0][1];
    expect(err.code).toBe('CONFIG_ERROR');
    expect(err.message).toContain('BROWSER_CDP_URL');
    expect(err.message).toContain('open page');
  });

  it('does not execute the task', () => {
    expect(executeTask).not.toHaveBeenCalled();
  });

  it('still closes the browser handle', () => {
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});
