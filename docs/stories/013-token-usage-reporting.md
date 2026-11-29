# 013 - Token Usage Reporting

**Persona:** [Integrator](../personas/integrator.md)

## Goal

Expose token usage across all AI calls so integrators can track cost and
enforce budgets.

## Stories

- As an integrator, the resolved value includes a `usage` summary with
  prompt, completion, and total token counts aggregated across all steps.
- As an integrator, I can log or forward token usage to my own observability
  system without parsing CLI output.
- As an integrator, I pass `--stats-json <path>` (or `-` for stdout) to get
  run stats (tokens, cache hits/misses/created, map created/reused) as JSON.

## Acceptance Criteria

- `usage.promptTokens`, `usage.completionTokens`, `usage.totalTokens` present
  in resolved value.
- Counts aggregated across all AI calls in the run.
- Values are integers ≥ 0.
- Available both in programmatic API and printed to stdout at CLI exit.
- `--stats-json <path>` writes `{schemaVersion: 1, tokenUsage, cache, map_created,
  map_reused}`; `-` writes it to stdout with logs routed to stderr.
- Daemon `/run` response carries the same stats under `stats`.

## E2E Coverage

**Existing E2E coverage**

- [fixtures.test.js](../../test/e2e/fixtures.test.js) — partial: records token
  counts in per-fixture result artifacts.
- [cli-daemon.test.js](../../test/e2e/cli-daemon.test.js) — partial: daemon
  success payload includes `tokenUsage`.

- [cli-stats-json.test.js](../../test/e2e/cli-stats-json.test.js) — covers
  `--stats-json <file>` and `--stats-json -`.

**Expected E2E coverage for full criteria**

- `test/e2e/cli-token-usage.test.js` — should
  verify aggregated prompt/completion/total tokens for normal CLI success
  output and the programmatic contract once shipped.
