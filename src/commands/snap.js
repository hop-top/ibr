/**
 * `ibr snap <url>` — on-demand DOM inspection subcommand.
 *
 * Flags:
 *   --aria           show ariaSnapshot output (ARIA YAML tree) instead of DOM JSON
 *   -i               interactive only:
 *                      dom mode  → nodes with xpath index
 *                      aria mode → lines with role + non-empty name
 *   -a               annotated screenshot → /tmp/ibr-dom-annotated.png (dom mode only)
 *   -d <N>           depth limit: truncate DOM tree at depth N (dom mode only)
 *   -s <selector>    scope to CSS selector subtree (dom mode only)
 *   --head           print the page's raw head metadata (all <meta>, <link>,
 *                    JSON-LD bodies) as JSON instead of the DOM/ARIA tree
 *
 * Output:
 *   dom mode  → simplified DOM JSON to stdout, header: === DOM Tree ===
 *   aria mode → ariaSnapshot YAML to stdout,  header: === ARIA Snapshot ===
 *   --head    → JSON to stdout, header: === Head ===
 * With -a (dom): writes PNG and prints path to stderr.
 */

import { DomSimplifier } from '../DomSimplifier.js';
import { collectHead } from '../utils/headMetadata.js';
import { resolveBrowser } from '../browser/index.js';
import { AnnotationService } from '../services/AnnotationService.js';
import { CliError } from '../utils/cliErrors.js';
import logger from '../utils/logger.js';
import { navigateAndSettle } from '../utils/navigation.js';
import { tmpPath } from '../utils/tmpPath.js';

/** URL placeholder meaning "use the page already open in the browser". */
export const CURRENT_URL = 'current';

/**
 * Fail fast when `current` is requested with BROWSER_REUSE_PAGE but there is
 * no open page at BROWSER_TAB_INDEX to reuse (e.g. a freshly launched browser
 * instead of one attached via BROWSER_CDP_URL). Without this guard the literal
 * string "current" is handed to page.goto().
 *
 * @param {{ url: string, reusePage: boolean, openPages: number, tabIndex: number }} opts
 * @throws {CliError} CONFIG_ERROR
 */
export function assertReusablePage({ url, reusePage, openPages, tabIndex }) {
  if (url !== CURRENT_URL || !reusePage || openPages > tabIndex) return;
  throw new CliError(
    'CONFIG_ERROR',
    `URL "current" needs a connected browser with an open page to reuse, ` +
    `but there is no page at BROWSER_TAB_INDEX=${tabIndex} (${openPages} open). ` +
    'Set BROWSER_CDP_URL to a running browser (started with --remote-debugging-port) ' +
    'that has the page open, or pass a real URL instead of "current".'
  );
}

/**
 * Parse argv flags for the snap subcommand.
 * Expected: process.argv starting after 'snap' token.
 * @param {string[]} args
 * @returns {{
 *   url: string,
 *   aria: boolean,
 *   interactive: boolean,
 *   annotated: boolean,
 *   depth: number|null,
 *   selector: string|null,
 *   head: boolean,
 * }}
 */
export function parseDomArgs(args) {
  const opts = {
    url: null,
    aria: false,
    interactive: false,
    annotated: false,
    depth: null,
    selector: null,
    head: false,
    valueAttrs: /^(1|true|yes|on)$/i.test(process.env.DOM_VALUE_ATTRS || ''),
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--aria') {
      opts.aria = true;
    } else if (arg === '--head') {
      opts.head = true;
    } else if (arg === '-i') {
      opts.interactive = true;
    } else if (arg === '-a') {
      opts.annotated = true;
    } else if (arg === '-d') {
      const n = parseInt(args[i + 1], 10);
      if (isNaN(n)) throw new Error(
        '-d requires a numeric depth argument (e.g. -d 5). ' +
        'Depth controls how many DOM levels are included in the output.'
      );
      opts.depth = n;
      i++;
    } else if (arg === '--value-attrs') {
      opts.valueAttrs = true;
    } else if (arg === '--no-value-attrs') {
      opts.valueAttrs = false;
    } else if (arg === '-s') {
      if (!args[i + 1]) throw new Error(
        '-s requires a CSS selector argument (e.g. -s "#main-content"). ' +
        'Scope the DOM output to the subtree rooted at the matching element.'
      );
      opts.selector = args[i + 1];
      i++;
    } else if (!opts.url && !arg.startsWith('-')) {
      opts.url = arg;
    }
    i++;
  }

  if (!opts.url) throw new Error(
    'snap subcommand requires a URL argument. ' +
    'Usage: ibr snap <url> [flags]. ' +
    'Example: ibr snap https://example.com -i'
  );
  return opts;
}

/**
 * Filter ariaSnapshot lines to only those with a role and non-empty name.
 * Keeps indented structure lines that belong to named roles.
 * @param {string} ariaYaml
 * @returns {string}
 */
export function filterAriaInteractive(ariaYaml) {
  const lines = ariaYaml.split('\n');
  // Keep lines that have: - role "name" (Playwright emits double-quoted
  // names; inner quotes/backslashes are backslash-escaped)
  const kept = lines.filter(line => {
    const m = line.match(/^\s*-\s+(\w[\w-]*)\s+"((?:[^"\\]|\\.)*)"/);
    return m && m[2].trim().length > 0;
  });
  return kept.join('\n');
}

/**
 * Main entry point for `ibr snap <url>` subcommand.
 * @param {string[]} args - argv after 'snap' token
 * @param {Object} browserConfig
 */
export async function runDomCommand(args, browserConfig = {}) {
  const opts = parseDomArgs(args);

  const browserHandle = await resolveBrowser(process.env, {
    headless: true,
    ...browserConfig,
  });
  const browser = browserHandle.browser;

  try {
    const reusePage = process.env.BROWSER_REUSE_PAGE?.toLowerCase() === 'true';
    const context = browserHandle.context
      ?? browser.contexts()[0]
      ?? await browser.newContext();
    const existingPages = reusePage ? context.pages() : [];
    const tabIndex = parseInt(process.env.BROWSER_TAB_INDEX || '0', 10);
    assertReusablePage({
      url: opts.url, reusePage, openPages: existingPages.length, tabIndex,
    });
    const page = existingPages.length > tabIndex
      ? existingPages[tabIndex]
      : await context.newPage();

    // Skip navigation when reusing page and URL is current page or omitted
    const currentUrl = page.url();
    const skipNav = reusePage && existingPages.length > tabIndex
      && (opts.url === currentUrl || opts.url === CURRENT_URL);
    if (skipNav) {
      logger.debug('snap: reusing current page', { url: currentUrl });
    } else {
      logger.debug('snap: navigating', { url: opts.url });
      await navigateAndSettle(page, opts.url);
    }

    if (opts.head) {
      // ── Head metadata mode ────────────────────────────────────────────────
      process.stdout.write('=== Head ===\n');
      process.stdout.write(JSON.stringify(await collectHead(page), null, 2) + '\n');
    } else if (opts.aria) {
      // ── ARIA mode ──────────────────────────────────────────────────────────
      process.stdout.write('=== ARIA Snapshot ===\n');
      let ariaYaml = await page.locator('body').ariaSnapshot();

      if (opts.interactive) {
        ariaYaml = filterAriaInteractive(ariaYaml);
      }

      process.stdout.write(ariaYaml + '\n');
    } else {
      // ── DOM mode ───────────────────────────────────────────────────────────
      process.stdout.write('=== DOM Tree ===\n');

      const simplifier = new DomSimplifier(page, {
        selector: opts.selector,
        maxDepth: opts.depth,
        valueAttrs: opts.valueAttrs,
      });

      const domTree = await simplifier.simplify();

      let output = domTree;
      if (opts.interactive) {
        output = filterInteractive(domTree, simplifier.xpaths);
      }

      const json = simplifier.stringifySimplifiedDom(output);

      if (opts.annotated) {
        const outPath = tmpPath('ibr-dom-annotated.png');
        const annotationService = new AnnotationService(page);
        await annotationService.captureOutlinedScreenshot(simplifier.xpaths, outPath);
        process.stderr.write(`Annotated screenshot: ${outPath}\n`);
      }

      process.stdout.write(json + '\n');
    }
  } finally {
    await browserHandle.close();
  }
}

/**
 * Recursively keep only nodes that have a non-empty tag (interactive-ish).
 * Strips pure text/structure nodes without meaningful interaction potential.
 * @param {Object} node
 * @param {string[]} xpaths
 * @returns {Object}
 */
function filterInteractive(node, xpaths) {
  if (!node) return null;

  const INTERACTIVE_TAGS = new Set([
    'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL',
    'DETAILS', 'SUMMARY', 'FORM', 'OPTION',
  ]);

  const isInteractive = INTERACTIVE_TAGS.has(node.n) ||
    (node.a && (node.a['aria-label'] || node.a['role']));

  const filteredChildren = (node.c || [])
    .map(child => filterInteractive(child, xpaths))
    .filter(Boolean);

  if (!isInteractive && filteredChildren.length === 0) return null;

  return { ...node, c: filteredChildren };
}
