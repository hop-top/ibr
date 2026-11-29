# 075 - Extract Page-Map Cache

**Persona:** [Integrator](../personas/integrator.md),
[Automated Workflow](../personas/automated-workflow.md)

## Goal

Repeat extractions against the same page layout without paying for an LLM
call each time.

## Stories

- As an automated workflow, a repeated extract on an unchanged page layout
  replays a cached field-to-xpath map and spends 0 tokens on that step.
- As an integrator, I see `map_created` / `map_reused` in `--stats-json` to
  verify cold vs warm behavior.
- As an automated workflow, a repeated extract on a list page replays even
  when the number of rows changed, still with no LLM call.
- As an integrator, I set `CACHE_EXTRACT_TTL_DAYS` (`<=0` = never expire) to
  bound how stale a map may get.

## Acceptance Criteria

- DOM-mode extract maps are keyed by URL, prompt, and a text-free structural
  DOM signature; `_x` refs never appear in output.
- Warm replay reads xpaths from the live page; output equals the cold run for
  unchanged layout; `map_reused` >= 1 and extract tokens are 0.
- Layout drift, selector miss, or empty value falls back to the LLM and
  re-creates the map.
- List pages: when the extracted items are all same-tag children of one
  container, the map stores a row template (container, row tag, row-relative
  field paths). The signature tolerates row count, so a warm run on N vs M
  rows replays with `map_reused` >= 1, `map_created` 0, and outputs all M live
  rows with no LLM call.
- Non-list pages (items not all rows of one container) keep per-item xpaths and
  need an identical structure.
- Row-template replay is strict: >= 1 row and every field non-empty in every
  row. A row with an empty field, or zero rows, falls back to the LLM and
  re-creates the map (`map_created` 1).
- Maps stored in the older per-item format (schema v1) are not replayed; the
  LLM runs and a v2 map replaces them.
- Extract maps expire after `CACHE_EXTRACT_TTL_DAYS` (default 7); `<=0`
  never expires them (kept until the failure-count delete).
  `CACHE_ENABLED=false` disables all caching.

## E2E Coverage

**Existing E2E coverage**

- [cli-extract-map-cache.test.js](../../test/e2e/cli-extract-map-cache.test.js)
  — partial: cold-then-warm happy path on a local fixture; list page cold
  with 3 rows then warm with 5 rows (no LLM); list warm run with an empty
  field falls back to the LLM and re-creates the map.

**Expected E2E coverage for full criteria**

- v1 to v2 re-create at CLI level (unit-covered today).
- Drift fallback and TTL expiry at CLI level (unit-covered today).
