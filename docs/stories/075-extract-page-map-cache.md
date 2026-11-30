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
- As an automated workflow running the default `auto` mode, a repeated extract
  replays its map too: `auto` builds maps via the DOM prompt when none replays;
  `--mode aria` replays existing maps but never builds one.
- As an automated workflow, a repeated extract on a list page replays even
  when the number of rows changed, still with no LLM call.
- As an integrator, I set `CACHE_EXTRACT_TTL_DAYS` (`<=0` = never expire) to
  bound how stale a map may get.
- As an automated workflow, I opt in to layout families so `/item/456` reuses
  the map built for `/item/123` after one verifying LLM run.
- As an integrator, I see `map_family_reused` in `--stats-json` to tell family
  reuse from same-URL reuse.

- As an automated workflow, an extract with a list-valued field (tags,
  authors) replays from cache and returns the array, even when the element
  count differs per row.
- As an integrator, I see why a map was not stored or replayed, in the log and
  as `map_skipped` in `--stats-json`.
- As an automated workflow, a map is still built when the model omits `_x`
  refs: values are matched to the live DOM by exact equality (unique node, or
  one per row); ambiguous values skip with `ref_ambiguous`, never a guess.
  `map_refs_inferred` shows how many fields were resolved this way.

## Acceptance Criteria

- DOM-mode extract maps are keyed by URL, original task text + extract-step ordinal (not the LLM-rewritten instruction), and a text-free structural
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
  row. A row with an empty field, or zero rows, falls back to the LLM; the map
  is re-created only if the LLM's values are all reproducible from the DOM.
- Maps stored under an older schema version are not replayed; the LLM runs
  and a current-version map replaces them.
- Fields whose value comes from an attribute (img `title`/`alt`, a `href`, ...)
  are recorded with that attribute at build time and replay reads it, so a warm
  run needs no LLM. List row templates record the attribute per field and
  require every row to agree; otherwise the map is per-item.
- A field value that matches neither its node's text nor any attribute
  (exact, whitespace-collapsed) yields no map: the LLM runs every time, with no
  wasted replay or rebuild.
- Extract maps expire after `CACHE_EXTRACT_TTL_DAYS` (default 7); `<=0`
  never expires them (kept until the failure-count delete).
  `CACHE_ENABLED=false` disables all caching.
- Layout families are off unless `--extract-family` or `CACHE_EXTRACT_FAMILY=1`
  (`--no-extract-family` wins over the env var). Off: no family reads or writes.
- Family key = origin + URL pattern + original task text (URL masked) + extract-step ordinal + structural signature. Only
  digit, UUID, ISO-date and long-id segments wildcard; slugs, locales and
  versions stay literal; no wildcard => no family.
- Lookup: exact map first; family only when the exact map is absent or its
  signature differs. Family replay is strict (signature equality, non-empty
  values).
- Probation: first reuse on a URL other than the creator replays AND runs the
  LLM. Equal (item count and order; per item, field count and value multiset
  after trim/whitespace collapse; field names ignored) => verified; else family deleted and the LLM result used. Probation counts as a
  miss, bumps neither `map_reused` nor `map_family_reused`. Probation match
  returns replayed values under stored field names (exact map re-keyed by
  value; ambiguous duplicates => no exact map); mismatch returns the LLM result
  with the LLM's key names.
- Verified reuse: 0 extract tokens, `map_reused` +1, `map_family_reused` +1,
  no exact entry written. Family replay failure strikes only the family entry
  (3 strikes delete).

- Source resolution reads node text and attributes (base attrs, `datetime`,
  `value`, `aria-valuenow/text`, `data-*` sorted) from the live DOM, falling
  back to the simplified tree only when no live read is possible; a value found
  only in an attribute is stored as `{xpath, attr}`. Independent of
  `--value-attrs`, which only widens what the LLM sees.

- List-valued fields: `_x` may hold an array of refs (one per element, value
  order) for an array-valued field. Each element resolves like a scalar (exact
  match on text or attribute); a count mismatch, scalar/array ref mismatch or
  empty array yields no map. Per-item maps store ordered sources and replay
  reads each (fixed count). Row templates store a repeated sub-selector
  (`each`) only when, in every row, the elements are 2+ same-tag siblings in
  document order and ALL siblings of that tag; replay then accepts any count
  >= 1 per row. Otherwise equal counts and paths give fixed per-index sources,
  else per-item. Every element must be non-empty; replay output keeps arrays.
- Probation compares array values as ordered, element-normalized lists inside
  the per-record multiset; re-keying by stored names carries array refs.
- Skip reasons: every map not stored or not replayed logs an info line
  `extract map skipped (step N): <code>: <detail>` (per-field detail at debug,
  stderr with `--stats-json -`) and adds `{step, reason}` to `map_skipped` in
  `--stats-json` / daemon `stats` (additive; `schemaVersion` stays 1). A plain
  first run with no stored map is not a skip. Codes are documented in the
  README ("Why a map was skipped").

- Ref inference: a field with a missing, invalid or mismatching `_x` is resolved by exact
  (whitespace-collapsed) match of own text / kept attribute over the live DOM.
  Accepted: one candidate not claimed by another record, or, with several
  candidates, one same-tag row per record in record order. Values under 3
  characters are accepted only when row-aligned; duplicates and misaligned
  rows give `ref_ambiguous`.

## Task Plan Cache (warm runs reach 0 LLM calls)

The task-parse call is cached (`plan` cache type) so a warm run replays both
plan and extract maps with no LLM call. Key: whitespace-normalized task text,
provider/model, parser-prompt hash, ibr version. TTL `CACHE_PLAN_TTL_DAYS`
(default 7, `<=0` never). Invalid cached plans are dropped and re-parsed once.
Stats: `plan: {cached, calls, tokens}`; `tokenUsage` is still the total.
Covered by `test/unit/Operations.plan-cache.test.js` and the "fully warm run"
case in `cli-extract-map-cache.test.js`.

## E2E Coverage

**Existing E2E coverage**

- [cli-extract-map-cache.test.js](../../test/e2e/cli-extract-map-cache.test.js)
  — partial: cold-then-warm happy path on a local fixture; list page cold
  with 3 rows then warm with 5 rows (no LLM); list warm run with an empty
  field falls back to the LLM (no map stored); layout family: create on
  `/item/1`, probation on `/item/2`, verified reuse on `/item/3` with no LLM;
  `--no-extract-family`, default-off, and a different layout fall back to the
  LLM; env var enables; `<time datetime>` fixture: cold map + warm replay
  with and without `--value-attrs`.
- [cli-extract-list-fields.test.js](../../test/e2e/cli-extract-list-fields.test.js)
  — tag lists per row: cold then warm with different tag counts (arrays,
  no LLM); a value matching no node gives `map_skipped` and a stderr reason
  line.
- [cli-extract-ref-inference.test.js](../../test/e2e/cli-extract-ref-inference.test.js)
  — values without `_x`: cold map built (`map_refs_inferred`), warm replay with
  no LLM call; generic value and duplicate-text page give `ref_ambiguous`.

**Expected E2E coverage for full criteria**

- v1 to v2 re-create at CLI level (unit-covered today).
- Drift fallback and TTL expiry at CLI level (unit-covered today).
