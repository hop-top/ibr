/**
 * Launch diagnostics — what the browser launch path was doing and what the
 * browser said, so a launch timeout can name its step and show a stderr tail.
 *
 * Process-wide singleton (one launch per ibr process). Holds:
 *   - phase: label of the resolver step in progress (acquire, launch, ...)
 *   - target: resolved channel/kind/executable (never env values)
 *   - out: tail buffer fed by the Playwright launch logger
 */

const CAP = 64 * 1024;

const state = {
  phase: null,
  target: null,
  out: '',
};

export function setPhase(phase) {
  state.phase = phase;
}

export function getPhase() {
  return state.phase;
}

/** Record the resolved launch target (from a resolver record). */
export function noteTarget(record, channelId) {
  state.target = {
    kind: record?.kind ?? null,
    channel: channelId ?? record?.channel ?? null,
    executablePath: record?.executablePath ?? null,
  };
}

export function getTarget() {
  return state.target;
}

/** Append raw browser output to the tail buffer. */
export function writeBrowserOutput(chunk) {
  state.out = (state.out + String(chunk)).slice(-CAP);
}

export function stderrTail(n = 2048) {
  return state.out.slice(-n);
}

export function resetDiagnostics() {
  state.phase = null;
  state.target = null;
  state.out = '';
}
