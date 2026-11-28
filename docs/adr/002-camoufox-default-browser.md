# ADR 002 — Camoufox as the Default Browser When Installed

**Status:** Accepted
**Date:** 2026-11-27
**Author:** $USER

---

## Context

ibr launched Playwright's bundled Chromium by default. Headless Chromium driven
by Playwright is easy to fingerprint; many sites serve it challenges or degraded
pages. [Camoufox](https://github.com/daijro/camoufox) is a patched Firefox with
fingerprint spoofing, driven over Playwright's Firefox protocol through its npm
package (`NewBrowser(firefox, opts)` builds a fingerprint, launches, and patches
`newContext` / `newPage` on the returned browser).

Camoufox is heavy (1.3 GB download) and its npm package carries an AGPL
dependency, so ibr cannot ship it. It must be something the user opts into by
installing it.

---

## Decision drivers

- Better default for users who have Camoufox; no change for those who do not
- No new dependency, no install-time download, no license change for ibr
- stdout stays the result channel; fallback is silent
- Existing explicit channels (brave, chrome, lightpanda, CDP, cloud) unchanged
- Test suite independent of what the host has installed

---

## Decisions

1. **In-process through the user's own `camoufox` install, loaded lazily.**
   Resolution order: `CAMOUFOX_MODULE_PATH` (package dir), bare
   `import('camoufox')`, then `createRequire` anchored at the `node_modules`
   dir that holds ibr's unresolved bin path (covers `npm link`ed ibr beside a
   global camoufox). Any failure → not installed.
   Rejected: Camoufox server mode + `firefox.connect` (second process, no
   persistent profile, page defaults lost, matched Playwright versions needed);
   raw `firefox.launch({executablePath})` (no fingerprint).
2. **Not an ibr dependency.** Absent from `package.json` and the lockfile; ibr
   adapts to it when present. Install is the user's: `npm i -g camoufox`, then
   `camoufox fetch` or `ibr browser pull camoufox`.
3. **Implicit default = Camoufox when installed, else bundled Chromium,
   silently.** One switch point: `MISSING_DEFAULT_POLICY` in
   `src/browser/default-policy.js`. "Installed" = Node >= 22.15, module loads,
   a build binary exists, and the fingerprint model dir exists.
4. **Explicit choices are honoured as given.** `BROWSER_CHANNEL=camoufox` and
   not installed → `BROWSER_NOT_FOUND`. Installed but fails to launch → error;
   no silent Chromium retry.
5. **Naming.** Bundled Chromium is `playwright-chromium`; `chromium` keeps
   meaning system Chromium. New registry kind `firefox-launch`, own launcher
   (`src/browser/launchers/camoufox-launch.js`) and dispatch branch; every
   `BrowserHandle` carries `kind`.
6. **No fallback warning, no new event.** `browser.resolved` reports what ran;
   its `channel` is `"camoufox"` on the Camoufox default path, `null` when the
   default ran bundled Chromium.
7. **Fingerprint: OS = host OS** (`darwin` → macos, `win32` → windows, `linux` →
   linux); upstream defaults otherwise (no `canvas_noise`, humanize, GeoIP or
   proxy knobs). `BROWSER_ARGS` scoped to Chromium kinds.
8. **Install delegated to Camoufox's fetcher**, never ibr's downloader.
   `ibr browser pull camoufox` runs the package's own bin with its stdout sent
   to stderr; refuses over a legacy cache dir that `camoufox fetch` would
   delete; from a SEA binary it only prints the install commands.
9. **Rule scripts under Camoufox: event now, main-world evaluate later.**
   `augmentation.script_isolated` on stderr, once per rule per process.
10. **Playwright bumped to 1.62.1**, the newest release under camoufox's
    `playwright-core <1.63` peer that passed the 14-day age gate. One
    Playwright copy, not a second `playwright-core`.
11. **Existing suite pinned to `playwright-chromium`**; Camoufox e2e gated on
    `BROWSER_E2E=camoufox`.

---

## Never-download / stdout guarantees

Camoufox's `NewBrowser` self-downloads the browser (1.3 GB) and may delete a
legacy cache dir — printing `Cleaning old data...` to stdout — when no
`executable_path` is given; it fetches the fingerprint model when missing.
Hence:

- the install check never calls `installedVerStr()` (it can write
  `config.json`) and treats any throw as not installed;
- `launch()` refuses (`BROWSER_NOT_FOUND`) before `NewBrowser` when not
  installed, and always passes a resolved `executable_path`;
- `process.stdout.write` is redirected to stderr for the duration of
  `NewBrowser` (camoufox prints "Skipping unknown patch" notices to stdout).

---

## Probe results (macOS arm64, camoufox 0.5.9, build 158.0.1-beta.41)

| Probe | Result |
|-------|--------|
| Fetch | 1.3 GB browser zip + 53 MB GeoIP; 2.7 GB on disk incl. 203-213 MB fingerprint model; 394 s |
| Fetch auth | anonymous GitHub API; 403 when the shared quota is spent; `GITHUB_TOKEN` honoured |
| Launch x10 | 10/10 ok, no hang; launch median 593 ms, first launch 14.2 s |
| Cold start | 8.4-12.2 s per process: host GPU probe launch (7.3-10.9 s) before the real one |
| Warm start | 1.15-1.99 s launch-to-first-page; ~0.6 s launch |
| Op coverage | 22 Playwright ops pass on 1.59.1 and 1.62.1 (goto, newPage, fill, click, boundingBox, ariaSnapshot, screenshot, cookies, popup, dialog, networkidle, mouse, keyboard, scroll, isVisible) |
| Page globals in `evaluate` | not visible (isolated world) |
| Viewport | `null`; window size from the fingerprint, random per launch |
| stdout during launches | 0 bytes with `executable_path` + paired build |
| Node < 22.15 | import works, launch fails (`zlib.zstdDecompressSync`) → ibr checks the version itself |

Consequences: daemon startup wait 30 s when the env resolves to Camoufox (8 s
otherwise); annotation grid measures `innerWidth` / `innerHeight` when
`viewportSize()` is null.

---

## Why camoufox is not a dependency

- Size: a 1.3 GB browser download no ibr user should get implicitly.
- License: the package is MIT, but its tree includes `ua-parser-js` 2.x
  (AGPL-3.0-or-later). Users who install it accept that themselves; ibr's own
  manifest stays free of it.
- Engines: needs Node >= 22.15; ibr supports Node >= 22.
- Release cadence: camoufox pins a browser build per release; users can move it
  independently of ibr.

---

## Known limits

- **Cookie sources**: `--cookies` reads Chromium-family cookie stores only; no
  Firefox cookie-store import.
- **Isolated-world evaluate**: page globals invisible to `page.evaluate()` and to
  rule scripts.
- **Shared Camoufox cache**: `~/Library/Caches/camoufox` (macOS) is shared with
  every other camoufox user on the machine; ibr never prunes it.
- **One identity per daemon**: one launch, one fingerprint, shared by all
  daemon contexts until restart.
- **SEA**: standalone `dist/ibr` cannot load the package; always Chromium.
- Plan cache key does not include the engine.

---

## Consequences

- With Camoufox installed, default runs look like Firefox; first run per process
  costs 8-14 s. `CAMOUFOX_CANVAS_NOISE=true` (default false) skips the host GPU
  probe launch (~2 s) and trades it for a privacy-hardened canvas signal;
  fidelity is the default.
- `browser.resolved.kind` names the engine (`firefox-launch` / `chromium-launch`);
  `channel` alone does not tell the default path apart.
- A failing Camoufox launch is an error, not a Chromium run; users who want
  Chromium pin `BROWSER_CHANNEL=playwright-chromium`.
