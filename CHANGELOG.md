# Changelog

All notable changes to `ibr` are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) / [Conventional Commits](https://www.conventionalcommits.org/).

---

## [Unreleased]

### Added

- **`ibr render <url>`**: plain renderer. Writes the rendered DOM
  (`page.content()`, attributes kept; no AI, no simplifier) to stdout, or to a
  file with `-o`. `-s <css>` writes the first match's `outerHTML`;
  `--wait-for <css>` waits until attached (survives navigations);
  `--timeout <ms>` bounds the whole run; `--settle-ms <n>` per call; `--json`
  for the `{"error":{...}}` envelope on stderr. `http`, `https` and `file`
  targets. stdout carries only the payload; logs go to stderr. Own exit codes:
  0 ok, 1 internal, 2 usage, 3 browser could not start, 4 navigation failed
  (HTTP status >= 400 included), 5 not ready (`WAIT_TIMEOUT`,
  `SELECTOR_NOT_FOUND`, `TIMEOUT`), 130/143 on SIGINT/SIGTERM. Every exit path
  closes the browser through `browser.close()` (Playwright's signal handlers
  off); default browser is the bundled headless shell; macOS warning for a
  signed Chrome-family app.
- **`IBR_NO_UPDATE_CHECK=1`** skips the startup update check. It is also
  skipped when `CI` is set or stdout is not a terminal.
- **`IBR_LOG_DIR`**: directory for JSON file logs.

- **Secret placeholders**: `{{secret:NAME}}` in a task is filled/typed from env var
  `IBR_SECRET_NAME` (only that prefix is readable) locally at the Playwright call; the model, plan/action caches, logs, NDJSON
  stream, observability buffer, extracts, daemon responses and error messages only
  ever see the placeholder (resolved values are redacted everywhere). Unset `NAME`
  fails fast with `SECRET_MISSING` before any browser launch; only placeholders
  written in the task, in the step that uses them, resolve (`SECRET_NOT_ALLOWED`
  otherwise); values under 4 chars are refused. Daemon `POST /command` takes
  `secrets` (the daemon never reads its own env); `ibr --daemon` forwards them
  from the caller's `IBR_SECRET_*`. Tool steps keep
  `{{secret:...}}` verbatim.
- **Head metadata**: `ibr snap --head`, `--head-json <path|->` and daemon
  `{"head":true}` return every `<meta>`, `<link>` and JSON-LD body of the loaded page
  (no second fetch, no AI). JSON-LD capped at 64 KiB per body / 256 KiB total
  (`IBR_HEAD_JSONLD_MAX_BYTES`, `IBR_HEAD_JSONLD_TOTAL_MAX_BYTES`).
- **Task plan cache**: the task-parse LLM call is cached by exact task text
  (whitespace-normalized) + provider/model + parser-prompt hash + ibr version,
  so a fully warm run (plan + extract maps) makes 0 LLM calls. TTL
  `CACHE_PLAN_TTL_DAYS` (default 7, `<=0` never). Invalid cached plans are
  dropped and re-parsed once. `--stats-json` and daemon `stats` gain `plan:
  {cached, calls, tokens}` (additive; `tokenUsage` stays the total).
- **Extract maps no longer depend on `_x`**: when the model omits or botches a
  field's source ref (including a ref to the wrong node), ibr resolves it by exact value search over the live DOM
  (unique match, or one-per-row on list pages). Ambiguous values (and values under 3 chars unless row-aligned) skip
  with new `map_skipped` reason `ref_ambiguous`. New `map_refs_inferred` run
  stat counts inferred fields. DOM extract prompt now states `_x` is required
  for every field.
- **`--value-attrs` / `DOM_VALUE_ATTRS=1`** (`--no-value-attrs` overrides; also
  `ibr snap --value-attrs`): DOM view keeps `datetime`, `value`,
  `aria-valuenow`, `aria-valuetext` and up to 10 `data-*` (values <=200 chars)
  per element so attribute-only values (timestamps, prices) are readable. Off by
  default; extra prompt tokens. Extract-map source resolution now reads node
  text and attributes from the live DOM (simplified-tree fallback), so
  `datetime`/`value`/`data-*` fields map and replay with or without the flag.
- **Per-LLM-call timeout** (`AI_CALL_TIMEOUT_MS`, default 120000, `0` disables):
  a hung model call aborts and fails with machine-readable `AI_TIMEOUT`; not
  retried. Optional `AI_MAX_OUTPUT_TOKENS` caps completion tokens per call.
- **Camoufox backend** (`BROWSER_CHANNEL=camoufox`, kind `firefox-launch`):
  patched Firefox with fingerprint spoofing, driven in-process through a
  user-installed `camoufox` package. Not an ibr dependency.
- **`playwright-chromium` channel**: Playwright's bundled Chromium by name
  (`chromium` stays system Chromium).
- `ibr browser pull camoufox` runs camoufox's own fetch; `ibr browser which` and
  `ibr browser list` report the Camoufox install.
- `augmentation.script_isolated` stderr event: rule scripts on Camoufox run in
  an isolated world.
- Gated e2e suite `BROWSER_E2E=camoufox`; engine parity harness
  `test/e2e/engine-parity/run.js`. See `docs/testing-camoufox.md`.
- New env vars: `CAMOUFOX_MODULE_PATH`, `CAMOUFOX_EXECUTABLE_PATH`.

- **`--stats-json <path>`**: machine-readable run stats (`schemaVersion` 1:
  `tokenUsage`, `cache {hits,misses,created}`, `map_created`, `map_reused`).
  `-` writes to stdout. Daemon `/run` response adds `stats`.
- **Extract page-map cache** (DOM mode): extract maps field to xpath, keyed by
  URL + prompt + text-free structural DOM signature. Warm runs replay xpaths
  from the live page, skip the LLM; fall back to the LLM and re-create the map
  on drift, miss, or empty values.
- **Extract page-map row templates**: list pages store a row template
  (container, row tag, row-relative field paths) instead of per-item xpaths, so
  a warm run replays on a different row count. Row-count-tolerant signature
  collapses runs of identical sibling rows. Replay is strict: at least one row
  and every field non-empty in every row, else LLM fallback and re-create.
- **Extract maps: attribute-valued fields**: a field whose value comes from a
  node attribute (img `title`/`alt`, a `href`, ...) is recorded with that
  attribute at build time and replayed from it, instead of replaying empty and
  rebuilding every run. A value matching neither node text nor an attribute
  stores no map. Map schema is now v3; older entries are re-created on first use.
- **Extract maps: list-valued fields**: `_x` accepts an array of refs for
  array-valued fields (tags, authors, bullet points); the map stores ordered
  per-element sources and replay returns arrays. Row templates store a repeated
  sub-selector only when every row extracted ALL same-tag siblings, so element
  counts may differ per row on a warm page; otherwise fixed per-index sources.
  Probation compares arrays as ordered lists.
- **Extract maps: skip reasons**: every map not stored or not replayed logs one
  `extract map skipped (step N): <code>: ...` info line (per-field detail at
  debug) and adds `{step, reason}` to the new additive `map_skipped` field of
  `--stats-json` and daemon `stats` (`schemaVersion` stays 1).
- **Extract layout families** (opt-in, `--extract-family` / `CACHE_EXTRACT_FAMILY=1`;
  `--no-extract-family` overrides): URLs sharing a pattern (numeric / uuid / date
  / long-id segments become wildcards) and a structural signature share an
  extract map. First reuse on another URL is a probation run (LLM + compare);
  verified families skip the LLM. New stat `map_family_reused` (subset of
  `map_reused`).
- Family probation compares values only (per-item multiset); LLM key-name
  variance no longer deletes a family. Probation match and verified
  reuse output the stored map's field names; probation mismatch keeps the LLM's.
- New env var: `CACHE_EXTRACT_TTL_DAYS` (default 7; `<=0` never expires extract maps).

- **Browser-manager subsystem** (track: adopt-lightpanda). New `src/browser/`
  module replaces the narrow `src/utils/browserChannel.js` with a resolution
  chain, managed cache, and lifecycle dispatch.
- **Lightpanda support** via `BROWSER_CHANNEL=lightpanda` (aliases `panda`,
  `lp`). Auto-downloads stable/nightly releases from GitHub; spawns the child
  process and connects via Playwright CDP. Three lifecycle modes: connect-only
  (`BROWSER_CDP_URL`), daemon-owned, one-shot.
- **`ibr browser` CLI subcommand group**: `list`, `pull`, `prune`, `which`
  for cache management and resolver debugging.
- **Self-healing capability manifest**: records known-broken lightpanda flows
  when `BROWSER_FALLBACK` succeeds; `BROWSER_STRICT=true` refuses pre-launch
  if entries exist for the current version.
- **Gated e2e suite**: `BROWSER_E2E=lightpanda` enables 6 happy-path scenarios.
  See `docs/testing-lightpanda.md`.
- New env vars: `BROWSER_CDP_URL`, `BROWSER_VERSION`, `BROWSER_DOWNLOAD_URL`,
  `BROWSER_FALLBACK`, `BROWSER_STRICT`, `BROWSER_REQUIRE_CHECKSUM`,
  `LIGHTPANDA_TELEMETRY`.

### Changed

- **No `logs/` in the working directory**: file logs are written only when
  `IBR_LOG_DIR` is set. Without it, uncaught errors still reach stderr and exit 1.
- **Default browser**: with no browser configured, ibr runs Camoufox when it is
  installed and Playwright's bundled Chromium otherwise, silently.
  `browser.resolved` carries `"channel":"camoufox"` on the Camoufox default path.
- `BROWSER_ARGS` applies to Chromium-family launches only.
- Daemon startup wait: 30 s when the env resolves to Camoufox, 8 s otherwise.
- Playwright pinned to 1.62.1.
- DOM-mode extract prompt now asks the model for per-field source refs (`_x`);
  refs are stripped from output.
- `--stats-json -`: all logger output routed to stderr so stdout is the stats
  JSON alone.

- `src/utils/browserChannel.js` is now a thin shim delegating to the new
  resolver. Public API unchanged.
- `src/server.js`, `src/index.js`, `src/commands/snap.js` direct
  `chromium.launch()` call sites migrated to `resolveBrowser(env)`.

### Security

- **SEA build: Node tarball integrity**: the downloaded self-contained Node
  tarball is verified against nodejs.org `SHASUMS256.txt.asc`, a clearsigned
  file checked with system `gpg` against vendored active Node.js release keys
  (fingerprint allowlist; signer logged). Only gpg-verified text is parsed,
  then the tarball sha256 is compared. Missing `gpg`, fetch failure, bad
  signature, or an unlisted signer fails the build and deletes the tarball.
  `scripts/refresh-node-release-keys.mjs` updates the keys.

### Fixed

- **SEA build: cached-runtime log reason**: a rejected cached Node runtime now
  logs the real cause (`missing sidecar`, `version mismatch (cached vX, want
  vY)`, `platform/arch mismatch`, `not runnable`) from the same logic that
  decides reuse; a missing sidecar no longer reads as a version mismatch.
- **SEA build runtime cache**: `scripts/sea.mjs` reused `dist/.node-sea-bin` without checking its version, embedding a stale Node. Cache now verified (`--version` probe + version/platform/arch sidecar); mismatch or unrunnable re-downloads. Build logs the embedded runtime.

- **Indefinite hang after `Launching browser`**: only Playwright's process-start
  step was bounded; the protocol calls after it (context/page creation), CDP
  connect and camoufox setup were not, so a wedged browser stalled ibr forever.
  New `BROWSER_LAUNCH_TIMEOUT_MS` (default 60000, `0` disables) bounds the whole
  launch-to-first-page phase: the browser child is killed and ibr exits 1 with
  `BROWSER_LAUNCH_TIMEOUT`, naming the step in progress, the resolved
  channel/executable, and the tail of the browser's stderr.
- **Extract page-map cache in default `auto` mode**: maps were only looked up and
  built when the chosen representation was DOM, so default runs on ARIA-quality
  pages never replayed (every extract paid an LLM call). Replay (exact, then
  family) now runs in dom, aria and auto modes; `auto` sends extract steps with
  the DOM prompt (`_x` refs) when no map replays, so a map is built (first run
  carries DOM-prompt tokens; later runs 0). Forced `--mode aria` keeps the ARIA
  prompt and replays only.

- `tokenUsage` (`--stats-json`, daemon results, token usage logs) always
  reported 0: provider read `usage.promptTokens`/`completionTokens`; ai@7
  returns `inputTokens`/`outputTokens`.

### Deprecated

- `LIGHTPANDA_WS` env var — use `BROWSER_CDP_URL` instead. Emits a warning
  on use.

### feat

- **`ibr tool` subcommand — YAML-defined browser tools (T-0002)**
  - `src/commands/tool.js` — YAML loader, param interpolator, prompt builder.
  - `tools/web-search.yaml` — search engine results tool (T-0003).
  - `tools/web-fetch.yaml` — direct URL fetch + content extraction tool (T-0004).
  - `ibr tool <name> [--param k=v ...]` — load tool, interpolate, run via std path.
  - `ibr tool --list` — list available tools; no browser/AI key required.
  - Missing required param → non-zero exit with clear error.
  - Unknown tool → non-zero exit with "Tool not found" message.
  - Story: `docs/stories/040-tool-subcommand.md`.

### test

- **Tier 3 LLM-as-judge for extraction quality (T-0016)**
  - `src/judge/QualityJudge.js` — holistic 0-10 scoring via LLM judge.
  - `src/judge/ReportGenerator.js` — quality report + markdown summary generation.
  - `src/commands/judge-e2e.js` — `npm run judge:e2e` CLI; exits 1 if mean < threshold.
  - `test/judge/judge.test.js` — 24 unit tests (all AI mocked).
  - `--validate` mode: 3-run variance check. `--threshold` configurable (default 7).
  - Story: `docs/stories/024-llm-judge.md`.

- **Tier 2 E2E AI-agent fixture testing (T-0015)**
  - `test/e2e/fixtures.test.js` — runs all fixtures through real Playwright + real AI.
  - `test/e2e/helpers/structuralMatcher.js` — shape comparison with 10% number tolerance.
  - `test/e2e/helpers/resultRecorder.js` — per-fixture result JSON writer.
  - `test/unit/e2e/structuralMatcher.test.js`, `resultRecorder.test.js` — 24 unit tests.
  - `package.json`: `test:e2e` (all) + `test:e2e:fast` (@fast subset) scripts.
  - Result files in `test/results/e2e/<category>-<name>.json` for T-0016 LLM judge.
  - Story: `docs/stories/023-e2e-fixture-testing.md`.

### refactor

- **Removed dead `validateAIResponse` function (T-0027)**
  - `src/utils/validation.js` — deleted unused function; no callers existed.
  - `test/unit/utils/validation.test.js` — removed corresponding dead tests.
  - No user-facing behaviour change.

### feat

- **High-precision AI-actionable error messages (T-0013)**
  - 29 error strings rewritten across 8 source files; no logic changes.
  - Every error is self-contained: what failed + why + concrete next step.
  - Element resolution failures include `ibr snap <url> -i` and `@refs` hint.
  - Action failures include `hidden, disabled, or covered` diagnosis hint.
  - AI parse failures suggest `AI_TEMPERATURE=0` and prompt format corrections.
  - Config/flag errors include bad value, accepted range/set, Usage, Example.
  - Story: `docs/stories/021-high-precision-errors.md`.
  - Tests: unit coverage added for all new error paths in
    `snap.parse.test.js`, `index.flags.test.js`,
    `Operations.instructions.test.js`, `ai/provider.test.js`.
  - E2E: `test/e2e/cli-errors.test.js` validates high-precision output for
    missing prompt, missing snap URL, bad `AI_TEMPERATURE`, malformed AI JSON,
    missing `--cookies` value.

- **Annotated screenshots for visual debugging (T-0009)**
  - `--annotate` / `-a` CLI flag: captures full-page PNG after each element-resolution
    step; overlays show red bounding boxes labeled `@e1`/`@c1` etc.
  - Output path: `/tmp/ibr-annotate-step-<N>-<ts>.png`.
  - `ANNOTATED_SCREENSHOTS_ON_FAILURE=true` env var: auto-captures on any
    action failure; path `/tmp/ibr-failure-step-<N>-<ts>.png`; non-fatal.
  - `src/services/AnnotationService.js` — pure DOM overlay injection via
    `page.evaluate`; no image-library dep. Path validation (must be `/tmp` or
    `cwd`). Bbox fetched in parallel batches ≤50. Cleanup always runs (finally).
  - CSP errors caught + logged as warnings; execution continues without screenshot.
  - Off-screen / hidden elements (null bbox) silently skipped.
  - Story: `docs/stories/021-visual-debugging.md`; ACs also added to
    `docs/stories/006-debug-observability.md`.

- **Daemon mode — persistent browser for fast warm invocations (T-0012)**
  - Opt-in: `IBR_DAEMON=true` or `--daemon` flag; stateless flow unchanged by default.
  - `src/server.js` — Node.js HTTP daemon: Chromium + Operations stay alive 30 min;
    random port, localhost-only, UUID Bearer token, atomic state file `~/.ibr/server.json`.
  - `src/daemon.js` — CLI client: `ensureServer()` + `sendCommand()`; auto-restarts on
    stale PID or failed health check; retries once on `ECONNREFUSED`.
  - `GET /health` (no auth) → `{status, uptime, pid}`.
  - `POST /command` (Bearer required) → plain-text result or JSON error with hint.
  - Latency: ~540 ms warm vs ~3800 ms cold.
  - `npm run server` — start daemon manually.

### Changed

- **Page representation: quality-based aria/dom auto-selection (T-0005 rev)**
  - `Operations.#getPageContext()` captures an ARIA snapshot then scores its
    quality before committing to a mode; no longer a simple size-only threshold.
  - Quality check (`assessQuality`) counts unnamed interactive elements
    (`- button ""`, `- link ""`) and computes a sparsity ratio. If more than
    40% of interactive elements are unnamed, the snapshot is too sparse for
    reliable AI targeting → falls back to `DomSimplifier`.
  - Full fallback criteria (auto mode):
    - `sparsityRatio > 0.4` → dom (`sparse (N.NN)`)
    - snapshot > 50 000 chars → dom (`size`)
    - snapshot empty / null → dom (`empty`)
    - otherwise → aria
  - Logged output: `'using aria mode'` / `'falling back to dom mode: <reason>'`.

- **`--mode aria|dom|auto` CLI flag**
  - Users can override auto-selection per invocation.
  - `--mode aria` — always use ariaSnapshot (skip quality check).
  - `--mode dom` — always use DomSimplifier (canvas apps, legacy table-soup).
  - `--mode auto` — default; quality-based selection described above.
  - Invalid value exits with error message listing valid options.

- **`src/utils/ariaSimplifier.js`** updated with:
  - `assessQuality(snapshot)` — returns `{ sparsityRatio, tooLarge, empty }`.
  - `selectMode(snapshot, forcedMode)` — encapsulates all selection logic;
    returns `{ mode, reason }`.
  - Exported constants `SIZE_THRESHOLD` (50 000) and `SPARSITY_THRESHOLD` (0.4).

- **Element descriptor format** (unchanged from T-0005 base)
  - ARIA path: AI returns `{role, name}`; resolved via `getByRole` → `getByLabel`
    → `getByText` → `getByPlaceholder`.
  - DOM path: AI returns `{x: index}`; resolved via XPath table in `DomSimplifier`.

### feat

- **`ibr snap` subcommand** — on-demand DOM inspection without writing a full task.
  - `ibr snap <url>` — outputs simplified DOM JSON to stdout (`=== DOM Tree ===`)
  - `ibr snap --aria <url>` — outputs Playwright `ariaSnapshot()` YAML (`=== ARIA Snapshot ===`)
  - `ibr snap --aria -i <url>` — ARIA snapshot filtered to interactive elements
    (role + non-empty name)
  - `-i` — interactive only: dom → xpath-indexed nodes; aria → role+name lines
  - `-a` — annotated screenshot with orange outlines → `/tmp/ibr-dom-annotated.png` (dom only)
  - `-d <N>` — depth limit; truncate tree at level N (dom only)
  - `-s <selector>` — scope tree to a CSS selector subtree (dom only)
  - `-a`, `-d`, `-s` are DOM-only; not compatible with `--aria`
  - Flags are composable; e.g. `ibr snap <url> -i -s "nav" -d 3 -a`

- **Snapshot diffing** — automatic ~85% token reduction in loop workflows.
  - `SnapshotDiffer` works in both dom and aria modes
  - dom mode: tracks up to 5 snapshots keyed by XPath; sends added/removed/modified nodes
  - aria mode: line-based set diff of `ariaSnapshot()` YAML; keyed by role+name
  - Falls back to full snapshot on navigation, >50% node/line churn, 5-min staleness,
    or mode mismatch between stored and current snapshot
  - No user configuration required

### refactor

- **`SnapshotDiffer` — mode-aware diffing** — extended from DOM-only to support aria mode.
  - `captureSnapshot(snap, xpaths, mode)` — accepts `'dom'` or `'aria'` mode parameter
  - `computeDiff(curr, currXpaths)` — branches on stored mode; aria uses line-set diff
  - Mode mismatch (stored dom vs current aria or vice versa) forces full snapshot
  - Replaces single-mode DOM-only implementation with unified mode-aware design

- **`DomSimplifier` options** — new `{ selector, maxDepth }` constructor options used
  by the `dom` subcommand.

### Internal

- `Operations.#getPageContext()` passes `this.mode` (from CLI flag) to
  `selectMode`; returns `{ context, domTree, isAria }`.
- `Operations` constructor accepts `options.mode`; defaults to `'auto'`.
- `index.js` parses `--mode` flag via `parseCliFlags()`; validates against
  `VALID_MODES = new Set(['aria', 'dom', 'auto'])`.

### Impact on users

Prompt language unchanged — describe elements in plain English as always.
Auto mode behaves conservatively: only uses ARIA when the snapshot is high
quality. Sites that previously returned sparse ARIA trees now get DOM mode
automatically. Use `--mode aria` to force ARIA if you prefer to override.

---

### Fixed

- Extract map cache key built from the original task text + extract-step
  ordinal instead of the LLM-rewritten instruction; paraphrase between runs no
  longer causes a warm miss and map rebuild.

## Earlier history

Pre-CHANGELOG. See `git log` for full commit history.
