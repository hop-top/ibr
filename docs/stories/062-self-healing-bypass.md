# Story: Self-Healing Bypass

As a user, I want `ibr` to autonomously identify and bypass page obstructions (like new paywall modals) that weren't previously recorded, and save the solution for future runs.

## Acceptance Criteria

- [x] `ibr` detects when an operation fails due to a blocked or hidden element.
- [x] It uses an LLM-assisted "Heal Mode" to hypothesize a bypass (e.g., a CSS selector to remove).
- [x] It tests the bypass dynamically in the browser.
- [x] If successful, it records the new rule in `~/.ibr/augmentations.json`.
- [x] It uses `fit` TS SDK to manage the iterative healing session and rewards.
- [x] A planned target that matches nothing because the page changed (e.g. a relabelled control) is relocated on the same page: one re-ask with a fresh snapshot, then visual (`--mode auto`), then a healing `relocate` hypothesis scored on the new locator.
- [x] A relocation is accepted only on exactly one visible, enabled match, is never persisted as a rule, and emits `element.relocated` only after the action succeeds.

## Scenarios

### Autonomous Paywall Bypass
**Given** a page with a new, unrecorded paywall modal that blocks clicks.
**When** `ibr` attempts a click and fails.
**Then** it should enter "Heal Mode", identify the modal's CSS selector, remove it, and successfully complete the click.
**And** it should save the bypass rule for future use.

### Relabelled Target
**Given** a replayed plan that targets `combobox "Field to search"`, and a page where that select is now labelled "Field".
**When** `ibr` finds that the descriptor matches nothing.
**Then** it should re-ask once with a fresh snapshot, act on `combobox "Field"`, and emit `element.relocated` with `via: "reask"`.
**And** if nothing on the page matches unambiguously, it should fail with `ELEMENT_NOT_FOUND` naming both descriptors instead of timing out.

Out of scope: a target that moved to another page; `ibr` does not navigate to find it.

## E2E Coverage

**Existing E2E coverage** — [healing.test.js](../../test/e2e/healing.test.js),
`should trigger Heal Mode and use learnings for intuition` (fake AI driven by
the `healing-intuition-test` cassette; `paywall-a` then `paywall-b`):

- Detects blocked-element failure → enters Heal Mode: the click on `#target`
  is intercepted by the full-screen `.modal`, and the test asserts
  `HealingService: initiating Heal Mode` fires. Covers criterion 1.
- LLM-assisted hypothesis: the cassette supplies the healer's CSS-selector
  bypass, and the test asserts `HealingService: found successful fix`. Covers
  criterion 2.
- Dynamic in-browser bypass: `HealingScorer` removes the selector live and
  verifies the target is visible/enabled, then the original action is retried
  against the healed page — asserted via `Retrying action after successful heal`
  and a `code === 0` completion. Covers criterion 3.
- Persistence: the healed rule is written into the augmentations store
  (asserted: `auto-fix-paywall-a` present in `IBR_AUGMENTATIONS_FILE`), and a
  learning is indexed by structural signature in `IBR_LEARNINGS_FILE`. Site B
  (`paywall-b`) then heals guided by that learning. Covers criterion 4 and the
  scenario's "save the bypass rule for future use".
- fit SDK loop: reaching `found successful fix` requires the `@hop-top/fit`
  `Session` reward loop (`rewardThreshold: 1.0`) to accept a scored hypothesis;
  the successful heal exercises that path end-to-end. Covers criterion 5
  (indirectly — the flow only completes through the fit Session).

Relocation — [healing.test.js](../../test/e2e/healing.test.js),
`relocates a relabelled target on the same page and emits element.relocated`
(fake AI driven by the `healing-relocate-relabelled` cassette;
`relabelled-select.html`): the plan targets `combobox "Field to search"`, the
run exits 0 and emits one `element.relocated` with `via: "reask"`, and nothing
is written to the augmentations store. The visual and healing rungs are covered
by unit tests (`Operations.find-miss-reask.test.js`, `HealingService.test.js`).

**Expected E2E coverage for full criteria** (not yet asserted):

- Direct assertion of the fit `Session` reward/step semantics (multi-turn,
  `maxSteps`) rather than the indirect success-path proof above.
- The `switch_provider` heal branch (infra switch on block) is unexercised by
  this test; add a case that drives the cloud-provider switch hypothesis.
