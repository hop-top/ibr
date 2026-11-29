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
- As an integrator, I set `CACHE_EXTRACT_TTL_DAYS` (or `<=0` to disable) to
  bound how stale a map may get.

## Acceptance Criteria

- DOM-mode extract maps are keyed by URL, prompt, and a text-free structural
  DOM signature; `_x` refs never appear in output.
- Warm replay reads xpaths from the live page; output equals the cold run for
  unchanged layout; `map_reused` >= 1 and extract tokens are 0.
- Layout drift, selector miss, or empty value falls back to the LLM and
  re-creates the map.
- Extract maps expire after `CACHE_EXTRACT_TTL_DAYS` (default 7); `<=0`
  disables them. `CACHE_ENABLED=false` disables all caching.

## E2E Coverage

**Existing E2E coverage**

- [cli-extract-map-cache.test.js](../../test/e2e/cli-extract-map-cache.test.js)
  — partial: cold-then-warm happy path on a local fixture.

**Expected E2E coverage for full criteria**

- Drift fallback and TTL expiry at CLI level (unit-covered today).
