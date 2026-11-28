# 074 - Camoufox as the Default Browser When Installed

## Goal

Run ibr on [Camoufox](https://github.com/daijro/camoufox) — patched Firefox with
fingerprint spoofing — whenever the user has installed it, so automation looks
like an ordinary browser by default; fall back to Playwright's bundled Chromium,
silently, when it is not installed. Camoufox stays a user install, never an ibr
dependency.

## Stories

- As a user who installed Camoufox (`npm i -g camoufox && camoufox fetch`), I run
  `ibr "<prompt>"` with no browser config and it runs on Camoufox.
- As a user without Camoufox, I run the same command and it runs on bundled
  Chromium with no warning and no extra output.
- As a user, I install Camoufox through ibr with `ibr browser pull camoufox`,
  which runs Camoufox's own fetcher.
- As an agent author, I read `browser.resolved` on stderr to know which engine
  ran (`channel: "camoufox"` vs `channel: null` + `kind: chromium-launch`).
- As an agent author, I pin an engine with `BROWSER_CHANNEL=camoufox` (fails with
  `BROWSER_NOT_FOUND` when missing) or `BROWSER_CHANNEL=playwright-chromium`.
- As an augmentation-rule author, I see an `augmentation.script_isolated` line
  on stderr when my rule script runs under Camoufox's isolated-world evaluate.
- As a daemon user, the first Camoufox start (8-14 s) does not trip the daemon
  startup timeout.

## Acceptance Criteria

- No browser configured + Camoufox installed (Node >= 22.15, package
  resolvable, build fetched, fingerprint model present) → Camoufox;
  `browser.resolved` reports `channel: "camoufox"`, `kind: "firefox-launch"`.
- Not installed → bundled Chromium; nothing printed about it on stdout or stderr
  beyond the usual `browser.resolved` (`channel: null`).
- `BROWSER_CHANNEL=camoufox` + not installed → `BROWSER_NOT_FOUND` with the
  install hint; no fallback.
- Installed but launch fails → error; no silent Chromium retry.
- ibr never downloads Camoufox outside `ibr browser pull camoufox`; nothing from
  Camoufox reaches stdout.
- `ibr browser which` / `list` report the Camoufox install (version) or "not
  installed" with the reason; `ibr browser pull camoufox` refuses to run
  `camoufox fetch` over a legacy cache dir it would delete.
- `BROWSER_ARGS` never reaches Camoufox.
- `camoufox` absent from `package.json` and the lockfile; standalone `dist/ibr`
  builds without it and runs on Chromium.
- Default test suite independent of whether the host has Camoufox installed.

## Out of Scope

- Firefox cookie stores as a `--cookies` source.
- Main-world evaluate for rule scripts.
- Engine in the plan-cache key; healing-time engine switches.
- Humanize / GeoIP / proxy fingerprint knobs.

## E2E Coverage

> **Gated / opt-in.** Runs only with `BROWSER_E2E=camoufox` and a Camoufox
> install. See [testing-camoufox.md](../testing-camoufox.md).

**Existing E2E coverage** —
[camoufox.happy-path.test.js](../../test/e2e/camoufox.happy-path.test.js):

- Test 1 — explicit `BROWSER_CHANNEL=camoufox`: resolve, launch, goto, read,
  close; `browser.resolved` channel `camoufox`, handle kind `firefox-launch`,
  Firefox user agent.
- Test 2 — implicit default through the CLI with the fake AI server: extraction
  succeeds on Camoufox; no Camoufox text on stdout.

**Unit coverage** (always on, host-independent): default policy (installed,
missing, module unresolvable, explicit missing, bundled Chromium missing →
system Chrome), launcher install check and stdout guard, `browser pull / which /
list` for Camoufox, rule-script event, daemon startup timeout.

**Not asserted by an automated test**: the silent fallback path end to end in a
spawned CLI (unit-covered at the policy level), fingerprint quality beyond the
user agent.

## References

- ADR: [002-camoufox-default-browser.md](../adr/002-camoufox-default-browser.md)
- E2E: [testing-camoufox.md](../testing-camoufox.md)
