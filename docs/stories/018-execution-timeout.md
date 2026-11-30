# 018 - Execution Timeout

**Persona:** [Automated Workflow](../personas/automated-workflow.md)

## Goal

Global wall-clock timeout prevents runaway ibr processes from blocking
scheduled pipelines indefinitely.

## Stories

- As an automated workflow, I set `EXECUTION_TIMEOUT_MS` to cap total run
  time; ibr exits with a timeout error if exceeded.
- As an automated workflow, per-action timeouts (`BROWSER_TIMEOUT`) are
  distinct from the global timeout.

## Acceptance Criteria

- `EXECUTION_TIMEOUT_MS` env var sets a global cap on total execution time.
- When global timeout fires: browser closed, exit code 1, JSON error on stderr
  with `code: TIMEOUT`.
- `BROWSER_TIMEOUT` controls per-page-load/element-wait timeout independently.
- Default global timeout: none (unbounded) unless env var set.
- `AI_CALL_TIMEOUT_MS` (default 120000, `0` disables) caps each LLM call. On
  expiry the call is aborted (`AbortSignal`), exit code 1, JSON error on stderr
  with `code: AI_TIMEOUT`; timed-out calls are not retried. Independent of
  `EXECUTION_TIMEOUT_MS`, which still bounds the whole run.
- `BROWSER_LAUNCH_TIMEOUT_MS` (default 60000, `0` disables) caps the whole
  launch-to-first-page phase (browser resolve/acquire/launch/connect, context,
  page). On expiry the browser child is killed (no orphan), exit code 1, JSON
  error on stderr with `code: BROWSER_LAUNCH_TIMEOUT`; the message names the
  step in progress, the resolved channel/executable, and the tail of the
  browser's stderr. Non-integer value: `CONFIG_ERROR`. Independent of
  `BROWSER_TIMEOUT` (Playwright's own launch bound, clamped just under this cap
  so its error carries the browser logs) and `EXECUTION_TIMEOUT_MS`.
- `AI_MAX_OUTPUT_TOKENS` (optional) caps completion tokens per LLM call.

## E2E Coverage

**Existing E2E coverage**

- [cli-timeout.test.js](../../test/e2e/cli-timeout.test.js) — partial: covers
  timeout failure and distinction from per-action timeouts.

**Expected E2E coverage for full criteria**

- [cli-browser-launch-timeout.test.js](../../test/e2e/cli-browser-launch-timeout.test.js) —
  fake browser that never opens its endpoint yields `BROWSER_LAUNCH_TIMEOUT`,
  stderr tail, no orphan; invalid value yields `CONFIG_ERROR`.
- [cli-ai-call-timeout.test.js](../../test/e2e/cli-ai-call-timeout.test.js) —
  hung model endpoint yields `AI_TIMEOUT`.
- Extend [cli-timeout.test.js](../../test/e2e/cli-timeout.test.js) to verify
  default unbounded behavior and browser cleanup on timeout.
