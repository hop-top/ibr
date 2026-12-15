/**
 * NdjsonStreamer — opt-in real-time NDJSON event stream for browser actions.
 *
 * Activated by env var: NDJSON_STREAM=true
 * Output stream: process.stderr (default; avoids interleaving with Winston stdout logs) or any writable stream.
 *
 * Each event is one JSON object per line (newline-delimited JSON / NDJSON).
 */

import { redactedJson } from '../utils/secrets.js';

export class NdjsonStreamer {
    /**
     * @param {NodeJS.WritableStream} [stream] - defaults to process.stderr
     * @param {boolean} [enabled] - defaults to NDJSON_STREAM env var
     */
    constructor(stream = process.stderr, enabled = process.env.NDJSON_STREAM === 'true') {
        this._stream = stream;
        this._enabled = enabled;
    }

    /** Whether streaming is active. */
    get enabled() {
        return this._enabled;
    }

    /**
     * Emit a single NDJSON event line.
     * @param {Object} event - must include at least { event, timestamp }
     */
    emit(event) {
        if (!this._enabled) return;
        try {
            this._stream.write(redactedJson(event) + '\n');
        } catch {
            // non-fatal; observability must not break core flow
        }
    }

    // ── convenience emitters ─────────────────────────────────────────────────

    taskStart({ prompt }) {
        this.emit({ event: 'task_start', timestamp: iso(), prompt });
    }

    taskEnd({ startMs, status, error }) {
        const duration_ms = Date.now() - startMs;
        const ev = { event: 'task_end', timestamp: iso(), duration_ms, status };
        if (error) ev.error = error;
        this.emit(ev);
    }

    navigation({ url, status, error }) {
        const ev = { event: 'navigation', timestamp: iso(), url, status };
        if (error) ev.error = error;
        this.emit(ev);
    }

    action({ actionType, selector, value, valueLength, status, error }) {
        const ev = { event: actionType, timestamp: iso(), selector, status };
        if (value !== undefined) ev.value = value;
        if (valueLength !== undefined) ev.valueLength = valueLength;
        if (error) ev.error = error;
        this.emit(ev);
    }

    extract({ field, value, status, error }) {
        const ev = { event: 'extract', timestamp: iso(), field, value, status };
        if (error) ev.error = error;
        this.emit(ev);
    }

    instructionError({ instructionType, error }) {
        this.emit({ event: 'error', timestamp: iso(), instruction: instructionType, error });
    }

    /**
     * Auto-mode escalated a failed text find/act to a visual attempt for one
     * instruction (vision-mode auto-escalation ladder, ahead of healing).
     */
    visualEscalation({ instructionIndex, reason, escalationsUsed, cap }) {
        this.emit({
            event: 'visual.escalation',
            timestamp: iso(),
            instructionIndex,
            reason,
            escalationsUsed,
            cap,
        });
    }

    /**
     * VISUAL_MAX_ESCALATIONS reached for this run — auto-escalation stops and
     * the failure falls straight through to healing (never a silent give-up).
     */
    visualEscalationCapped({ instructionIndex, cap }) {
        this.emit({
            event: 'visual.escalation_capped',
            timestamp: iso(),
            instructionIndex,
            cap,
        });
    }

    /**
     * An auto-escalation visual attempt errored and was ABSORBED — the run
     * falls through to healing and usually still succeeds, so this is the
     * only machine-readable trace the failure ever leaves.
     *
     * @param {Object} p
     * @param {number} p.instructionIndex
     * @param {'resolution'|'execution'} p.phase - vision call vs acting on the mark
     * @param {string} p.error - the absorbed error's message
     * @param {string} [p.code] - the error's code where it has one (e.g. MISSING_ACTION_VALUE)
     * @param {string} [p.target] - `visual-mark=<label>` / `visual-grid=<label>`, when a mark resolved
     */
    /**
     * A planned target that matched nothing was relocated on the same page
     * and the action on the new target succeeded. Emitted only after that
     * success, never for a relocation whose action then failed.
     *
     * @param {Object} p
     * @param {number} p.step - instruction index
     * @param {string} p.from - the descriptor that matched nothing
     * @param {string} p.to - the target the action ran on
     * @param {'reask'|'visual'|'healing'|'narrowing'} p.via - which recovery rung found it
     */
    elementRelocated({ step, from, to, via }) {
        this.emit({ event: 'element.relocated', timestamp: iso(), step, from, to, via });
    }

    /**
     * A loop ended because its body's click target was gone after re-ask and
     * healing (e.g. "Load more" on the last page). Not an error.
     * @param {Object} p
     * @param {number} p.step - the loop's instruction index
     * @param {number} p.iteration - the iteration whose body step missed
     * @param {string} p.reason - why the loop ended
     */
    loopEnded({ step, iteration, reason }) {
        this.emit({ event: 'loop.ended', timestamp: iso(), step, iteration, reason });
    }

    visualEscalationFailed({ instructionIndex, phase, error, code, target }) {
        const ev = {
            event: 'visual.escalation_failed',
            timestamp: iso(),
            instructionIndex,
            phase,
            error,
        };
        if (code) ev.code = code;
        if (target) ev.target = target;
        this.emit(ev);
    }
}

function iso() {
    return new Date().toISOString();
}

/** Singleton used by Operations.js (avoids passing instance through every call). */
export const streamer = new NdjsonStreamer();
