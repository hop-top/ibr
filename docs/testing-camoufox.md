# Testing Camoufox end-to-end

The Camoufox backend (`BROWSER_CHANNEL=camoufox`, and the implicit default when
Camoufox is installed) is covered by a **gated** e2e suite that drives the real
browser: resolve, launch, navigate, extract, close.

Off by default. `pnpm test`, `pnpm run test:unit` and `pnpm run test:e2e` skip it
unless `BROWSER_E2E=camoufox` is set. The rest of the suite is pinned to
`BROWSER_CHANNEL=playwright-chromium` (`test/vitest.config.js`), so a host with
Camoufox installed runs the same default suite as one without.

## Prerequisites

- Node >= 22.15 (older Node: Camoufox reads as not installed)
- `camoufox` package + a fetched build, installed by you:

```sh
npm i -g camoufox
camoufox fetch              # or: ibr browser pull camoufox
```

- `camoufox fetch` downloads 1.3 GB (2.7 GB on disk with the fingerprint model)
  through the anonymous GitHub API; on a shared IP it can fail with `403`. Set
  `GITHUB_TOKEN` and retry.
- A global install is found from a checkout (Node binary prefix, npm prefix
  env, platform defaults). Installed elsewhere: set `CAMOUFOX_MODULE_PATH` to
  the package dir.
- Check: `node src/index.js browser which` → `camoufox: <version> (<binary>)`

The suite never downloads Camoufox. Missing install with the gate set → the
suite fails in `beforeAll` with the install commands.

## Running the gated suite

```sh
BROWSER_E2E=camoufox \
  node node_modules/vitest/vitest.mjs run \
    --config test/vitest.config.js \
    test/e2e/camoufox.happy-path.test.js
```

Or the whole e2e directory with the gate: `BROWSER_E2E=camoufox pnpm run test:e2e`.

## Environment variables

| Variable | Purpose |
|----------|---------|
| `BROWSER_E2E=camoufox` | **Required.** Opt-in gate. Anything else → suite skipped |
| `CAMOUFOX_MODULE_PATH` | Optional. `camoufox` package dir when a bare import cannot find it |
| `CAMOUFOX_EXECUTABLE_PATH` | Optional. Camoufox binary to launch instead of the fetched build |
| `CAMOUFOX_CANVAS_NOISE` | Optional. `true` skips the host GPU probe launch (faster start, canvas reads as privacy-hardened) |

Skipped on `win32`.

## What it validates

1. **Explicit channel** — `BROWSER_CHANNEL=camoufox` → `resolveBrowser()` →
   launch → goto a static fixture (`test/helpers/staticServer.js`) → read title,
   text, Firefox user agent → close. `browser.resolved` reports
   `channel: "camoufox"`, `kind: "firefox-launch"`; handle `kind` is
   `firefox-launch`.
2. **Implicit default via the CLI** — no `BROWSER_CHANNEL`, AI from the fake
   OpenAI-compatible server (`test/helpers/fakeAIServerE2E.js`): extraction
   succeeds on Camoufox, `browser.resolved` is the Camoufox default record,
   no Camoufox text (fetch / cleanup / patch notices) on stdout.

Launch timeout is 30 s: the first Camoufox launch per process runs a host GPU
probe launch first (8-14 s measured on macOS arm64).

## Engine parity harness

Not a test file; a script comparing probe results on bundled Chromium and
Camoufox (needs network, public fixture sites):

```sh
node test/e2e/engine-parity/run.js /tmp/parity-matrix.json
# or PARITY_MATRIX_OUT=/tmp/parity-matrix.json node test/e2e/engine-parity/run.js
```

Verdict per probe: `pass` / `degraded` (ran, wrong result) / `broken` (threw).
`evaluate_page_global` is expected `degraded` on Camoufox (isolated-world
evaluate). Probes against live sites can degrade on both engines when the site
changes; compare columns, not absolute counts.

## Troubleshooting

- **Suite silently skipped.** `BROWSER_E2E=camoufox` not exported, or Windows.
- **`beforeAll` says not installed.** Run `node src/index.js browser which`; the
  `camoufox:` line names the missing piece (package, build, fingerprint model,
  Node version).
- **Launch times out.** Cold launch near 30 s on a slow host: raise the per-test
  timeouts in `test/e2e/camoufox.happy-path.test.js`.
- **`ibr browser pull camoufox` refuses.** The camoufox cache dir holds data from
  an older Camoufox (no `.0.5_FLAG`); `camoufox fetch` would delete the whole
  dir. Move or remove it yourself.
- **Leaked browser after a crash.** `pgrep -fl camoufox`.
