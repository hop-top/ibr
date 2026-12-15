/**
 * Build the daemon /command success body from a finished Operations instance.
 *
 * `tokenUsage` stays top-level (compat); `stats` is Operations#getRunStats()
 * (same object as CLI --stats-json minus schemaVersion).
 */
import { redactedJson } from '../utils/secrets.js';

export function buildCommandResult(ops) {
  return redactedJson({
    extracts: ops.extracts,
    // Additive: present only when the request asked for it (`head: true`).
    ...(ops.captureHead ? { head: ops.head } : {}),
    tokenUsage: ops.tokenUsage,
    stats: ops.getRunStats(),
    // Additive, always present (empty on a clean run): absorbed auto-escalation
    // faults are only visible here.
    visualEscalationFailures: ops.visualEscalationFailures,
  }, 2);
}
