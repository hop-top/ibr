/**
 * Build the daemon /command success body from a finished Operations instance.
 *
 * `tokenUsage` stays top-level (compat); `stats` is Operations#getRunStats()
 * (same object as CLI --stats-json minus schemaVersion).
 */
export function buildCommandResult(ops) {
  return JSON.stringify({
    extracts: ops.extracts,
    tokenUsage: ops.tokenUsage,
    stats: ops.getRunStats(),
    // Additive, always present (empty on a clean run): absorbed auto-escalation
    // faults are only visible here.
    visualEscalationFailures: ops.visualEscalationFailures,
  }, null, 2);
}
