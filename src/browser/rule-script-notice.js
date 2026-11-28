/**
 * Machine-visible notice for augmentation rule scripts on engines that
 * evaluate in an isolated world.
 *
 * Camoufox (firefox-launch) runs page.evaluate() in an isolated world: rule
 * scripts (`scripting.evaluateBeforeSnapshot`) still touch the DOM but do not
 * see page globals, and their errors are swallowed in the page. One NDJSON
 * line goes to stderr per rule per process so callers can tell.
 */

const ISOLATED_KINDS = new Set(['firefox-launch']);

const REASON =
  'firefox-launch evaluates in an isolated world: the rule script can change the DOM but cannot see page globals';

const noticed = new Set();

/**
 * @param {string|null|undefined} kind   active backend kind (BrowserHandle.kind)
 * @param {Array<{id: string, scripting?: {evaluateBeforeSnapshot?: string}}>} rules
 */
export function noteIsolatedRuleScripts(kind, rules) {
  if (!ISOLATED_KINDS.has(kind) || !Array.isArray(rules)) return;
  for (const rule of rules) {
    if (!rule?.scripting?.evaluateBeforeSnapshot || noticed.has(rule.id)) continue;
    noticed.add(rule.id);
    try {
      process.stderr.write(
        JSON.stringify({ event: 'augmentation.script_isolated', rule: rule.id, kind, reason: REASON }) + '\n',
      );
    } catch {
      // never fail a run on logging
    }
  }
}

/** Test hook: forget which rules were reported. */
export function _resetRuleScriptNotices() {
  noticed.clear();
}
