# ibr Cheatsheet

Quick reference for daily use. Scannable in 30 seconds.

---

## Start

```bash
npm install @hop/ibr            # install
npm run browser:install         # install Playwright browser
ibr version                     # verify install
```

Optional Camoufox (default once installed; else Chromium, silently; Node >= 22.15):

```bash
npm i -g camoufox               # user install, not an ibr dependency
camoufox fetch                  # or: ibr browser pull camoufox (1.3 GB download)
ibr browser which               # channel: camoufox | (none) = bundled Chromium
```

Config: `.env` (copy from `.env.example`)

```env
AI_PROVIDER=openai              # openai | anthropic | google
OPENAI_API_KEY=sk-...
BROWSER_HEADLESS=false          # default true (headless); set false for a visible window
BROWSER_SLOWMO=100              # ms delay between actions (0 = fastest)
```

Point at a local / OpenAI-compatible endpoint (LM Studio, Ollama, vLLM):

```env
AI_PROVIDER=openai
OPENAI_BASE_URL=http://localhost:1234/v1
OPENAI_API_KEY=not-needed       # some local servers ignore this, but it must be set
AI_MODEL=your-local-model
```

---

## Run a Prompt

```bash
ibr "url: https://example.com
instructions:
  - click the submit button
  - extract the confirmation message"
```

Single-line shorthand (URL inferred):

```bash
ibr "go to https://example.com and extract the page title"
```

From stdin:

```bash
echo "url: https://example.com
instructions:
  - extract the h1" | ibr
```

---

## Verdict / Status Checks

Ask for a status token and ibr returns it as a structured verdict object instead
of scraped page text — handy for gating scripts and CI.

```bash
ibr 'url: https://example.com
instructions:
  - report PAGE_OK if the heading "Example Domain" is shown, or PAGE_FAILED'
# → extracted data contains: {"verdict":"PAGE_OK"}
```

Any `report/return/emit <UPPER_SNAKE token> …` instruction (`PAGE_OK`,
`LOGIN_FAILED`, `STATUS_GREEN`, …) triggers verdict mode. Ordinary "extract the
prices for each row" instructions are untouched.

---

## Progress Feedback (`--quiet`)

By default, multi-instruction runs print live per-instruction progress to
**stderr** (n/N + label + elapsed) so a long run never looks hung. It never
touches stdout, so pipelines are unaffected.

```bash
ibr "<prompt>"            # progress on stderr (spinner on a TTY)
ibr --quiet "<prompt>"    # silence progress
ibr -q "<prompt>"         # shorthand
```

---

## Skip Augmentations (`--raw`)

```bash
ibr --raw "<prompt>"                    # skip domain-specific augmentations
ibr --ignore-augmentations "<prompt>"   # same thing, long form
```

Use when a site-specific augmentation is interfering and you want the plain
resolver behaviour.

---

## Authenticated Sessions (`--cookies`)

Import live browser cookies — no manual export, no proxy.

```bash
ibr --cookies chrome "<prompt>"                  # all Chrome cookies
ibr --cookies arc:github.com "<prompt>"          # Arc, github.com only
ibr --cookies brave:app.example.com,api.example.com "<prompt>"
```

| Alias | Browser |
|-------|---------|
| `chrome` | Google Chrome |
| `brave` | Brave |
| `edge` | Microsoft Edge |
| `arc` | Arc (macOS) |
| `comet` | Comet / Perplexity (macOS) |
| `chromium` | Chromium (Linux / Windows) |

macOS: Keychain dialog appears on first use per browser — click **Allow**.

---

## Page Representation (`--mode`)

```bash
ibr --mode aria    "<prompt>"   # force ARIA tree (semantic SPAs, forms)
ibr --mode dom     "<prompt>"   # force DOM+XPath (canvas, legacy, shadow DOM)
ibr --mode visual  "<prompt>"   # screenshot + Set-of-Marks; vision-based element detection
ibr --mode auto    "<prompt>"   # default — auto quality-based; escalates aria → dom → visual
```

Auto escalation: in `--mode auto`, when the aria + dom text attempt fails (the model reports `"outcome": "not_found"`, or the action on a found element throws), ibr escalates to visual (screenshot + numbered overlays sent to LLM). Capped at `VISUAL_MAX_ESCALATIONS` (default 3). Visual uses vision tokens (~1000–2000/screenshot); prefer text modes for cost.

If the visual attempt errors, the error is absorbed and the instruction falls through to healing — so the run often still exits 0. The absorbed error is reported as a `visual.escalation_failed` NDJSON event and in `visualEscalationFailures` on the run, never only in the logs.

Element relocation: a returned descriptor that matches nothing on the page (e.g. a relabelled control) is re-asked once with a fresh snapshot, then tried visually (`--mode auto`), then offered to healing as a relocate hypothesis. Success emits an `element.relocated` NDJSON event `{step, from, to, via}` (`via`: `reask` / `visual` / `healing` / `narrowing`), only after the action succeeds; failure raises `ELEMENT_NOT_FOUND` naming both descriptors. Same page only, no navigation.

Always-heal: `not_found` on a click/fill/type/press (any mode) re-asks, heals, then raises `ELEMENT_NOT_FOUND`; an ambiguous match narrows to the one visible/enabled/editable candidate (exact accessible name first) or raises `ELEMENT_AMBIGUOUS`; hidden/disabled/inert targets are never acted on (hidden/disabled wait up to the action budget, inert/read-only fail after 3 s), also after a heal; a `wait` that is not a duration ("5", "500ms", "1 minute") is a yes/no condition (`WAIT_CONDITION_TIMEOUT`); an `extract` declaring `fields` (tool YAML `fields:` or SDK) that all come back empty raises `EXTRACT_EMPTY`; in a loop body a click whose target is gone after re-ask and healing ends the loop only from the 2nd iteration on (logged, `loop.ended` event), anything else fails; a fill the page swallowed (read back before and after) fails into healing, and a secret is never retried through a visual target; `--mode visual` re-asks and heals a missed mark too. Healer calls per instruction are capped by `IBR_HEAL_BUDGET` (default 3, up to 9 hypotheses at worst); a condition `wait` costs a model call per check (at most 7).

The model's `outcome` on an element-less reply decides whether escalation happens at all:

| `outcome` | Means | Auto-mode effect |
|-----------|-------|------------------|
| `found` | The reply carries the element(s) to act on | Normal action |
| `not_found` | Looked for the named element, it is not on the page — a genuine miss | Re-asks once first. `--mode auto` then escalates to visual, then healing; outside auto it goes straight to healing. Still unresolved: fails with `ELEMENT_NOT_FOUND` (never a skip) |
| `no_element_needed` | The step needs no element (page-level `scroll`, an optional action legitimately absent) | Skipped; no escalation, no vision call |
| _(absent / unrecognised)_ | The model said nothing | Skipped, exactly as before this field existed |

---

## Visual Debugging & Mode

### --annotate (disk sink)

```bash
ibr --annotate "<prompt>"                        # annotated PNG after each find step
ibr -a "<prompt>"                                # shorthand
ANNOTATED_SCREENSHOTS_ON_FAILURE=true ibr "..."  # auto-capture on any failure
```

Output: `/tmp/ibr-annotate-step-<N>-<ts>.png` / `/tmp/ibr-failure-step-<N>-<ts>.png`

### --mode visual + --annotate (both sinks)

```bash
ibr --mode visual --annotate "<prompt>"   # screenshot to LLM + disk (same marked frame)
```

The marked frame is both the model input AND written to `/tmp/…png` for inspection.

### What the visual path can perform

The visual path acts on a *mark* — a specific element or grid cell the model
picked out of the screenshot. Only `click`, `fill`, `type` and `press` mean
anything against a mark, so those are the only action types it performs.

Anything else — `scroll` above all — is **refused, not substituted**. A
page-level scroll needs no element, so a `scroll` arriving here has already
claimed a missing element target; scrolling to the model's guess, or
wheel-scrolling at a cell, would silently perform a *different* action than the
one asked for. Refusal is deliberate: earlier versions fell through to a click.

- Under explicit `--mode visual`, the refusal is **always** an
  `UNSUPPORTED_VISUAL_ACTION` error on stderr with a non-zero exit — element
  mark and grid cell alike, and before any screenshot or vision call is spent.
  Never a silent exit-0 skip: a run told to scroll something it cannot must say
  so, not report success having done nothing. The message names the offending
  action type, the instruction index, and the remedy.
- The run therefore **aborts at that instruction**: an instruction list mixing a
  `scroll` with other steps stops there and the later steps do not run. Run that
  instruction under `--mode auto`/`aria`/`dom` instead — a page-level scroll
  needs no element, so those modes perform it directly.
- Under `--mode auto`, a `scroll` never spends an escalation or a vision call —
  auto-escalation filters an unperformable type out before attempting it, and
  never raises `UNSUPPORTED_VISUAL_ACTION`: on the text path the user actually
  asked for, a page-level scroll is legitimate and keeps working.

### Grid cells honour the action type and its value

When no interactive elements are detected (canvas, unlabelled pages), the
overlay falls back to a labelled grid (`VISUAL_GRID`, default `8x8`). A grid
mark is a coordinate, not an element, so text entry clicks the cell centre to
focus it and then types on the keyboard:

| Action | On a grid cell |
|--------|----------------|
| `click` | Mouse click at the cell centre |
| `fill` / `type` | Click the centre to focus, then `keyboard.type(value)` |
| `press` | Click the centre to focus, then `keyboard.press(value)` |

A `fill`/`type`/`press` with no value is refused with `MISSING_ACTION_VALUE`
rather than degraded to a bare click — dropping the value silently and
reporting success is the worse outcome. State the text or key explicitly in the
instruction (e.g. `type 'hello' into the canvas field`).

---

## Daemon Mode (faster warm starts)

```bash
IBR_DAEMON=true ibr "<prompt>"   # start daemon + run (540ms warm vs 3800ms cold)
ibr --daemon "<prompt>"          # flag form
cat ~/.ibr/server.json           # port, pid, token
kill $(jq .pid ~/.ibr/server.json)  # stop daemon
```

---

## Secrets (`{{secret:NAME}}`)

```bash
export IBR_SECRET_SITE_PASSWORD="$(op read 'op://Private/Example/password')"   # only IBR_SECRET_* is readable
ibr "url: https://example.com/login
instructions:
  - fill the password field with {{secret:SITE_PASSWORD}}"
```

Model sees only the placeholder; ibr types the value locally; value is scrubbed from logs, cache, results, errors.
Unset `IBR_SECRET_NAME` -> `SECRET_MISSING` (names the placeholder, before any browser launch). Only placeholders
written in the task, in the step that uses them, resolve. Daemon: request body `"secrets":{"NAME":"..."}`
(`ibr --daemon` forwards it from your `IBR_SECRET_*` env; the daemon never reads its own).

## Head metadata

```bash
ibr snap --head <url>                  # raw <meta>, <link>, JSON-LD (no AI)
ibr --head-json head.json "<prompt>"   # alongside extracts ("-" = stdout)
# daemon: {"command":"task","args":["<prompt>"],"head":true} -> {extracts, head, ...}
```

## DOM Inspector (`ibr snap`)

Inspect page structure without AI or browser session.

```bash
ibr snap https://example.com              # simplified DOM JSON → stdout
ibr snap https://example.com --aria       # ARIA snapshot instead
ibr snap https://example.com -i           # interactive elements only
ibr snap https://example.com -d 5         # depth limit 5
ibr snap https://example.com -s "#main"   # scope to CSS selector
ibr snap https://example.com -a           # annotated screenshot → /tmp/ibr-dom-annotated.png
```

---

## Plain Renderer (`ibr render`)

Rendered DOM after JavaScript, as HTML. No AI, no simplifier; stdout is only the payload.

```bash
ibr render https://example.com                      # whole document → stdout
ibr render https://example.com --wait-for '#list'   # wait until #list is attached (survives redirects)
ibr render https://example.com -s 'main'            # outerHTML of the first match only
ibr render https://example.com -o page.html         # to a file (parents created), stdout empty
ibr render file:///tmp/r.html --settle-ms 0         # local file, skip the network-idle wait
ibr render https://example.com --timeout 10000 --json   # one deadline; JSON error on stderr
```

| Flag | Meaning |
|------|---------|
| `-o, --output <path>` | write to file instead of stdout |
| `-s, --selector <css>` | first match's outerHTML; no match → exit 5 |
| `--wait-for <css>` | wait until attached |
| `--timeout <ms>` | deadline for the whole run (default 30000) |
| `--settle-ms <n>` | network-idle cap after load / wait (default 3000, `0` = skip) |
| `--json` | error as `{"error":{...}}` on stderr |

| Exit | Meaning |
|------|---------|
| 0 | ok |
| 1 | internal error (incl. unwritable `-o`) |
| 2 | usage error |
| 3 | browser could not start |
| 4 | navigation failed (DNS, refused, unsafe port, missing file, HTTP ≥ 400) |
| 5 | not ready: `--wait-for` timeout, `-s` no match, `--timeout` passed |
| 130 / 143 | SIGINT / SIGTERM — browser closed first |

Default browser: bundled headless shell (not a signed app). Every exit closes it via `browser.close()`; nothing left running or in `$TMPDIR`.

---

## Tool Runner (`ibr tool`)

Run pre-packaged YAML-defined workflows.

```bash
ibr tool <name> [--param key=value ...]
ibr tool --list                           # list available tools
```

A `--param` key the tool does not declare is rejected (exit 1, `CONFIG_ERROR`,
message lists the valid params).

### Built-in Tools

| Tool | Required Params | Optional Params |
|------|----------------|-----------------|
| `web-search` | `query` | `count` (5) |
| `web-fetch` | `url` | `selector` |
| `trend-search` | `topic` | `region` (US), `period` (7d) |
| `github-search` | `query` | `type` (repositories), `count` (10) |
| `github-trending` | _(none)_ | `language`, `period` (daily), `count` (10) |
| `github-starred` | `username` | `query`, `count` (10) |
| `context7` | `library`, `question` | `version` |
| `arxiv` | `query` | `max_results` (5), `category` |
| `web-archive` | `url` | `date` (YYYYMMDD) |
| `wikipedia` | `topic` | `section`, `lang` (en) |
| `amazon` | `query` | `max_results` (5), `country` (com) |
| `ebay` | `query` | `max_results` (5), `sold` (false), `country` (com) |
| `npm` | `package` | — |
| `pypi` | `package` | — |
| `producthunt` | `query` | `max_results` (5) |
| `reddit` | `query` | `subreddit`, `sort` (relevance), `max_results` (5) |
| `hackernews` | `query` | `type` (story), `sort` (popularity), `max_results` (10) |
| `yahoo-finance` | `ticker` | — |
| `dockerhub` | `image` | `max_results` (5), `show_tags` (false) |

### Examples

```bash
ibr tool web-search --param query="playwright testing"
ibr tool github-trending --param language=go --param period=weekly
ibr tool context7 --param library=react --param question="how to use useEffect"
ibr tool arxiv --param query="attention transformer" --param max_results=3
ibr tool wikipedia --param topic=Playwright --param section=History
ibr tool yahoo-finance --param ticker=AAPL
ibr tool reddit --param query="rust async" --param subreddit=rust
```

### Custom Tool (YAML)

Place `.yaml` in `tools/` → available as `ibr tool <name>`:

```yaml
name: my-tool
description: "Short description"
params:
  - name: query
    description: "Search query"
    required: true
  - name: count
    default: "5"
url: "https://example.com/search?q={{query}}"
fields:                  # optional; enables EXTRACT_EMPTY
  - title
  - url
instructions:
  - extract the top {{count}} results with titles and URLs
```

A step whose placeholders all resolve empty/unset is dropped (optional-param steps
need no "if not empty" wording). `fields:` is a block list (`- title`); it makes an
all-empty extract fail with `EXTRACT_EMPTY`, and applies to single-extract tools only.

---

## robots.txt Compliance

```bash
ibr --obey-robots "<prompt>"         # abort if path disallowed
OBEY_ROBOTS=true ibr "<prompt>"      # env var form
```

---

## Version & Upgrade

```bash
ibr version                  # human-readable version
ibr version --short          # version only (scriptable)
ibr version --json           # JSON with node/platform info
ibr upgrade                  # check for updates
ibr upgrade --auto           # install if available
ibr upgrade --quiet          # suppress output
ibr upgrade preamble         # emit agent skill preamble fragment
```

Startup update check (stderr notice) runs only on an interactive terminal: skipped with
`IBR_NO_UPDATE_CHECK=1`, `CI` set, or stdout not a TTY. `ibr render` never checks.

---

## Key Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `AI_PROVIDER` | `openai` | `openai` / `anthropic` / `google` |
| `AI_MODEL` | _(provider default)_ | Override model (e.g. `gpt-4.1`) |
| `AI_TEMPERATURE` | `0` | 0–2; 0 = deterministic |
| `OPENAI_BASE_URL` | _(OpenAI cloud)_ | Point at an OpenAI-compatible endpoint (local model) |
| `BROWSER_HEADLESS` | `true` | `false` = show a visible window |
| `BROWSER_SLOWMO` | `100` | ms between actions |
| `BROWSER_TIMEOUT` | `30000` | ms per action |
| `BROWSER_SETTLE_MS` | `3000` | Max ms to wait for network idle after page load; `0` = skip |
| `BROWSER_CHANNEL` | _(camoufox if installed, else playwright-chromium)_ | `camoufox` / `playwright-chromium` / `brave` / `chrome` / `msedge` / `arc` / `comet` / `chromium` (system) |
| `BROWSER_ARGS` | — | Extra Chromium flags; ignored for Camoufox |
| `BROWSER_EXECUTABLE_PATH` | — | Explicit browser binary path (overrides `BROWSER_CHANNEL`) |
| `BROWSER_PROFILE` | `Default` | Browser profile to read cookies from: a profile dir name (`Profile 1`) or `last-used` (the browser's most recently used profile) |
| `AI_CALL_TIMEOUT_MS` | `120000` | Per-LLM-call cap in ms (`0` = off); hung call -> `AI_TIMEOUT` |
| `BROWSER_LAUNCH_TIMEOUT_MS` | `60000` | Launch-to-first-page cap in ms (`0` = off); hang -> `BROWSER_LAUNCH_TIMEOUT` |
| `EXECUTION_TIMEOUT_MS` | _(none)_ | Global cap on a run, in ms (e.g. `60000`) |
| `IBR_DAEMON` | `false` | Enable daemon mode |
| `IBR_STATE_FILE` | `~/.ibr/server.json` | Daemon state file path |
| `IBR_TOOL_BASE_URL` | _(unset)_ | `ibr tool`: swap scheme + host of the tool `url:` (path + query kept), e.g. `http://127.0.0.1:8080` for a local copy |
| `OBEY_ROBOTS` | `false` | Robots.txt compliance |
| `NDJSON_STREAM` | `false` | Also emit structured browser events (stderr) |
| `ANNOTATED_SCREENSHOTS_ON_FAILURE` | `false` | Auto-capture on failure |
| `IBR_WAIT_FOR_HUMAN_ALLOW_PIPED` | `false` | Allow "wait for me to …" to block on piped stdin |
| `VISUAL_AI_MODEL` | _(AI_MODEL)_ | Vision model for visual mode only (overrides AI_MODEL when vision-based) |
| `VISUAL_MAX_ESCALATIONS` | `3` | Auto-escalation cap (explicit --mode visual ignores) |
| `VISUAL_GRID` | `8x8` | Grid fallback dimensions (RxC format) |
| `IBR_LOG_DIR` | _(unset)_ | Write JSON file logs here; unset = no log files (never `logs/` in the cwd) |
| `IBR_NO_UPDATE_CHECK` | _(unset)_ | `1` = skip the startup update check (also skipped on CI / non-TTY stdout) |

Console logs (info/debug, colorized) go to **stdout** (`ibr render`: stderr); progress + structured
events go to **stderr**. Verbosity is `debug` unless `NODE_ENV=production` (then
`info`). See `.env.example` for the full ~40-var list.

---

## Pro Tips

### Pipe results into other tools

```bash
# Extract JSON → jq
ibr "url: https://hn.algolia.com/?q=rust&type=story
instructions:
  - extract top 10 stories with title, points, url" | jq '.[].title'

# Feed ibr output into ctxt
ibr tool web-search --param query="ibr playwright" | ctxt analyze --type text --hints "#research"

# Chain ibr → ibr via stdin
ibr tool arxiv --param query="LLM agents" | ibr "url: -
instructions:
  - summarise the key contributions of each paper"
```

### Scope cookies tightly to reduce noise

```bash
# Bad — imports thousands of cookies, may confuse AI context
ibr --cookies chrome "url: https://github.com ..."

# Better — only what's needed
ibr --cookies chrome:github.com "url: https://github.com ..."
```

### Snap first, automate second

```bash
# Inspect interactive elements before writing a prompt
ibr snap https://app.example.com -i -d 4

# Force dom mode on canvas/shadow-DOM apps
ibr snap https://figma.com --mode dom -i
```

### Combine snap + AI prompt for hard pages

```bash
# Capture the raw structure, pipe into an ibr prompt
ibr snap https://app.example.com -i | ibr "given this DOM:
$(cat -)
write ibr instructions to click the primary CTA"
```

### Daemon for high-frequency scripting

```bash
# Start daemon once; all subsequent calls are ~540ms
IBR_DAEMON=true ibr "url: https://example.com/step1 ..."
IBR_DAEMON=true ibr "url: https://example.com/step2 ..."

# Stop
kill $(jq .pid ~/.ibr/server.json)
```

### Structured output → CSV pipeline

```bash
ibr tool amazon --param query="mechanical keyboards" --param max_results=20 \
  | jq -r '.[] | [.title, .price, .rating] | @csv' \
  > keyboards.csv
```

### Batch tool runs with xargs

```bash
# Search arxiv for multiple topics in parallel
echo -e "LLM agents\ntransformer attention\nRAG retrieval" \
  | xargs -P3 -I{} ibr tool arxiv --param query="{}" --param max_results=3
```

### Debug a stuck flow with annotate + logs

```bash
ANNOTATED_SCREENSHOTS_ON_FAILURE=true \
  ibr --annotate "url: https://example.com ..." >ibr.log
# Console logs (debug detail included) go to stdout → ibr.log
# Review PNGs in /tmp/ibr-annotate-*.png
```

### Force a specific AI model per run

```bash
AI_MODEL=claude-opus-4-6 AI_PROVIDER=anthropic ibr "url: ... complex multi-step task"
AI_MODEL=gpt-4o ibr "url: ... quick extraction"
```

### NDJSON streaming for pipeline integration

```bash
# Events go to stderr — redirect stderr into the pipe (2>&1 1>/dev/null)
NDJSON_STREAM=true ibr "url: https://example.com ..." 2>&1 1>/dev/null \
  | jq -c 'select(.event == "extract")' \
  | while read line; do echo "$line" | process_event; done
```

```bash
# Stale plan detector: targets found again after the page changed
NDJSON_STREAM=true ibr "..." 2>&1 1>/dev/null \
  | jq -c 'select(.event == "element.relocated") | {step, from, to, via}'
```

### robots.txt as a gate in CI

```bash
# Fail fast if site disallows automation
OBEY_ROBOTS=true ibr "url: https://example.com ..." || exit 1
```

---

## Common Failure Modes

| Symptom | Fix |
|---------|-----|
| Element not found | Try `--mode dom`; use `ibr snap -i` to inspect interactives |
| Auth-gated page blocked | Add `--cookies <browser>` |
| macOS Keychain dialog | Click **Allow** when prompted |
| Browser DB locked | Close the browser and retry |
| AI timeout / empty response | Check API key; increase `BROWSER_TIMEOUT` |
| Wrong elements clicked | Use `--annotate` to visualise resolved elements |
| Prompt rejected (no URL) | Include `url:` field or a bare `https://` in prompt |
| robots.txt abort | Remove `--obey-robots` or target a different URL |
| `CONFIG_ERROR`: URL "current" needs a connected browser with an open page | `current` + `BROWSER_REUSE_PAGE=true` only reuse a tab in a browser attached via `BROWSER_CDP_URL`; open the page there (or fix `BROWSER_TAB_INDEX`), or pass a real URL |
| "No usable Chromium browser found" | Run `npx playwright install chromium`, or set `BROWSER_CHANNEL=chrome` (ibr auto-tries cached + system builds first) |
| "Camoufox is not available" | Only with `BROWSER_CHANNEL=camoufox`: `npm i -g camoufox && camoufox fetch`; package elsewhere → `CAMOUFOX_MODULE_PATH` |
| `camoufox fetch` fails with 403 | GitHub API rate limit on a shared IP; set `GITHUB_TOKEN` |
| First Camoufox run slow (8-14 s) | One-time host GPU probe per process; later launches ~0.6 s; daemon mode amortises it; `CAMOUFOX_CANVAS_NOISE=true` skips the probe (~2 s, canvas reads as privacy-hardened) |
| "wait for me to log in" hangs / errors when piped | Human-waits need a TTY; run interactively, or set `IBR_WAIT_FOR_HUMAN_ALLOW_PIPED=true` to wait on stdin. Page/element waits ("wait for the page to load") are timed waits — no TTY needed |
