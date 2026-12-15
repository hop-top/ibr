import {
    makeTaskDescriptionMessage,
    makeFindInstructionMessage,
    makeFindInstructionWithDiffMessage,
    makeActionInstructionMessage,
    makeExtractInstructionMessage,
    makeFindInstructionMessageDom,
    makeActionInstructionMessageDom,
    makeExtractInstructionMessageDom,
    makeVisualFindMessage,
    makeVisualExtractMessage,
    makeConditionVerdictMessage,
    parseConditionVerdict,
} from "./utils/prompts.js";
import { DomSimplifier } from './DomSimplifier.js';
import { VisualRepresenter } from './VisualRepresenter.js';
import { promises as fsPromises } from 'fs';
import readline from 'readline';
import { SnapshotDiffer } from './utils/SnapshotDiffer.js';
import { getSnapshot, resolveElement, selectMode } from './utils/ariaSimplifier.js';
import { INSTRUCTION_EXECUTION_DELAY_MS, INSTRUCTION_EXECUTION_JITTER_MS, PAGE_LOADING_DELAY_MS, DIALOG_AUTO_ACCEPT, DIALOG_BUFFER_CAPACITY, DIALOG_DEFAULT_PROMPT_TEXT, VALUE_ATTRS } from "./utils/constants.js";
import { DialogManager } from './DialogManager.js';
import { navigateAndSettle } from './utils/navigation.js';
import { generateAIResponse } from './ai/provider.js';
import { validateTaskDescription, validateAndParseJSON, createParseErrorMessage, createErrorContext } from './utils/validation.js';
import { parseTaskDescriptionResponse, parseFindElementsResponse, parseActionInstructionResponse, parseExtractionResponse } from './ai/baml-parser.js';
import { CacheManager } from './cache/CacheManager.js';
import { createDomSignature, isDomCompatible, extractSchema, createStructuralSignature, createRowTolerantSignature, stripExtractRefs, buildExtractMap, valuesNeedingRefs, describeSkip, ATTR_ORDER, extractsMatch, alignToStoredNames, EXTRACT_MAP_VERSION } from './cache/CacheUtils.js';
import logger from './utils/logger.js';
import { tmpPath } from './utils/tmpPath.js';
import { ObservabilityBuffer } from './observability/ObservabilityBuffer.js';
import { ProgressFeedback } from './observability/ProgressFeedback.js';
import { AnnotationService } from './services/AnnotationService.js';
import { streamer } from './observability/NdjsonStreamer.js';
import { wsmAdapter } from './services/WsmAdapter.js';
import { augmentationEngine } from './services/AugmentationEngine.js';
import { HealingService } from './services/HealingService.js';
import { infraManager } from './browser/resolvers/InfraManager.js';
import { noteIsolatedRuleScripts } from './browser/rule-script-notice.js';
import { CliError, ensureCliError } from './utils/cliErrors.js';
import { createRequire } from 'module';
import { waitActionable, narrowToActionable, firstActionable, describeCandidates, exactNameLocator } from './utils/actionable.js';
import { readMsEnv, readIntEnv } from './utils/envMs.js';
import { withTimeout } from './utils/withTimeout.js';
import { fillTook } from './utils/fillTook.js';
import { applyDeclaredFields } from './utils/declaredFields.js';
import { parseWaitDuration, waitPromptOf } from './utils/waitDuration.js';
import crypto from 'crypto';
import { collectHead } from './utils/headMetadata.js';
import { assertSecretsAvailable, substituteSecrets, findSecretNames, createSecretScope, redact, redactDeep, scrubError } from './utils/secrets.js';

/**
 * Action types the visual (Set-of-Marks) path can actually perform against a
 * resolved mark. `scroll` is deliberately absent: a page-level scroll needs
 * no element at all (the action reply's `no_element_needed` outcome keeps it
 * off this path in the first place), and there is no coherent "scroll to
 * this mark" semantics — scrolling to whatever the vision model guessed, or
 * wheel-scrolling at a grid cell, are both a DIFFERENT action from the one
 * asked for. Anything not listed here is REFUSED with a structured
 * UNSUPPORTED_VISUAL_ACTION error — never silently downgraded to a click,
 * and never silently skipped.
 */
/** Whether an extract instruction declares the fields it expects back. */
function hasDeclaredFields(instruction) {
    return Array.isArray(instruction?.fields) && instruction.fields.length > 0;
}

const isEmptyValue = (v) =>
    v == null
    || (typeof v === 'string' && v.trim() === '')
    || (Array.isArray(v) && v.every(isEmptyValue))
    || (typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(isEmptyValue));

/** Note telling the resolver which part of a wait-then-act prompt to act on. */
const afterWaitNote = (tail) =>
    `Note: the wait described at the start of this instruction is over. Act ONLY on this part: "${tail}". ` +
    `The earlier part named what to wait for, not what to act on.`;

/**
 * Split "<wait part> then <action>" (or "... and click <x>") on the LAST
 * `then` before an action verb, ignoring anything inside quotes: a label such
 * as click "Save then Close" is not split. Returns null when it does not split.
 */
function splitWaitThenAct(prompt) {
    // blank out quoted spans, keeping every index
    const masked = prompt.replace(/"[^"]*"|\u201c[^\u201d]*\u201d|`[^`]*`/g, (q) => '\u0000'.repeat(q.length));
    const m = /^(.*)[\s,]+\bthen\s+((?:click|press|tap|hit|select|choose|open|close|dismiss|submit|accept|confirm)\b.*)$/is.exec(masked)
        ?? /^(.*)[\s,]+\band\s+((?:click|press|tap|hit)\b.*)$/is.exec(masked);
    if (!m) return null;
    return { wait: prompt.slice(0, m[1].length), tail: prompt.slice(prompt.length - m[2].length) };
}

/** Compare field names ignoring case and `_` / `-` / space. */
const normKey = (k) => String(k).toLowerCase().replace(/[\s_-]+/g, '');

/**
 * How an extract relates to its declared fields (keys compared ignoring case
 * and `_` / `-` / space):
 *  'ok'       some declared field has a value
 *  'empty'    declared keys are present but hold nothing, or there is nothing
 *             at all: whatever other keys exist
 *  'mismatch' no record has any declared key, yet other keys hold values: the
 *             model used different key names (or answered with an error note)
 */
function classifyExtract(extract, fields) {
    const want = new Set(fields.map(normKey));
    const records = Array.isArray(extract) ? extract : [extract];
    let declaredPresent = false;
    let other = false;
    for (const r of records) {
        if (!(r && typeof r === 'object' && !Array.isArray(r))) {
            if (!isEmptyValue(r)) return 'ok';
            continue;
        }
        for (const [k, v] of Object.entries(r)) {
            if (k.startsWith('_')) continue; // reserved (_x refs)
            if (want.has(normKey(k))) {
                if (!isEmptyValue(v)) return 'ok';
                declaredPresent = true;
            } else if (!isEmptyValue(v)) {
                other = true;
            }
        }
    }
    return !declaredPresent && other ? 'mismatch' : 'empty';
}

/** Rename keys that matched a declared field by normalisation to the declared name. */
function remapDeclaredKeys(extract, fields) {
    const byNorm = new Map(fields.map((f) => [normKey(f), f]));
    const fix = (r) => {
        if (!(r && typeof r === 'object' && !Array.isArray(r))) return r;
        const out = {};
        for (const [k, v] of Object.entries(r)) {
            const name = byNorm.get(normKey(k));
            out[name && !(name in r && name !== k) ? name : k] = v;
        }
        return out;
    };
    return Array.isArray(extract) ? extract.map(fix) : fix(extract);
}

/** Asked of the model only when fields are declared (other prompts stay byte-identical). */
const fieldHint = (instruction) => (hasDeclaredFields(instruction)
    ? `\n\nReturn each record with exactly these keys: ${instruction.fields.join(', ')}.`
    : '');

/** Condition waits: overall budget and poll interval (env-overridable). */
const WAIT_CONDITION_TIMEOUT_MS = 30000;
const WAIT_CONDITION_POLL_MS = 1000;
/** Longest a timed wait sleeps; longer asks are capped with a warning. */
const TIMED_WAIT_MAX_MS = 10 * 60_000;
/** Model checks of a wait condition (the last is kept for the deadline). */
const WAIT_CONDITION_MAX_CHECKS = 6;
/** Longest gap the check backoff grows to. */
const WAIT_CONDITION_MAX_BACKOFF_MS = 8000;
/** Head capture bound (IBR_HEAD_TIMEOUT_MS). */
const HEAD_CAPTURE_TIMEOUT_MS = 10000;
/** Scrolling the page into view: step and time caps (an infinite feed never settles). */
/** Caps count only steps where the document grew (an endless feed). */
const PREPARE_MAX_SCROLLS = 40;
const PREPARE_MAX_MS = 20000;
/** Absolute step ceiling for a finite page that is absurdly long. */
const PREPARE_MAX_TOTAL_STEPS = 2000;
/** Healer calls allowed per instruction, across every rung (IBR_HEAL_BUDGET). */
const HEAL_BUDGET_PER_STEP = 3;

const VISUAL_ACTION_TYPES = new Set(['click', 'fill', 'type', 'press']);

/** Action types that need a page element; a miss on one is a failure. */
const ACTING_TYPES = new Set(['click', 'fill', 'type', 'press']);

/**
 * How long a zero-match target may take to attach before it counts as a
 * find miss (covers an element still being rendered).
 */
const ZERO_MATCH_SETTLE_MS = 1000;

const IBR_VERSION = createRequire(import.meta.url)('../package.json').version || 'dev';

/** Instruction names executeInstruction handles; a cached plan with others is stale. */
const KNOWN_INSTRUCTIONS = new Set([
    'loop', 'condition', 'extract', 'click', 'fill', 'type', 'press', 'scroll', 'wait', 'wait_for_human',
]);

function assertKnownInstructions(list) {
    for (const instr of list || []) {
        if (!KNOWN_INSTRUCTIONS.has(instr.name)) {
            throw new Error(`Unknown instruction type: "${instr.name}"`);
        }
        assertKnownInstructions(instr.instructions);
        assertKnownInstructions(instr.success_instructions);
        assertKnownInstructions(instr.failure_instructions);
    }
}

let _promptVersion;
/** Hash of the task-parse prompt template: prompt edits invalidate cached plans. */
function taskParsePromptVersion() {
    if (!_promptVersion) {
        _promptVersion = crypto.createHash('sha256')
            .update(JSON.stringify(makeTaskDescriptionMessage('\u0000')))
            .digest('hex').slice(0, 16);
    }
    return _promptVersion;
}

/**
 * Instructions that may change the page (or let it change). Counted on
 * dispatch so a loop can tell an extract-only iteration from one that acted.
 */
const PAGE_STEP_INSTRUCTIONS = new Set(['click', 'fill', 'type', 'press', 'scroll', 'wait', 'wait_for_human']);

/** Skip reasons that are expected, not actionable: logged at debug (still in map_skipped). */
const QUIET_SKIPS = new Set(['mode_not_dom', 'family_no_wildcard']);

/** Extract-map replay rejection; `code` is a stable map_skipped reason. */
class MapReplayError extends Error {
    constructor(code, detail) {
        super(detail ? `${code}: ${detail}` : code);
        this.code = code;
        this.detail = detail || '';
    }
}

/**
 * Strict replay validation. rows: replayed records. isListSpec(i, field)
 * says whether record i's field is list-valued in the stored map.
 * Throws MapReplayError: replay_count_mismatch (no rows / wrong count / empty
 * list) or replay_empty_field (missing, empty or wrong-shaped value).
 */
function validateReplay(rows, expectedLen, isListSpec) {
    if (!Array.isArray(rows) || rows.length === 0 || (expectedLen != null && rows.length !== expectedLen)) {
        throw new MapReplayError('replay_count_mismatch', `got ${Array.isArray(rows) ? rows.length : 0} records${expectedLen != null ? `, expected ${expectedLen}` : ', expected at least 1'}`);
    }
    const empty = new Set();
    const emptyLists = new Set();
    const good = (v) => typeof v === 'string' && v.length > 0;
    rows.forEach((item, i) => {
        if (!item || typeof item !== 'object') { empty.add('(record)'); return; }
        for (const [f, v] of Object.entries(item)) {
            if (isListSpec(i, f)) {
                if (!Array.isArray(v)) empty.add(f);
                else if (v.length === 0) emptyLists.add(f);
                else if (!v.every(good)) empty.add(f);
            } else if (!good(v)) {
                empty.add(f);
            }
        }
    });
    if (empty.size) throw new MapReplayError('replay_empty_field', `field ${[...empty].map(f => `"${f}"`).join(', ')} empty or missing`);
    if (emptyLists.size) throw new MapReplayError('replay_count_mismatch', `list field ${[...emptyLists].map(f => `"${f}"`).join(', ')} has no elements`);
}

/** Sentinel action type for an instruction the visual path must not perform. */

/** Strip query params from URL before emitting to NDJSON stream (avoid leaking tokens/keys). */
function sanitizeUrlForStream(rawUrl) {
    try {
        const u = new URL(rawUrl);
        return `${u.origin}${u.pathname}`;
    } catch {
        return rawUrl;
    }
}

export class Operations {
    /**
     * @param {Object} ctx - The context object
     * @param {Object} ctx.aiProvider - The AI provider instance
     * @param {Page} ctx.page - The Playwright page instance
     * @param {Object} options - Configuration options
     * @param {number} options.temperature - AI temperature (0-2, default: 0)
     * @param {'aria'|'dom'|'auto'} [options.mode='auto'] - Page context mode
     */
    constructor(ctx, options = {}) {
        this.ctx = ctx;
        // Keep value-bearing attrs (datetime, value, data-*) in the DOM
        // representation (opt-in): option wins, else env.
        this.valueAttrs = options.valueAttrs
            ?? /^(1|true|yes|on)$/i.test(process.env.DOM_VALUE_ATTRS || '');
        this.domSimplifier = new DomSimplifier(ctx.page, { valueAttrs: this.valueAttrs });
        this.extracts = [];
        // Secret placeholders ({{secret:NAME}}): names the caller wrote in the
        // task (the only ones that may be resolved), and an optional
        // per-request value map that wins over the environment.
        this.secretNames = new Set();
        // Per-run registration of resolved values (released by releaseSecrets);
        // secretEnv=false (daemon) never reads process.env for secrets.
        this.secretScope = createSecretScope();
        this.secretEnv = options.secretEnv !== false;
        // Prompt of the instruction being executed: a placeholder resolves only
        // if it appears in THIS instruction's prompt (not just somewhere in the task).
        this._secretScopePrompt = '';
        // Raw head metadata (meta / link / JSON-LD) of the loaded target page,
        // collected after navigation when `options.head` is set; null when not
        // requested. See utils/headMetadata.js.
        this.captureHead = !!options.head;
        /** Extract field names declared out-of-band (tool YAML); see utils/declaredFields.js. */
        this.declaredFields = options.declaredFields ?? [];
        this.head = null;
        this.secrets = options.secrets && typeof options.secrets === 'object' ? options.secrets : undefined;
        this.cacheManager = new CacheManager();
        this.pseudoButtonRefs = {};
        this.snapshotDiffer = new SnapshotDiffer();
        this.observabilityBuffer = new ObservabilityBuffer();
        this._requestStartTimes = new WeakMap();
        this.annotationService = new AnnotationService(ctx.page);
        this.visualRepresenter = new VisualRepresenter(ctx.page);
        // Cache of the current instruction's visual representation, so
        // find + extract within ONE instruction reuse a single screenshot
        // instead of capturing twice (spec Unit 3: "reuse image for
        // find+extract if both run"). Reset at the top of each top-level
        // instruction dispatch (#executeInstruction).
        this._visualRepresentation = null;
        this.annotateMode = !!options.annotate;
        this.ignoreAugmentations = !!options.ignoreAugmentations;
        this.augmentationEngine = augmentationEngine;
        this.healingService = new HealingService(this);
        this.dialogManager = new DialogManager(ctx.page, {
            autoAccept: DIALOG_AUTO_ACCEPT,
            defaultPromptText: DIALOG_DEFAULT_PROMPT_TEXT,
            bufferCapacity: DIALOG_BUFFER_CAPACITY,
        });
        this.dialogManager.init();

        // Popup fallback state (listener attached by caller after page is set)
        this._pendingPopup = null;
        this._originalPage = null;

        // Attach observability listeners
        const page = ctx.page;
        this._onConsole = (msg) => this.observabilityBuffer.addConsoleLog(msg.type(), msg.text());
        this._onRequest = (req) => {
            this._requestStartTimes.set(req, Date.now());
            this.observabilityBuffer.addNetworkRequest(req.method(), req.url());
        };
        this._onResponse = (res) => {
            const req = res.request();
            let duration = null;
            if (req) {
                const startTime = this._requestStartTimes.get(req);
                if (typeof startTime === 'number') {
                    duration = Date.now() - startTime;
                }
            }
            this.observabilityBuffer.matchNetworkResponse(res.url(), res.status(), duration);
        };
        if (page?.on) {
            page.on('console', this._onConsole);
            page.on('request', this._onRequest);
            page.on('response', this._onResponse);
        }

        // Improved token tracking
        this.tokenUsage = {
            prompt: 0,
            completion: 0,
            total: 0
        };

        // Run stats (surfaced via getRunStats / --stats-json / daemon result)
        this.cacheStats = { hits: 0, misses: 0, created: 0 };
        // Task-plan (parse) cost, separate from the total in tokenUsage.
        this.planStats = { cached: false, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 } };
        this.mapStats = { created: 0, reused: 0, familyReused: 0, refsInferred: 0 };
        // Why a map was not stored / not replayed: [{step, reason}] (stable codes, see README)
        this.mapSkips = [];

        // Layout-family extract maps (opt-in): option wins, else env.
        this.extractFamily = options.extractFamily
            ?? /^(1|true|yes|on)$/i.test(process.env.CACHE_EXTRACT_FAMILY || '');

        // Configuration
        this.temperature = Math.min(2, Math.max(0, options.temperature ?? 0));
        this.mode = options.mode ?? 'auto';
        this.quiet = !!options.quiet;
        this.executionIndex = 0;
        this._pageStepCount = 0;

        // Auto-mode visual-escalation cap (SPEC Unit 3, auto path): read
        // once at construction, per-run counter. Explicit --mode visual
        // never consults this — the cap gates only escalation FROM
        // aria/dom text find/act failures in --mode auto.
        this.visualMaxEscalations = Operations.#parseVisualMaxEscalations(process.env.VISUAL_MAX_ESCALATIONS);
        this._visualEscalationsUsed = 0;

        // Absorbed auto-escalation failures, in execution order. An
        // escalation error is deliberately swallowed so the run falls
        // through to healing (see #attemptVisualEscalation) — which means a
        // genuine fault would otherwise leave no trace a machine consumer
        // can read, since logger.warn reaches the log sink only. This is the
        // result-side half of that record; the NDJSON
        // `visual.escalation_failed` event is the real-time half. Read
        // alongside `extracts` / `tokenUsage`; empty on a clean run.
        this.visualEscalationFailures = [];

        logger.debug('Operations initialized', {
            provider: ctx.aiProvider.provider,
            model: ctx.aiProvider.model,
            temperature: this.temperature,
            mode: this.mode,
            annotate: this.annotateMode,
            options
        });
    }

    /**
     * Parse VISUAL_MAX_ESCALATIONS (default 3). Any non-positive-integer
     * value (missing, non-numeric, zero, negative) falls back to the
     * default rather than disabling/broadening the cap silently.
     * @param {string|undefined} raw
     * @returns {number}
     */
    static #parseVisualMaxEscalations(raw) {
        const DEFAULT_CAP = 3;
        if (raw == null || raw === '') return DEFAULT_CAP;
        const parsed = Number.parseInt(raw, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CAP;
    }

    /**
     * Update token usage tracking
     * @param {Object} usage - Usage object with promptTokens, completionTokens
     */
    #updateTokenUsage(usage) {
        this.tokenUsage.prompt += usage.promptTokens || 0;
        this.tokenUsage.completion += usage.completionTokens || 0;
        this.tokenUsage.total += (usage.promptTokens || 0) + (usage.completionTokens || 0);
    }

    /**
     * Machine-readable run stats. Stable shape (schemaVersion 1 in CLI output):
     * { tokenUsage:{prompt,completion,total}, cache:{hits,misses,created},
     *   plan:{cached,calls,tokens:{prompt,completion,total}} (task-parse call;
     *   already included in tokenUsage),
     *   map_created, map_reused, map_family_reused, map_refs_inferred, map_skipped:[{step,reason}] }.
     *   Returns a copy. map_family_reused is a subset of map_reused.
     */
    getRunStats() {
        return {
            tokenUsage: { ...this.tokenUsage },
            cache: { ...this.cacheStats },
            plan: { ...this.planStats, tokens: { ...this.planStats.tokens } },
            map_created: this.mapStats.created,
            map_reused: this.mapStats.reused,
            map_family_reused: this.mapStats.familyReused,
            map_refs_inferred: this.mapStats.refsInferred,
            map_skipped: this.mapSkips.map(s => ({ ...s }))
        };
    }

    /** Hook: an extract map was not stored / not replayed (deduped per step+reason). */
    recordMapSkipped(reason, step = 0) {
        if (!this.mapSkips.some(s => s.step === step && s.reason === reason)) {
            this.mapSkips.push({ step, reason });
        }
    }

    /**
     * Record + log one map-skip. Info by default (actionable), debug for
     * expected-and-quiet reasons. `text` is the human detail.
     */
    #skipMap(code, text, quiet = QUIET_SKIPS.has(code)) {
        const step = this._extractStep ?? 0;
        this.recordMapSkipped(code, step);
        const line = `extract map skipped (step ${step}): ${code}${text ? `: ${text}` : ''}`;
        if (quiet) logger.debug(line); else logger.info(line);
    }

    /** Log a buildExtractMap failure: one info line per code, debug per field. */
    #skipStore(skips) {
        const step = this._extractStep ?? 0;
        for (const sk of skips) logger.debug(`extract map skipped (step ${step}): ${describeSkip(sk)}`);
        for (const code of new Set(skips.map(sk => sk.code))) {
            const of = skips.filter(sk => sk.code === code);
            this.#skipMap(code, `${describeSkip(of[0])}${of.length > 1 ? ` (+${of.length - 1} more)` : ''}`);
        }
    }

    /** Hook: call when a page-map / extraction-map is built fresh this run. */
    recordMapCreated() {
        this.mapStats.created += 1;
    }

    /** Hook: call when a cached page-map / extraction-map is reused this run. */
    recordMapReused() {
        this.mapStats.reused += 1;
    }

    /** Hook: a verified layout-family map was reused (also counts as map_reused). */
    recordMapFamilyReused() {
        this.mapStats.reused += 1;
        this.mapStats.familyReused += 1;
    }

    async #executeInstruction(instruction) {
        if (PAGE_STEP_INSTRUCTIONS.has(instruction.name)) this._pageStepCount++;
        this._healCalls = 0;
        switch (instruction.name) {
            case 'loop':
                return await this.#loopInstruction(instruction);
            case 'condition':
                return await this.#conditionInstruction(instruction);
            case 'extract':
                return await this.#extractInstruction(instruction);
            case 'click':
            case 'fill':
            case 'type':
            case 'press':
            case 'scroll':
                return await this.#actionInstruction(instruction);
            case 'wait_for_human':
                return await this.#waitForHumanInstruction(instruction);
            case 'wait':
                return await this.#waitInstruction(instruction);
            default:
                throw new Error(
                    `Unknown instruction type: "${instruction.name}". ` +
                    `Supported types: loop, condition, extract, click, fill, type, press, scroll. ` +
                    `Check the task description returned by parseTaskDescription() and ensure each instruction uses a valid "name" field.`
                );
        }
    }

    /**
     * On strict mode violation, extract disambiguating text from
     * the instruction prompt and scope the locator to a parent
     * element containing that text.
     *
     * Example: "click delete next to jad+rami@ideacrafters.com"
     * → finds row containing "jad+rami@ideacrafters.com"
     * → scopes getByRole('link', { name: 'delete' }) to that row
     */
    async #scopeByPromptContext(descriptor, prompt, actionType, { exact = false } = {}) {
        // Extract potential scoping text: email addresses, quoted
        // strings, or text after "next to" / "near" / "for" / "of"
        const patterns = [
            /[\w.+]+@[\w.-]+/,                    // email
            /"([^"]+)"/,                           // quoted string
            /(?:next to|near|for|of|beside)\s+(.+?)(?:\s*$)/i,
        ];
        let scopeText = null;
        for (const pat of patterns) {
            const m = prompt.match(pat);
            if (m) { scopeText = m[1] || m[0]; break; }
        }
        if (!scopeText) return null;

        const page = this.ctx.page;
        const { role, name } = descriptor;
        if (!role || !name) return null;
        const byRole = exact ? { name, exact: true } : { name };

        // Scope: find the nearest ancestor row/cell/group that
        // contains both the scope text and the target element.
        // Walk up from the text node through ancestor selectors.
        const ancestors = ['tr', 'row', 'li', 'div', 'td', 'section'];
        const textLocator = page.getByText(scopeText, { exact: false });

        for (const ancestor of ancestors) {
            // [1] = nearest ancestor of this type (not the outermost)
            const parent = textLocator.locator(`xpath=ancestor::${ancestor}[1]`);
            try {
                const all = parent.getByRole(role, byRole);
                const count = await all.count();
                // Only a usable match counts; never an unfiltered .first().
                const scoped = count > 0 ? await firstActionable(all, count, actionType) : null;
                if (scoped) return scoped;
            } catch {
                continue;
            }
        }

        // Fallback: walk up parent chain until we find the target
        let walker = textLocator;
        for (let i = 0; i < 6; i++) {
            walker = walker.locator('..');
            try {
                const all = walker.getByRole(role, byRole);
                const count = await all.count();
                const scoped = count > 0 ? await firstActionable(all, count, actionType) : null;
                if (scoped) return scoped;
            } catch {
                continue;
            }
        }
        return null;
    }

    #switchToPage(page) {
        this.ctx.page = page;
        this.domSimplifier = new DomSimplifier(page, { valueAttrs: this.valueAttrs });
        this.annotationService = new AnnotationService(page);
        // Same staleness the constructor guards against (see index.js's
        // post-launch page patch): visualRepresenter owns its OWN
        // AnnotationService instance, so a page switch (popup) must refresh
        // it too, or a visual capture after switching throws reading
        // .locator on the pre-switch page.
        this.visualRepresenter.page = page;
        this.visualRepresenter.annotationService.page = page;
        this.dialogManager = new DialogManager(page, {
            autoAccept: DIALOG_AUTO_ACCEPT,
            defaultPromptText: DIALOG_DEFAULT_PROMPT_TEXT,
            bufferCapacity: DIALOG_BUFFER_CAPACITY,
        });
        this.dialogManager.init();
        this.snapshotDiffer.reset();
    }

    #getCurrentPageUrl() {
        const pageUrl = this.ctx?.page?.url;
        if (typeof pageUrl === 'function') {
            try {
                const resolved = pageUrl.call(this.ctx.page);
                if (typeof resolved === 'string' && resolved.length > 0) {
                    return resolved;
                }
            } catch (error) {
                logger.debug('Failed to read current page url', { error: error.message });
            }
        }

        return typeof this.url === 'string' && this.url.length > 0 ? this.url : null;
    }

    async #executeInstructions(instructions) {
        for (const instruction of instructions) {
            this.executionIndex++;
            await this.#executeInstruction(instruction);
        }
    }

    /**
     * Top-level instruction loop with long-run progress feedback.
     * Advances the progress reporter once per top-level instruction (n/N).
     * Nested instruction lists (condition/loop bodies) run through
     * #executeInstructions and deliberately do NOT advance progress, so the
     * n/N count tracks the user-authored instruction list, not the expanded
     * execution tree.
     * @param {Array} instructions
     * @param {ProgressFeedback} progress
     */
    async #executeTopLevelInstructions(instructions, progress) {
        for (const instruction of instructions) {
            this.executionIndex++;
            progress.advance(instruction);
            await this.#executeInstruction(instruction);
        }
    }

    /** Value source options shared by every resolve call. */
    #secretSrc() {
        return { secrets: this.secrets, useEnv: this.secretEnv, scope: this.secretScope };
    }

    /**
     * Adopt the secret placeholders found in `text`; fail fast (naming the
     * placeholder, never a value) when one has no value.
     * @param {string} text
     */
    #adoptSecrets(text) {
        for (const name of assertSecretsAvailable(text, this.#secretSrc())) {
            this.secretNames.add(name);
        }
    }

    /** Names allowed right now: written in the task AND in the current instruction. */
    #allowedSecretNames() {
        const here = new Set(findSecretNames(this._secretScopePrompt));
        return new Set([...this.secretNames].filter(n => here.has(n)));
    }

    /**
     * Refuse (before caching or acting) an action value carrying a placeholder
     * this instruction does not own, e.g. one a hostile page talked the model into.
     */
    #checkActionSecrets(action) {
        if (!action || typeof action.value !== 'string') return;
        const allowed = this.#allowedSecretNames();
        for (const name of findSecretNames(action.value)) {
            if (!allowed.has(name)) {
                throw new CliError(
                    'SECRET_NOT_ALLOWED',
                    `Secret placeholder {{secret:${name}}} is not part of this instruction's prompt; refusing to resolve it.`,
                );
            }
        }
    }

    /**
     * Resolve {{secret:NAME}} in an action value at the moment it is handed to
     * Playwright. The result must go straight into the browser call: never
     * log it, store it, or put it in AI context.
     * @param {string|undefined} value
     * @returns {string|undefined}
     */
    #secretText(value) {
        return substituteSecrets(value, { allowed: this.#allowedSecretNames(), ...this.#secretSrc() });
    }

    /**
     * Run a browser call that carries a resolved secret; scrub the error
     * (Playwright echoes `fill("value")` in its call log) before it escapes.
     */
    async #secretAct(fn) {
        try {
            return await fn();
        } catch (err) {
            throw scrubError(err);
        }
    }

    /**
     * fill/type with secret substitution. A field may truncate or reformat
     * what it was given (maxlength, input masks), and the page then echoes
     * THAT, not the secret: read the field back and redact it too.
     */
    async #typeInto(locator, method, value) {
        const resolved = this.#secretText(value);
        await this.#secretAct(async () => {
            const read = async () => {
                try { return await locator.inputValue({ timeout: 1000 }); } catch { return undefined; /* not an input */ }
            };
            const before = method === 'fill' ? await read() : undefined;
            await locator[method](resolved);
            const echoed = await read();
            // Redact whatever the field kept of a secret BEFORE judging it, so a
            // reformatted secret is registered even when the fill then fails.
            if (resolved !== value) this.#registerEcho(value, resolved, echoed);
            // A fill the page swallowed (a modal in front, a script resetting the
            // field) must not pass as done. Compared in place: neither value is
            // ever logged or put in the error.
            if (method === 'fill' && typeof echoed === 'string' && !fillTook(before, echoed, resolved)) {
                throw new Error('fill did not take: the field does not hold the requested value (match=false)');
            }
        });
    }

    /**
     * Register what a field kept of a secret (truncated by maxlength, reformatted
     * by a mask) so it is redacted wherever the page echoes it. An echo of 4+
     * chars is always registered. A shorter one (maxlength <= 3) is registered
     * only if it is a prefix of the secret ignoring separators, and the global
     * redaction of that 1-3 char string over-matches elsewhere in prompts and
     * logs: the deliberate trade-off versus leaking part of the secret.
     */
    #registerEcho(placeholderValue, resolved, echoed) {
        if (typeof echoed !== 'string' || !echoed || echoed === resolved) return;
        const name = findSecretNames(placeholderValue)[0];
        if (!name) return;
        if (echoed.length >= 4) {
            this.secretScope.register(name, echoed);
            return;
        }
        const alnum = (x) => x.replace(/[^\p{L}\p{N}]/gu, '');
        if (alnum(echoed) && alnum(resolved).startsWith(alnum(echoed))) {
            this.secretScope.register(name, echoed, { min: 1 });
        }
    }

    /** Forget every value this run resolved (call when the run's output has been delivered). */
    releaseSecrets() {
        this.secretScope.release();
    }

    async executeTask(taskDescription) {
        if (this.taskText == null) {
            // Direct API use (no parseTaskDescription): the plan is the caller's own.
            this.#adoptSecrets(JSON.stringify(taskDescription));
        } else {
            // The plan comes from a model / plan cache: it may only reuse
            // placeholders the caller wrote, never invent one.
            for (const name of findSecretNames(JSON.stringify(taskDescription))) {
                if (!this.secretNames.has(name)) {
                    throw new CliError(
                        'SECRET_NOT_ALLOWED',
                        `The task plan references {{secret:${name}}}, which is not in the task prompt; refusing to run it.`,
                    );
                }
            }
        }
        this.executionIndex = 0;
        this.extractOrdinal = 0;
        logger.info('Executing task', {
            url: taskDescription.url,
            instructionCount: taskDescription.instructions.length
        });

        const taskStartMs = Date.now();
        streamer.taskStart({ prompt: taskDescription.url });

        // Long-run progress feedback (kit/progress + kit/stream). N is known
        // now; advance per top-level instruction; render to stderr only.
        const progress = new ProgressFeedback({
            total: taskDescription.instructions.length,
            quiet: this.quiet,
        });

        // Initialize cache, augmentation engine and infra manager
        await this.cacheManager.init();
        await this.augmentationEngine.init();
        await this.healingService.init();
        await infraManager.init();
        this.url = taskDescription.url;

        // Reset observability buffer; set page origin for cross-origin detection
        try {
            this.observabilityBuffer.pageOriginHost = new URL(taskDescription.url).host;
        } catch {
            this.observabilityBuffer.pageOriginHost = null;
        }
        this.observabilityBuffer.clear();
        this.dialogManager.clear();

        // Re-attach listeners each task (they were removed in the previous finally)
        const page = this.ctx.page;
        if (page?.on) {
            page.on('console', this._onConsole);
            page.on('request', this._onRequest);
            page.on('response', this._onResponse);
        }

        try {
            // WSM pre-flight: warn if domain has prior failures in workspace history
            const priorFailures = await wsmAdapter.queryDomainFailureCount(taskDescription.url);
            if (priorFailures > 0) {
                logger.warn('WSM pre-flight: prior failures detected at this domain', {
                    url: sanitizeUrlForStream(taskDescription.url),
                    priorFailures,
                });
            }

            const reusePage = process.env.BROWSER_REUSE_PAGE?.toLowerCase() === 'true';
            const skipNav = reusePage && taskDescription.url === 'current';
            this.snapshotDiffer.reset();
            const navStart = Date.now();
            try {
                if (skipNav) {
                    logger.debug('Reusing current page', { url: this.ctx.page.url() });
                } else {
                    logger.debug('Navigating to URL', { url: taskDescription.url });
                    await navigateAndSettle(this.ctx.page, taskDescription.url);
                }
                streamer.navigation({ url: sanitizeUrlForStream(taskDescription.url), status: 'success' });
                // WSM: record successful navigation
                await wsmAdapter.recordToolCall(
                    'navigate',
                    { url: sanitizeUrlForStream(taskDescription.url) },
                    { status: 'success' },
                    Date.now() - navStart,
                );
            } catch (err) {
                streamer.navigation({ url: sanitizeUrlForStream(taskDescription.url), status: 'error', error: err.message });
                // WSM: record navigation failure
                await wsmAdapter.recordToolCall(
                    'navigate',
                    { url: sanitizeUrlForStream(taskDescription.url) },
                    { status: 'error', error: err.message },
                    Date.now() - navStart,
                );
                throw err;
            }
            await this.#waitJitteredDelay(PAGE_LOADING_DELAY_MS);

            logger.debug('Preparing page');
            await this.#preparePage();

            if (this.captureHead) await this.#captureHead();

            logger.info('Starting instruction execution', {
                count: taskDescription.instructions.length
            });
            await this.#executeTopLevelInstructions(taskDescription.instructions, progress);

            progress.finish('task complete');
            logger.info('Task execution completed successfully');
            streamer.taskEnd({ startMs: taskStartMs, status: 'success' });
        } catch (error) {
            progress.fail('task failed');
            logger.error('Task execution failed', {
                url: taskDescription.url,
                executionIndex: this.executionIndex,
                error: error.message
            });
            streamer.taskEnd({ startMs: taskStartMs, status: 'error', error: error.message });
            // WSM: persist diagnostic buffer on failure for auditing
            const diagText = this.observabilityBuffer.flush();
            await wsmAdapter.recordDiagnostics(diagText, sanitizeUrlForStream(taskDescription.url));
            throw error;
        } finally {
            const page = this.ctx.page;
            if (page?.off) {
                page.off('console', this._onConsole);
                page.off('request', this._onRequest);
                page.off('response', this._onResponse);
            }
        }
    }

    /**
     * Read the loaded page's head metadata. A failure never fails the task:
     * the caller gets `head: {error}` and still gets its extracts.
     */
    async #captureHead() {
        try {
            // page.evaluate() has no timeout of its own: bound the read so a
            // wedged page cannot hold the run (it still gets its extracts).
            this.head = await withTimeout(
                collectHead(this.ctx.page),
                readMsEnv('IBR_HEAD_TIMEOUT_MS', HEAD_CAPTURE_TIMEOUT_MS, { allowZero: false }),
                'head capture',
            );
        } catch (err) {
            logger.warn('Head metadata capture failed', { error: err.message });
            this.head = { error: err.message };
        }
    }

    async parseTaskDescription(text) {
        if (!text || typeof text !== 'string' || text.trim().length === 0) {
            throw new Error(
                'Task description cannot be empty. ' +
                'Pass a non-empty string prompt, e.g.: "url: https://example.com\\ninstructions:\\n  - click the login button"'
            );
        }

        // Original user text: stable across runs (the parsed instruction
        // prompts are LLM-rewritten and drift). Basis of extract cache keys.
        this.taskText = text;
        this.#adoptSecrets(text);

        const plan = await this.#parsePlan(text);
        // Fields declared out-of-band (tool YAML) go on the plan's extract step.
        if (this.declaredFields?.length && !applyDeclaredFields(plan, this.declaredFields)) {
            logger.warn('Declared fields not applied: the plan needs exactly one extract step without its own fields', { fields: this.declaredFields });
        }
        return plan;
    }

    /** Plan for `text`: cache first, else the planner. */
    async #parsePlan(text) {
        // Plan cache: same text + model + parser prompt + ibr version replays
        // the parse result with no LLM call. --param / tool params / stdin are
        // already interpolated into `text`, so they are part of the key.
        await this.cacheManager.init();
        const planKey = this.cacheManager.generatePlanKey({
            text,
            provider: this.ctx.aiProvider.provider,
            model: this.ctx.aiProvider.model,
            promptVersion: taskParsePromptVersion(),
            version: IBR_VERSION,
        });
        const entry = await this.cacheManager.get('plan', planKey);
        if (entry?.plan) {
            try {
                validateTaskDescription(entry.plan);
                assertKnownInstructions(entry.plan.instructions);
                this.planStats.cached = true;
                logger.info('Task plan served from cache', { url: entry.plan.url });
                return structuredClone(entry.plan);
            } catch (err) {
                logger.warn('Cached task plan invalid; re-parsing', { error: err.message });
                await this.cacheManager.invalidate('plan', planKey);
            }
        }

        const taskDescription = await this.#parseTaskViaLlm(text);
        try { assertKnownInstructions(taskDescription.instructions); } catch { return taskDescription; } // never cache a plan we cannot run
        await this.cacheManager.set('plan', planKey, { plan: taskDescription, metadata: { ibrVersion: IBR_VERSION } });
        return taskDescription;
    }

    async #parseTaskViaLlm(text) {
        logger.info('Parsing task description', {
            inputLength: text.length,
            preview: text.substring(0, 100)
        });

        const messages = makeTaskDescriptionMessage(text);

        try {
            const response = await generateAIResponse(
                this.ctx.aiProvider.modelInstance,
                messages,
                { temperature: 0 }
            );

            this.#updateTokenUsage(response.usage);
            this.planStats.calls += 1;
            this.planStats.tokens.prompt += response.usage?.promptTokens || 0;
            this.planStats.tokens.completion += response.usage?.completionTokens || 0;
            this.planStats.tokens.total += (response.usage?.promptTokens || 0) + (response.usage?.completionTokens || 0);

            const output = response.content?.trim();
            if (!output) {
                throw new Error(
                    'AI model returned an empty response while parsing the task description. ' +
                    'Verify AI_PROVIDER and the corresponding API key are set correctly. ' +
                    'If the prompt is very short, try adding more context about the target URL and desired actions.'
                );
            }

            let taskDescription;
            try {
                taskDescription = validateAndParseJSON(output, 'Task description parsing');
            } catch (parseErr) {
                logger.error(createParseErrorMessage('task description', output, parseErr));
                throw parseErr;
            }

            // Validate structure
            validateTaskDescription(taskDescription);

            logger.info('Task description parsed successfully', {
                url: taskDescription.url,
                instructionCount: taskDescription.instructions.length,
                promptTokens: response.usage.promptTokens,
                completionTokens: response.usage.completionTokens
            });

            return taskDescription;
        } catch (error) {
            logger.error('Task description parsing failed', {
                error: error.message,
                stage: 'parseTaskDescription'
            });
            throw error;
        }
    }

    async #conditionInstruction(instruction) {
        const context = createErrorContext('condition instruction', {
            instructionIndex: this.executionIndex
        });

        logger.info(`${context}: ${instruction.prompt}`);

        try {
            await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);
            const { isAria } = await this.#getPageContext();
            const elements = await this.#findElements(instruction.prompt);

            if (elements.length > 0) {
                logger.debug(`${context}: Condition TRUE, executing success path`, {
                    elementCount: elements.length,
                    successInstructions: instruction.success_instructions?.length || 0
                });
                await this.#executeInstructions(instruction.success_instructions);
            } else {
                logger.debug(`${context}: Condition FALSE, executing failure path`, {
                    failureInstructions: instruction.failure_instructions?.length || 0
                });
                await this.#executeInstructions(instruction.failure_instructions);
            }

            logger.info(`${context} completed`);

            // --annotate mode: capture screenshot after condition evaluation
            if (this.annotateMode && elements?.length > 0) {
                const shotPath = tmpPath(`ibr-annotate-step-${this.executionIndex}-${Date.now()}.png`);
                await this.annotationService.captureAnnotatedScreenshot(
                    elements || [],
                    shotPath,
                    isAria ? null : this.domSimplifier.xpaths
                ).catch(() => {}); // non-fatal
                // WSM: record artifact
                await wsmAdapter.recordArtifact(shotPath, 'screenshot').catch(() => {});
            }
        } catch (error) {
            const alreadyAnnotated = error.message.includes('--- observability ---');
            const obs = alreadyAnnotated ? '' : this.observabilityBuffer.flush();
            const errMsg = alreadyAnnotated
                ? error.message
                : `${error.message}\n--- observability ---\n${obs}`;
            logger.error(`${context} failed`, {
                error: errMsg,
                executionIndex: this.executionIndex
            });
            throw alreadyAnnotated
                ? error
                : ensureCliError(error, 'RUNTIME_ERROR', { message: errMsg });
        }
    }

    /**
     * A loop iteration made no progress when it ran no page-affecting step
     * (action, wait, human hand-off), produced extracts, left the URL
     * unchanged, and extracted exactly what the previous iteration did.
     * Extract-free iterations never count: an empty or wait-free body may
     * be polling a page that changes on its own.
     */
    static #isNoProgress(previous, current) {
        return previous !== null
            && current.pageSteps === 0
            && current.extractCount > 0
            && current.url === previous.url
            && current.data === previous.data;
    }

    async #loopInstruction(instruction) {
        const context = createErrorContext('loop instruction', {
            instructionIndex: this.executionIndex
        });

        logger.info(`${context}: ${instruction.prompt}`);

        try {
            let iterationCount = 0;
            const maxIterations = 100; // Safety limit

            let previous = null;
            let stalled = false;

            while (iterationCount < maxIterations) {
                await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);
                const elements = await this.#findElements(instruction.prompt);

                if (elements.length > 0) {
                    iterationCount++;
                    logger.debug(`${context}: Iteration ${iterationCount}, condition TRUE, executing loop body`, {
                        elementCount: elements.length,
                        loopInstructions: instruction.instructions?.length || 0
                    });
                    await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);
                    const extractsBefore = this.extracts.length;
                    const pageStepsBefore = this._pageStepCount;
                    try {
                        await this.#executeInstructions(instruction.instructions);
                    } catch (bodyError) {
                        // A body step whose target is gone after re-ask and healing
                        // ("click Load more" on the last page) ends the loop.
                        // Only a click whose target stayed missing after the re-ask
                        // and healing, on a later iteration, is a normal end
                        // ("Load more" gone). Iteration 1, fills and descriptor
                        // errors are real failures.
                        const normalEnd = bodyError?.code === 'ELEMENT_NOT_FOUND'
                            && bodyError.healingExhausted === true
                            && bodyError.action === 'click'
                            && iterationCount > 1;
                        if (!normalEnd) throw bodyError;
                        const reason = `click target not found after re-ask and healing: ${String(bodyError.message).split('\n')[0]}`;
                        logger.info(`${context}: Iteration ${iterationCount} ended the loop, target not found: ${reason}`);
                        streamer.loopEnded({ step: this.executionIndex, iteration: iterationCount, reason });
                        break;
                    }

                    const current = {
                        pageSteps: this._pageStepCount - pageStepsBefore,
                        url: this.#getCurrentPageUrl(),
                        data: JSON.stringify(this.extracts.slice(extractsBefore)),
                        extractCount: this.extracts.length - extractsBefore,
                    };
                    if (Operations.#isNoProgress(previous, current)) {
                        stalled = true;
                        logger.warn(`${context}: Iteration ${iterationCount} made no progress (same page, same extracted data as the previous iteration), breaking loop`);
                        break;
                    }
                    previous = current;
                } else {
                    logger.debug(`${context}: Condition FALSE, breaking loop`, {
                        totalIterations: iterationCount
                    });
                    break;
                }
            }

            if (!stalled && iterationCount >= maxIterations) {
                logger.warn(`${context}: Reached maximum iteration limit (${maxIterations}), breaking to prevent infinite loop`);
            }

            logger.info(`${context} completed`, {
                totalIterations: iterationCount
            });
            this.executionIndex++;
        } catch (error) {
            const alreadyAnnotated = error.message.includes('--- observability ---');
            const obs = alreadyAnnotated ? '' : this.observabilityBuffer.flush();
            const errMsg = alreadyAnnotated
                ? error.message
                : `${error.message}\n--- observability ---\n${obs}`;
            logger.error(`${context} failed`, {
                error: errMsg,
                executionIndex: this.executionIndex
            });
            throw alreadyAnnotated
                ? error
                : ensureCliError(error, 'RUNTIME_ERROR', { message: errMsg });
        }
    }

    /**
     * Cache-key text for the next extract step: the user's original task text
     * (URL masked so family keys span ids) + extract-step ordinal. Falls back
     * to the parsed instruction prompt when no original text is known
     * (executeTask called without parseTaskDescription).
     */
    #extractKeyText(instructionPrompt) {
        const ordinal = this.extractOrdinal ?? 0;
        this.extractOrdinal = ordinal + 1;
        if (!this.taskText) return instructionPrompt;
        let text = this.taskText;
        for (const u of new Set([this.url, this.url?.replace(/\/$/, '')])) {
            if (u) text = text.split(u).join('<url>');
        }
        return `${text}\n#extract-step-${ordinal}`;
    }

    async #extractInstruction(instruction) {
        const context = createErrorContext('extract instruction', {
            instructionIndex: this.executionIndex,
            instructionName: instruction.name
        });

        logger.info(`${context}: ${instruction.prompt}`);

        try {
            await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);

            this.#resetVisualRepresentation();

            // Maps built with value attrs on must not serve runs with it off
            // (and vice versa): the LLM saw different attributes.
            const keyText = this.#extractKeyText(instruction.prompt)
                + (this.valueAttrs ? '\n#value-attrs' : '');
            this._extractStep = (this.extractOrdinal ?? 1) - 1;

            let extract;
            let response;

            if (this.mode === 'visual') {
                // --mode visual: extract-from-image (SPEC Unit 3). Same sink
                // (this.extracts) and same parse/verdict handling as the text
                // path — only the source representation differs.
                logger.debug('Sending visual extract instruction to AI', {
                    promptLength: instruction.prompt.length,
                });
                const visualResult = await this.#resolveVisualExtract(instruction.prompt + fieldHint(instruction));
                extract = visualResult.extract;
                response = { usage: visualResult.usage };
                this.#skipMap('mode_not_dom', 'visual mode has no DOM to map');
            } else {
                const { context: pageContext, domTree, isAria } = await this.#getPageContext({ forExtract: true });

                // Every non-visual mode: try replaying a cached page map (xpaths)
                // from the live DOM before paying for an LLM call. Replay reads
                // the live DOM, so the prompt representation is irrelevant.
                // Maps are only built from DOM-representation runs (_x refs).
                const mapCache = domTree
                    ? {
                        key: this.cacheManager.generateKey(this.url, keyText, 'extract'),
                        sig: createStructuralSignature(domTree),
                        sigRows: createRowTolerantSignature(domTree)
                    }
                    : null;
                if (isAria) this.#skipMap('mode_not_dom', 'aria mode has no xpath refs');
                if (mapCache && this.extractFamily) {
                    if (typeof this.cacheManager.familyPattern === 'function' && !this.cacheManager.familyPattern(this.url)) {
                        this.#skipMap('family_no_wildcard', 'URL has no id-shaped path segment');
                    }
                    mapCache.familyKeys = {
                        items: this.cacheManager.generateFamilyKey(this.url, keyText, mapCache.sig),
                        list: this.cacheManager.generateFamilyKey(this.url, keyText, mapCache.sigRows)
                    };
                }

                let replayed = mapCache ? await this.#replayExtractMap(mapCache) : null;
                // Layout family: only when this URL has no usable exact map
                // (absent / signature mismatch). A failed exact replay means this
                // very page drifted, so a sibling's map is not tried.
                let probation = null;
                if (!replayed && mapCache?.familyKeys && !mapCache.exactFailed) {
                    const fam = await this.#replayFamilyMap(mapCache);
                    if (fam?.verified) replayed = fam.values;
                    else if (fam) probation = fam;
                }
                if (replayed) {
                    extract = replayed;
                    response = { usage: { promptTokens: 0, completionTokens: 0 } };
                    logger.info(`${context} completed (EXTRACT MAP HIT)`);
                } else {
                    if (mapCache) this.cacheStats.misses += 1;
                    const makeExtract = isAria ? makeExtractInstructionMessage : makeExtractInstructionMessageDom;
                    const messages = makeExtract(instruction.prompt + fieldHint(instruction), pageContext);

                    logger.debug('Sending extract instruction to AI', {
                        promptLength: instruction.prompt.length,
                        contextLength: pageContext.length
                    });

                    response = await generateAIResponse(
                        this.ctx.aiProvider.modelInstance,
                        messages,
                        { temperature: this.temperature }
                    );

                    const output = response.content?.trim();

                    try {
                        if (output) {
                            const parsed = parseExtractionResponse(output);
                            extract = Array.isArray(parsed) ? parsed : [parsed];
                        } else {
                            extract = [];
                        }
                    } catch (parseErr) {
                        logger.warn(createParseErrorMessage('extraction', output, parseErr));
                        extract = [];
                    }

                    if (!isAria) {
                        const { items, refs } = stripExtractRefs(extract);
                        extract = items;
                        if (mapCache) {
                            let storeItems = items;
                            let storeRefs = refs;
                            // Probation match: output + exact map use the stored
                            // map's field names. Mismatch keeps the LLM names.
                            if (probation && extractsMatch(probation.values, items)) {
                                extract = probation.values;
                                const aligned = alignToStoredNames(probation.values, items, refs);
                                if (!aligned) this.#skipMap('ambiguous_names', 'repeated values in a record: LLM field names cannot be aligned to the stored map');
                                storeItems = aligned?.items ?? null;
                                storeRefs = aligned?.refs ?? null;
                            }
                            const schema = storeItems ? await this.#storeExtractMap(mapCache, storeItems, storeRefs, domTree) : null;
                            if (mapCache.familyKeys) await this.#settleFamily(mapCache, items, schema, probation);
                        }
                    }
                }
            }

            this.#updateTokenUsage(response.usage);

            // Outcome gate: declared fields that ALL came back empty are a
            // failure (re-ask once, heal once, else EXTRACT_EMPTY).
            if (hasDeclaredFields(instruction)) {
                const kind = classifyExtract(extract, instruction.fields);
                if (kind === 'ok') extract = remapDeclaredKeys(extract, instruction.fields);
                else if (kind === 'mismatch') extract = await this.#reaskFieldNames(context, instruction, extract);
                else if (kind === 'empty') extract = await this.#recoverEmptyExtract(context, instruction);
            }

            this.extracts.push(redactDeep(extract));

            // Emit one NDJSON event per extracted field
            // extract is already an array (parseExtractionResponse normalises it above)
            for (const item of extract) {
                if (item && typeof item === 'object') {
                    for (const [field, value] of Object.entries(item)) {
                        const safeValue = (value !== null && typeof value === 'object') ? String(value) : value;
                        streamer.extract({ field, value: safeValue, status: 'success' });
                    }
                }
            }

            // WSM: record extract result in workspace timeline
            if (extract.length > 0) {
                const totalFields = extract.reduce(
                    (sum, item) => item && typeof item === 'object'
                        ? sum + Object.keys(item).length
                        : sum,
                    0,
                );
                await wsmAdapter.recordToolCall(
                    'extract',
                    { prompt: instruction.prompt },
                    { status: 'success', fields: totalFields },
                    0,
                );
            }

            logger.info(`${context} completed`, {
                extractedFields: Object.keys(extract).length,
                promptTokens: response.usage.promptTokens,
                completionTokens: response.usage.completionTokens
            });

            // --annotate mode: capture screenshot of page during extraction
            if (this.annotateMode) {
                const shotPath = tmpPath(`ibr-annotate-step-${this.executionIndex}-${Date.now()}.png`);
                await this.ctx.page.screenshot({ path: shotPath }).catch(() => {}); // non-fatal
                // WSM: record artifact
                await wsmAdapter.recordArtifact(shotPath, 'screenshot').catch(() => {});
            }
        } catch (error) {
            const alreadyAnnotated = error.message.includes('--- observability ---');
            const obs = alreadyAnnotated ? '' : this.observabilityBuffer.flush();
            const errMsg = alreadyAnnotated
                ? error.message
                : `${error.message}\n--- observability ---\n${obs}`;
            logger.error(`${context} failed`, {
                error: errMsg,
                executionIndex: this.executionIndex
            });
            streamer.instructionError({ instructionType: 'extract', error: error.message });
            throw alreadyAnnotated
                ? error
                : ensureCliError(error, 'RUNTIME_ERROR', { message: errMsg });
        }
    }

    /**
     * A fresh, uncached extraction of the current page (no map replay).
     * @returns {Promise<Array>}
     */
    async #extractOnce(instruction, note = null) {
        const prompt = (note ? `${instruction.prompt}\n\n${note}` : instruction.prompt) + fieldHint(instruction);
        if (this.mode === 'visual') {
            const visual = await this.#resolveVisualExtract(prompt);
            return visual.extract;
        }
        const { context: pageContext, isAria } = await this.#getPageContext();
        const makeExtract = isAria ? makeExtractInstructionMessage : makeExtractInstructionMessageDom;
        const response = await generateAIResponse(
            this.ctx.aiProvider.modelInstance,
            makeExtract(prompt, pageContext),
            { temperature: this.temperature }
        );
        this.#updateTokenUsage(response.usage);
        const output = response.content?.trim();
        let extract = [];
        try {
            if (output) {
                const parsed = parseExtractionResponse(output);
                extract = Array.isArray(parsed) ? parsed : [parsed];
            }
        } catch (parseErr) {
            logger.warn(createParseErrorMessage('extraction', output, parseErr));
        }
        return isAria ? extract : stripExtractRefs(extract).items;
    }

    /**
     * The model returned values, but under keys that match none of the
     * declared fields. That is not an empty extract: nothing to heal. Ask
     * once more with the exact key names; keep the original data if the
     * answer is no better.
     */
    async #reaskFieldNames(context, instruction, extract) {
        const fields = instruction.fields;
        logger.info(`${context}: values came back under other keys than the declared fields, re-asking once`, { fields });
        this.#resetVisualRepresentation();
        const again = await this.#extractOnce(instruction,
            `Note: the previous answer used other key names. Return each record with exactly these keys: ${fields.join(', ')}.`);
        if (classifyExtract(again, fields) === 'ok') return remapDeclaredKeys(again, fields);
        logger.warn(`${context}: keys still differ from the declared fields; keeping the extracted values`, { fields });
        return extract;
    }

    /**
     * Declared fields all came back empty: re-ask once with a fresh
     * snapshot, then give healing one outcome-verified attempt, then fail
     * with EXTRACT_EMPTY. Returns the first populated extract.
     */
    async #recoverEmptyExtract(context, instruction) {
        const fields = instruction.fields;
        logger.info(`${context}: every declared field is empty, re-asking once`, { fields });
        this.#resetVisualRepresentation();
        const note = `Note: the previous answer left every requested field (${fields.join(', ')}) empty. ` +
            `Look again at the current page and fill them from it; leave a field empty only if the page truly lacks it.`;
        const again = await this.#extractOnce(instruction, note);
        const againKind = classifyExtract(again, fields);
        if (againKind === 'ok') return remapDeclaredKeys(again, fields);
        if (againKind === 'mismatch') return again; // values exist under other keys: nothing to heal

        const error = new CliError(
            'EXTRACT_EMPTY',
            `Extract returned no value for any declared field (${fields.join(', ')}): "${instruction.prompt}". ` +
            `The page may not show the data (blocked, still loading, or changed). ` +
            `Run "ibr snap <url> -i" to inspect the page.`,
            { step: this.executionIndex, action: 'extract' }
        );
        if (!this.ignoreAugmentations) {
            let healed = null;
            const fix = await this.#healCall(
                instruction, null, error,
                {
                    allowRelocate: false,
                    baseline: false, // the re-ask above just came back empty
                    verify: async () => {
                        const e = await this.#extractOnce(instruction, null);
                        if (classifyExtract(e, fields) !== 'ok') return false;
                        healed = e;
                        return true;
                    },
                },
            );
            if (fix && healed && fix.action !== 'switch_provider' && fix.action !== 'relocate') {
                await this.augmentationEngine.upsertRule(fix);
                await this.healingService.commit(fix);
                return healed;
            }
        }
        throw error;
    }

    /**
     * Classify the cached entry for the live page: {schema} when replayable,
     * else {reason} (version_mismatch | shape_invalid | signature_drift).
     */
    #usableMap(cached, sig, sigRows) {
        const schema = cached?.schema;
        if (!schema || schema.schemaVersion !== EXTRACT_MAP_VERSION) return { reason: 'version_mismatch' };
        if (schema.kind === 'list') {
            if (!schema.container || !schema.rowTag || !schema.fields) return { reason: 'shape_invalid' };
            if (!sigRows || cached.metadata?.lastDomSignature !== sigRows) return { reason: 'signature_drift' };
        } else if (schema.kind !== 'items' || !Array.isArray(schema.items)) {
            return { reason: 'shape_invalid' };
        } else if (!sig || cached.metadata?.lastDomSignature !== sig) {
            return { reason: 'signature_drift' };
        }
        return { schema };
    }

    /**
     * Read a map's fields from the live DOM. Strict: throws MapReplayError
     * unless every field of every item/row has a non-empty value (list fields:
     * a non-empty array of non-empty strings) and counts hold: items maps
     * return exactly the stored record count; row maps >= 1 row.
     * List-valued fields: items maps read each stored source in order (fixed
     * count); row maps read {list} per index or {each} = every same-tag child
     * of the row-relative parent (variable count, >= 1).
     */
    async #runMap(schema) {
        if (schema.kind === 'list') {
            const rows = await this.ctx.page.evaluate(({ extractMapList }) => {
                const { container, rowTag, fields } = extractMapList;
                const readNode = (node, attr) => {
                    if (!node) return null;
                    if (attr) return (node.getAttribute(attr) || '').trim();
                    const own = Array.from(node.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
                    return own || (node.textContent || '').trim();
                };
                const rel = (row, segs) => (segs.length
                    ? document.evaluate(`./${segs.join('/')}`, row, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
                    : row);
                const one = (row, spec) => (Array.isArray(spec)
                    ? readNode(rel(row, spec), null)
                    : readNode(rel(row, spec.segs), spec.attr));
                const read = (row, spec) => {
                    if (!Array.isArray(spec) && spec.list) return spec.list.map(e => one(row, e));
                    if (!Array.isArray(spec) && spec.each) {
                        const parent = rel(row, spec.each.segs);
                        if (!parent) return null;
                        const snap = document.evaluate(`./${spec.each.tag}`, parent, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
                        const out = [];
                        for (let k = 0; k < snap.snapshotLength; k++) out.push(readNode(snap.snapshotItem(k), spec.each.attr));
                        return out;
                    }
                    return one(row, spec);
                };
                const snap = document.evaluate(`${container}/${rowTag}`, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
                const out = [];
                for (let i = 0; i < snap.snapshotLength; i++) {
                    const row = snap.snapshotItem(i);
                    const item = {};
                    for (const [f, spec] of Object.entries(fields)) item[f] = read(row, spec);
                    out.push(item);
                }
                return out;
            }, { extractMapList: { container: schema.container, rowTag: schema.rowTag, fields: schema.fields } });

            validateReplay(rows, null, (_i, f) => {
                const spec = schema.fields[f];
                return !!spec && !Array.isArray(spec) && !!(spec.list || spec.each);
            });
            return rows;
        }
        const values = await this.ctx.page.evaluate(({ extractMapItems }) => {
            const one = (spec) => {
                const xp = typeof spec === 'string' ? spec : spec.xpath;
                const node = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
                if (!node) return null;
                if (typeof spec !== 'string') return (node.getAttribute(spec.attr) || '').trim();
                const own = Array.from(node.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
                return own || (node.textContent || '').trim();
            };
            return extractMapItems.map(item => Object.fromEntries(
                Object.entries(item).map(([f, spec]) => [f, Array.isArray(spec) ? spec.map(one) : one(spec)])
            ));
        }, { extractMapItems: schema.items });

        validateReplay(values, schema.items.length, (i, f) => Array.isArray(schema.items[i]?.[f]));
        return values;
    }

    /** Log + record a replay rejection (info summary, `prefix` marks family maps). */
    #skipReplay(error, prefix = '') {
        const known = error instanceof MapReplayError;
        this.#skipMap(`${prefix}${known ? error.code : 'replay_error'}`, known ? error.detail : error.message);
    }

    /** Why get() returned nothing, when the cache says (ttl_expired / failure_limit). */
    #cacheMissReason() {
        const r = this.cacheManager.lastMissReason;
        return typeof r === 'string' ? r : null;
    }

    /**
     * Replay the exact-URL cached extract map against the live DOM. Returns the
     * extracted items on success, or null (miss / drift / selector miss / empty
     * value). Sets mapCache.exactFailed when a replay was attempted and failed.
     */
    async #replayExtractMap(mapCache) {
        const { key, sig, sigRows } = mapCache;
        const cached = await this.cacheManager.get('extract', key);
        if (!cached) {
            const why = this.#cacheMissReason();
            if (why) this.#skipMap(why, 'cached extract map no longer usable');
            return null;
        }
        const { schema, reason } = this.#usableMap(cached, sig, sigRows);
        if (!schema) {
            this.#skipMap(reason, reason === 'signature_drift' ? 'page structure differs from the stored map' : `stored map schemaVersion ${cached.schema?.schemaVersion}, expected ${EXTRACT_MAP_VERSION}`);
            return null;
        }
        try {
            const values = await this.#runMap(schema);
            await this.cacheManager.recordSuccess('extract', key);
            this.cacheStats.hits += 1;
            this.recordMapReused();
            return values;
        } catch (error) {
            logger.debug('Extract map replay failed', { error: error.message });
            this.#skipReplay(error);
            mapCache.exactFailed = true;
            await this.cacheManager.recordFailure('extract', key);
            return null;
        }
    }

    /**
     * Layout-family lookup (opt-in). Returns:
     *  - { verified: true, values }: verified family replayed (counters bumped)
     *  - { verified: false, key, values }: unverified family replayed; caller
     *    must run the LLM and compare (probation)
     *  - null: no usable family entry / replay failed (strike on the family)
     * An unverified family created by this very URL is skipped: replaying it
     * on its own page is no evidence the layout generalizes.
     */
    async #replayFamilyMap(mapCache) {
        const { sig, sigRows, familyKeys } = mapCache;
        for (const kind of ['list', 'items']) {
            const key = familyKeys[kind];
            if (!key) continue;
            const cached = await this.cacheManager.get('extract', key);
            if (!cached) {
                const why = this.#cacheMissReason();
                if (why) this.#skipMap(`family_${why}`, 'cached family map no longer usable');
                continue;
            }
            const fam = cached?.metadata?.family;
            if (!fam || cached.schema?.kind !== kind) continue;
            const { schema, reason } = this.#usableMap(cached, sig, sigRows);
            if (!schema) { this.#skipMap(`family_${reason}`, 'stored family map not replayable'); continue; }
            if (!fam.verified && fam.createdFor === this.cacheManager.urlIdentity(this.url)) {
                this.#skipMap('family_unverified_creator', 'unverified family was created by this URL: replay is no evidence it generalizes');
                continue;
            }
            try {
                const values = await this.#runMap(schema);
                if (!fam.verified) return { verified: false, key, values };
                await this.cacheManager.recordSuccess('extract', key);
                this.cacheStats.hits += 1;
                this.recordMapFamilyReused();
                return { verified: true, values };
            } catch (error) {
                logger.debug('Extract family map replay failed', { error: error.message });
                this.#skipReplay(error, 'family_');
                await this.cacheManager.recordFailure('extract', key);
            }
        }
        return null;
    }

    /**
     * After an LLM extract in family mode: settle probation (match => verified,
     * mismatch => family deleted) then create a family entry if this layout has
     * none. Counters are not touched (the exact map already counted created).
     */
    async #settleFamily(mapCache, items, schema, probation) {
        if (probation) {
            if (extractsMatch(probation.values, items)) {
                await this.cacheManager.updateMetadata('extract', probation.key, { family: { verified: true } });
                await this.cacheManager.recordSuccess('extract', probation.key);
            } else {
                logger.debug('Extract family probation mismatch; family invalidated');
                this.#skipMap('family_probation_mismatch', 'LLM extraction differs from the family map replay; family invalidated');
                await this.cacheManager.invalidate('extract', probation.key);
            }
        }
        if (!schema) return;
        const isList = schema.kind === 'list';
        const key = mapCache.familyKeys[isList ? 'list' : 'items'];
        if (!key || await this.cacheManager.get('extract', key)) return;
        await this.cacheManager.set('extract', key, {
            schema,
            metadata: {
                lastDomSignature: isList ? mapCache.sigRows : mapCache.sig,
                family: {
                    pattern: this.cacheManager.familyPattern(this.url),
                    createdFor: this.cacheManager.urlIdentity(this.url),
                    verified: false
                }
            }
        });
    }

    /**
     * Read text + source-eligible attributes (base attrs, VALUE_ATTRS, data-*)
     * of every referenced node from the LIVE DOM, so map source resolution
     * sees attributes the simplified tree dropped. Returns null when no live
     * page is usable; callers then fall back to the simplified tree.
     */
    async #readLiveNodes(refs, xpaths) {
        try {
            const xs = [...new Set((refs || []).flatMap(r => r ? Object.values(r).flat() : [])
                .filter(x => Number.isInteger(x) && x >= 0 && x < xpaths.length))];
            if (!xs.length) return null;
            if (typeof this.ctx.page?.evaluate !== 'function') throw new Error('page.evaluate unavailable');
            const rows = await this.ctx.page.evaluate(({ list, names }) => list.map(([x, xp]) => {
                const node = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
                if (!node || node.nodeType !== 1) return null;
                const attrs = {};
                for (const a of node.attributes) {
                    if (names.includes(a.name) || (a.name.startsWith('data-') && a.name !== 'data-ibr-ref')) attrs[a.name] = a.value;
                }
                const own = Array.from(node.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('');
                return [x, { own: own.trim(), text: node.textContent || '', attrs }];
            }), { list: xs.map(x => [x, xpaths[x]]), names: [...ATTR_ORDER, ...VALUE_ATTRS] });
            if (!Array.isArray(rows)) throw new Error('live DOM read returned no rows');
            return new Map(rows.filter(Boolean));
        } catch (error) {
            logger.debug(`extract map skipped (step ${this._extractStep ?? 0}): live_dom_unavailable: source resolution falls back to the simplified tree`, { error: error.message });
            return null;
        }
    }

    /**
     * Live nodes whose own text / kept attribute / textContent equals one of
     * `wanted` (whitespace-collapsed), keyed by x. Candidate pool for
     * inferring missing `_x` refs. Null when no live page is usable.
     */
    async #findLiveCandidates(wanted, xpaths) {
        try {
            if (typeof this.ctx.page?.evaluate !== 'function') throw new Error('page.evaluate unavailable');
            const rows = await this.ctx.page.evaluate(({ list, names, want }) => {
                const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
                const set = new Set(want);
                const out = [];
                list.forEach((xp, x) => {
                    const node = document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
                    if (!node || node.nodeType !== 1) return;
                    const attrs = {};
                    for (const a of node.attributes) {
                        if (names.includes(a.name) || (a.name.startsWith('data-') && a.name !== 'data-ibr-ref')) attrs[a.name] = a.value;
                    }
                    const own = Array.from(node.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
                    const text = node.textContent || '';
                    const hit = set.has(norm(own || text)) || Object.values(attrs).some(v => set.has(norm(v)));
                    if (hit) out.push([x, { own, text, attrs }]);
                });
                return out;
            }, { list: xpaths, names: [...ATTR_ORDER, ...VALUE_ATTRS], want: wanted });
            if (!Array.isArray(rows)) throw new Error('live DOM search returned no rows');
            return new Map(rows);
        } catch (error) {
            logger.debug(`extract map ref inference unavailable (step ${this._extractStep ?? 0}): ${error.message}`);
            return null;
        }
    }

    /** Store the exact-URL map; returns the schema stored, or null. */
    async #storeExtractMap({ key, sig, sigRows }, items, refs, domTree) {
        const live = await this.#readLiveNodes(refs, this.domSimplifier.xpaths);
        const skips = [];
        const xpaths = this.domSimplifier.xpaths;
        const wanted = valuesNeedingRefs(items, refs, xpaths.length, live ? (x) => live.get(x) : undefined);
        const candidates = wanted.length ? await this.#findLiveCandidates(wanted, xpaths) : null;
        const info = {};
        const schema = buildExtractMap(items, refs, xpaths, domTree, live, skips, { candidates, info });
        if (!schema) { this.#skipStore(skips); return null; }
        if (info.inferred?.length) {
            this.mapStats.refsInferred += info.inferred.length;
            logger.debug(`extract map (step ${this._extractStep ?? 0}): ${info.inferred.length} source ref(s) inferred from live DOM: ${info.inferred.map(r => `${r.field}@${r.record}${r.refMismatch ? ' (original ref mismatched)' : ''}`).join(', ')}`);
        }
        const useSig = schema.kind === 'list' ? sigRows : sig;
        if (!useSig) { this.#skipMap('signature_unavailable', 'no structural signature for this page'); return null; }
        await this.cacheManager.set('extract', key, {
            schema,
            metadata: { lastDomSignature: useSig }
        });
        this.cacheStats.created += 1;
        this.recordMapCreated();
        return schema;
    }

    async #actionInstruction(instruction) {
        const context = createErrorContext('action instruction', {
            instructionIndex: this.executionIndex,
            instructionName: instruction.name
        });

        logger.info(`${context}: ${instruction.prompt}`);

        this._secretScopePrompt = instruction.prompt;
        let action;
        let relocation = null;
        let preResolved = null;
        const actionStartMs = Date.now();
        try {
            await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);

            this.#resetVisualRepresentation();

            // Preemptive popup switch: if a popup opened after a
            // previous action, switch to it before trying to find
            // elements. The user's next instruction likely targets
            // the popup, not the original page.
            if (this._pendingPopup) {
                const popup = this._pendingPopup;
                this._pendingPopup = null;
                this._originalPage = this.ctx.page;
                logger.info(`${context}: Switching to popup before action`, {
                    popupUrl: popup.url(),
                });
                this.#switchToPage(popup);
                popup.on('close', () => {
                    if (this._originalPage) {
                        logger.debug('Popup closed, returning to original page');
                        this.#switchToPage(this._originalPage);
                        this._originalPage = null;
                    }
                });
            }

            let isAria = false;

            if (this.mode === 'visual') {
                // --mode visual: resolve the action via Set-of-Marks instead
                // of aria/dom text (SPEC Unit 3, explicit path). No cache —
                // visual calls always re-capture, mirroring the extract path.
                logger.debug('Sending visual action instruction to AI', {
                    promptLength: instruction.prompt.length,
                });
                action = await this.#resolveVisualAction(instruction);
            } else {
                ({ action, isAria } = await this.#resolveTextAction(instruction, context));
            }
            this.#checkActionSecrets(action);

            // A step planned as `click` that reads like a wait ("wait for the
            // results page to load") with nothing to click is a wait. Only when
            // the model found no element: "Wait list" or "wait for X then click
            // it" still click.
            if (instruction.name === 'click' && !instruction._afterWait && !action?.elements?.length
                && (action?.outcome === 'no_element_needed' || action?.outcome === 'not_found')) {
                // "wait for the popup then click Close": the wait part, then the click.
                // Split on the LAST "then" before any action verb; "and" only splits
                // before an unambiguous click verb ("Save and Close" is a button name).
                const prompt = instruction.prompt ?? '';
                const compound = splitWaitThenAct(prompt);
                const asWait = waitPromptOf(compound ? compound.wait : prompt);
                if (asWait) {
                    logger.info(`${context}: click step reads as a wait and has nothing to click, running it as a wait: ${instruction.prompt}`);
                    await this.#waitInstruction({ ...instruction, name: 'wait', prompt: asWait });
                    if (compound) {
                        // The tail alone ("click it") has no referent: resolve the
                        // whole prompt again, without routing it to a wait a second time.
                        logger.info(`${context}: the wait is over, now acting on: ${instruction.prompt}`);
                        await this.#actionInstruction({ ...instruction, _afterWait: true, _tail: compound.tail });
                    }
                    return;
                }
            }

            // The model reported `not_found` for an acting step: a failure in
            // every mode. Re-ask once, then visual (auto) and healing relocate;
            // anything still unresolved raises ELEMENT_NOT_FOUND.
            if (this.#isActingMiss(action, instruction)) {
                const found = await this.#reaskZeroMatch(context, instruction, action, null, 'the requested element', isAria, { reported: true });
                if (found.visualTarget) {
                    streamer.elementRelocated({
                        step: this.executionIndex,
                        from: 'not_found',
                        to: found.visualTarget,
                        via: 'visual',
                    });
                    await this.#completeEscalatedAction(context, instruction, action, found.visualTarget, actionStartMs);
                    return;
                }
                relocation = { from: 'not_found', to: found.locatorDesc, via: found.via };
                ({ action, isAria } = found);
                // Keep the locator the re-ask or healing settled on (scoped,
                // healed): recomputing it from the descriptor loses that.
                if (found.locator && !action.visual) preResolved = { locator: found.locator, locatorDesc: found.locatorDesc };
            }

            if (action && action.elements && action.elements.length > 0) {
                let descriptor = action.elements[0];

                let locator;
                let locatorDesc;
                if (action.visual) {
                    // --mode visual resolution: either the element locator
                    // markMap resolved directly, or (grid strategy) no
                    // element — act on the cell centre via mouse/keyboard.
                    //
                    // Belt-and-braces on the refusal contract: a mark whose
                    // action type the visual path cannot perform is refused
                    // HERE, outside the performAction try/catch below, so
                    // the structured UNSUPPORTED_VISUAL_ACTION reaches the
                    // caller intact instead of being rewrapped as a
                    // RUNTIME_ERROR and sent through healing.
                    // #resolveVisualAction already refuses these up front,
                    // so this guard is unreachable via that route — it keeps
                    // the invariant local to where the action is executed.
                    if (!VISUAL_ACTION_TYPES.has(action.type?.toLowerCase())) {
                        throw this.#unsupportedVisualAction(
                            action.type?.toLowerCase() ?? instruction.name,
                            'a visual mark',
                        );
                    }
                    if (action.visual.locator) {
                        locator = action.visual.locator;
                        locatorDesc = `visual-mark=${action.visual.label}`;
                    } else {
                        locatorDesc = `visual-grid=${action.visual.label}`;
                        await this.#performVisualGridAction(
                            action.visual.gridCenter,
                            action,
                            action.visual.label,
                        );
                        streamer.action({
                            actionType: action.type || instruction.name,
                            selector: locatorDesc,
                            valueLength: action.value != null ? String(action.value).length : 0,
                            status: 'success',
                        });
                        await wsmAdapter.recordToolCall(
                            action.type || instruction.name,
                            { selector: locatorDesc, prompt: instruction.prompt },
                            { status: 'success' },
                            Date.now() - actionStartMs,
                        );
                        await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);
                        this.snapshotDiffer.reset();
                        logger.info(`${context} executed successfully`, { actionType: action.type });

                        if (this.annotateMode) {
                            // Write the marked (grid-overlay) buffer the
                            // model saw — captureAnnotatedScreenshot cannot
                            // do this: it resolves descriptor.x, which a
                            // synthetic visual-mark descriptor never has.
                            await this.#writeVisualAnnotateArtifact();
                        }

                        return;
                    }
                } else if (preResolved) {
                    ({ locator, locatorDesc } = preResolved);
                } else {
                    ({ locator, locatorDesc } = this.#locatorForDescriptor(descriptor, isAria));
                }

                if (!locator) {
                    throw new CliError(
                        'ELEMENT_NOT_FOUND',
                        `Unable to resolve element descriptor: ${JSON.stringify(descriptor)}. ` +
                        `The AI returned a reference that could not be matched to a page element. ` +
                        `Run "ibr snap <url> -i" to inspect available interactive elements and their @refs, ` +
                        `then retry with a more specific prompt.`,
                        { step: this.executionIndex, action: action.type?.toLowerCase() || instruction.name }
                    );
                }

                // Zero-match pre-check (text path): a descriptor that matches
                // nothing is a find miss. Never scroll or act on it; re-ask
                // once against a fresh snapshot instead.
                if (!relocation && !action.visual && await this.#settledCount(locator) === 0) {
                    const found = await this.#reaskZeroMatch(context, instruction, action, locator, locatorDesc, isAria);
                    if (found.visualTarget) {
                        streamer.elementRelocated({
                            step: this.executionIndex,
                            from: locatorDesc,
                            to: found.visualTarget,
                            via: 'visual',
                        });
                        await this.#completeEscalatedAction(context, instruction, action, found.visualTarget, actionStartMs);
                        return;
                    }
                    relocation = { from: locatorDesc, to: found.locatorDesc, via: found.via };
                    ({ action, isAria, descriptor, locator, locatorDesc } = found);
                }

                // Ambiguous target (count > 1): exact accessible name first,
                // then prompt scope, then the single usable candidate, then a
                // re-ask listing the candidates, then healing relocate. Never
                // acts on a multi-match locator (strict-mode violation).
                if (!action.visual) {
                    const resolved = await this.#resolveAmbiguous(context, instruction, action, descriptor, locator, locatorDesc, isAria);
                    if (resolved) {
                        ({ action, isAria, descriptor, locator, locatorDesc } = resolved);
                        if (resolved.relocation) {
                            // One event per step: keep the first `from`.
                            relocation = relocation ? { ...resolved.relocation, from: relocation.from } : resolved.relocation;
                        }
                    }
                }

                try {
                    const actionType = action.type?.toLowerCase();
                    const performAction = async () => {
                        switch (actionType) {
                            case 'click':
                                logger.info(`${context}: Clicking element`, { locator: locatorDesc });
                                await locator.click();
                                break;
                            case 'fill':
                                logger.info(`${context}: Filling element with text`, { locator: locatorDesc, valueLength: action.value?.length || 0 });
                                await this.#typeInto(locator, 'fill', action.value);
                                break;
                            case 'type':
                                logger.info(`${context}: Typing into element`, { locator: locatorDesc, valueLength: action.value?.length || 0 });
                                await this.#typeInto(locator, 'type', action.value);
                                break;
                            case 'press':
                                logger.info(`${context}: Pressing key`, { locator: locatorDesc, key: action.value });
                                await this.#secretAct(() => locator.press(this.#secretText(action.value)));
                                break;
                            default:
                                // No fallthrough to click: performing SOME
                                // other action is strictly worse than
                                // performing none. A visual mark carrying an
                                // unperformable type can no longer reach
                                // here — #resolveVisualAction refuses it up
                                // front (see the guard above this try) — so
                                // this is now only the text path's unknown
                                // type, where an element-scoped scroll is
                                // already satisfied by the
                                // scrollIntoViewIfNeeded above.
                                logger.warn(`${context}: Unknown action type`, { actionType });
                        }
                    };

                    // The same gate every attempt passes: a retry after a heal
                    // never acts on a target that is still hidden, disabled,
                    // read-only or inert.
                    const gatedAction = async () => {
                        if (ACTING_TYPES.has(actionType)) await waitActionable(locator, actionType);
                        await performAction();
                    };

                    try {
                        // Scroll inside the recovery try: a stale locator
                        // times out here first, and that failure needs the
                        // same escalation/healing as a failed action.
                        // Never act on a hidden, disabled, read-only or inert
                        // target (any mode): an unusable target is a failure
                        // that enters healing, not a silent no-op.
                        if (ACTING_TYPES.has(actionType)) await waitActionable(locator, actionType);
                        logger.debug(`Scrolling element into view`, { locator: locatorDesc });
                        await locator.scrollIntoViewIfNeeded();
                        await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);
                        await performAction();
                    } catch (actionError) {
                        // A missing / disallowed secret is not a page problem:
                        // no escalation, no healing, no AI context.
                        if (typeof actionError?.code === 'string' && actionError.code.startsWith('SECRET_')) throw actionError;
                        // A target relocated by healing has already been
                        // through every rung for this instruction: no loop.
                        if (relocation?.via === 'healing') throw actionError;

                        // Auto-mode escalation ladder (aria->dom->visual,
                        // capped) — SPEC Unit 3 auto path: before reaching
                        // for healing, try a visual (Set-of-Marks) attempt
                        // for THIS instruction. Explicit --mode visual never
                        // reaches this catch via a text-action failure (it
                        // never attempts a text action), so it is naturally
                        // excluded — the cap only ever gates this branch.
                        if (this.mode === 'auto') {
                            // The failed text action already carries the
                            // value the model resolved from this prose
                            // (fill/type text, press key) — hand it to the
                            // visual retry so it performs the SAME action
                            // with the SAME value, instead of re-asking.
                            const escalatedTo = await this.#attemptVisualEscalation(instruction, 'text find/act failed', action.value);
                            if (escalatedTo) {
                                // Visual attempt resolved AND executed the
                                // action successfully — record success and
                                // skip healing entirely for this instruction.
                                await this.#completeEscalatedAction(context, instruction, action, escalatedTo, actionStartMs);
                                return;
                            }
                        }

                        // Attempt to heal if not already raw/ignored
                        if (!this.ignoreAugmentations) {
                            // SPEC Unit 4: when an auto-escalation visual attempt
                            // ran for THIS instruction (it resolved a mark, then
                            // the action itself still failed — falling through
                            // here), this._visualRepresentation holds the frame
                            // the model just saw. Pass it so healing's hypothesis
                            // is visually grounded. On the pure-text-failure path
                            // (mode !== 'auto', or auto with no escalation attempt)
                            // #resetVisualRepresentation() left this null, so the
                            // call stays the existing 4-arg call — unchanged.
                            const fix = await this.#healCall(instruction, locator, actionError);
                            if (fix?.action === 'relocate' && fix.locator) {
                                // The target is gone; healing named its
                                // replacement. Retry once there, not persisted.
                                const to = JSON.stringify(fix.descriptor);
                                logger.info(`${context}: Retrying action on relocated target after heal`, { from: locatorDesc, to });
                                relocation = { from: relocation?.from ?? locatorDesc, to, via: 'healing' };
                                locator = fix.locator;
                                locatorDesc = to;
                                await gatedAction();
                            } else if (fix) {
                                if (fix.action === 'switch_provider') {
                                    logger.info(`${context}: Switching infrastructure`, { provider: fix.provider });
                                    // 1. Resolve new infra
                                    const providerRecord = infraManager.resolveProvider(fix.provider);
                                    if (providerRecord) {
                                        // 2. Extract current state (cookies)
                                        const cookies = await this.ctx.page.context().cookies();
                                        
                                        // 3. Teardown current browser
                                        await this.ctx.browserHandle.close();
                                        
                                        // 4. Connect to new infra
                                        // We need resolveBrowser to handle this record kind or similar logic
                                        // Actually, I should update resolveBrowser to support direct record kinds
                                        // But for now, let's assume we can trigger a re-resolve with overrides
                                        const { resolve } = await import('./browser/resolver.js');
                                        const newHandle = await resolve(process.env, { 
                                            // Force the new provider via env override or direct record
                                            BROWSER_CHANNEL: fix.provider
                                        });
                                        
                                        // 5. Restore state
                                        await newHandle.context.addCookies(cookies);
                                        const newPage = await newHandle.context.newPage();
                                        
                                        const resumeUrl = this.#getCurrentPageUrl();

                                        // 6. Update context and resume
                                        this.ctx.browserHandle = newHandle;
                                        this.ctx.page = newPage;
                                        this.annotationService.page = newPage;
                                        this.dialogManager.page = newPage;
                                        this.domSimplifier.page = newPage;
                                        this.visualRepresenter.page = newPage;
                                        this.visualRepresenter.annotationService.page = newPage;

                                        if (resumeUrl) {
                                            await navigateAndSettle(newPage, resumeUrl);
                                        }
                                        
                                        // Re-resolve the locator on the new page
                                        // Note: this assumes descriptor is still valid
                                        locator = resolveElement(newPage, descriptor);
                                        await gatedAction();
                                        await this.healingService.commit(fix);
                                        return;
                                    }
                                }

                                // Retry action ONCE; persist the rule only after the
                                // gated retry succeeded.
                                logger.info(`${context}: Retrying action after successful heal`, { ruleId: fix.id });
                                await gatedAction();
                                await this.augmentationEngine.upsertRule(fix);
                                await this.healingService.commit(fix);
                            } else {
                                throw actionError;
                            }
                        } else {
                            throw actionError;
                        }
                    }

                    if (relocation) {
                        streamer.elementRelocated({ step: this.executionIndex, ...relocation });
                    }
                    streamer.action({
                        actionType: actionType || instruction.name,
                        selector: locatorDesc,
                        valueLength: action.value != null ? String(action.value).length : 0,
                        status: 'success',
                    });
                    // WSM: record browser action in workspace timeline
                    await wsmAdapter.recordToolCall(
                        actionType || instruction.name,
                        { selector: locatorDesc, prompt: instruction.prompt },
                        { status: 'success' },
                        Date.now() - actionStartMs,
                    );
                    await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);
                    // Reset snapshot after action so next #findElements gets fresh diff baseline
                    this.snapshotDiffer.reset();
                    logger.info(`${context} executed successfully`, { actionType });

                    // --annotate mode: capture screenshot after action
                    if (this.annotateMode) {
                        if (action.visual) {
                            // --mode visual: write the already-captured
                            // marked (Set-of-Marks) buffer — a synthetic
                            // {visualMark} descriptor has no descriptor.x,
                            // so captureAnnotatedScreenshot would resolve 0
                            // entries and silently write nothing.
                            await this.#writeVisualAnnotateArtifact();
                        } else {
                            const shotPath = tmpPath(`ibr-annotate-step-${this.executionIndex}-${Date.now()}.png`);
                            await this.annotationService.captureAnnotatedScreenshot(
                                action.elements || [],
                                shotPath,
                                isAria ? null : this.domSimplifier.xpaths
                            ).catch(() => {}); // non-fatal
                            // WSM: record artifact
                            await wsmAdapter.recordArtifact(shotPath, 'screenshot').catch(() => {});
                        }
                    }
                } catch (actionError) {
                    logger.error(`${context} execution failed`, {
                        locator: locatorDesc,
                        actionType: action.type,
                        error: actionError.message
                    });
                    streamer.action({
                        actionType: action.type?.toLowerCase() || instruction.name,
                        selector: locatorDesc,
                        valueLength: action.value != null ? String(action.value).length : 0,
                        status: 'error',
                        error: actionError.message,
                    });
                    // WSM: record action failure in workspace timeline
                    await wsmAdapter.recordToolCall(
                        action.type?.toLowerCase() || instruction.name,
                        { selector: locatorDesc, prompt: instruction.prompt },
                        { status: 'error', error: actionError.message },
                        Date.now() - actionStartMs,
                    );
                    // Secret errors keep their own code and message: "element
                    // hidden or disabled" would mislead.
                    if (typeof actionError?.code === 'string' && actionError.code.startsWith('SECRET_')) throw actionError;
                    if (/strict mode violation/i.test(actionError?.message ?? '')) {
                        throw new CliError(
                            'ELEMENT_AMBIGUOUS',
                            `Element ${locatorDesc} matched several elements and none could be chosen. ` +
                            `Run "ibr snap <url> -i" to inspect the page, then retry with a more specific prompt.`,
                            { step: this.executionIndex, action: action.type?.toLowerCase() || instruction.name }
                        );
                    }
                    throw new CliError(
                        'RUNTIME_ERROR',
                        `Failed to execute "${action.type}" action on element ${locatorDesc}: ${actionError.message}. ` +
                        `The element was found but the action failed — it may be hidden, disabled, or covered by another element. ` +
                        `Run "ibr snap <url> -i" to inspect the page state.`,
                        { step: this.executionIndex, action: action.type?.toLowerCase() || instruction.name, cause: actionError }
                    );
                } finally {
                    // Clean up injected refs after action
                    await this.ctx.page.evaluate(() =>
                        document.querySelectorAll('[data-ibr-ref]').forEach(el => el.removeAttribute('data-ibr-ref'))
                    ).catch(() => {});
                }
            } else {
                // No elements and no acting miss: `no_element_needed`, an
                // undefined outcome, or a non-acting step (page-level scroll)
                // is a legitimate no-op. A `not_found` on an acting step never
                // reaches here: #isActingMiss re-asks, heals, or raises.
                logger.info(`${context}: No matching elements found, skipping action`, {
                    outcome: action?.outcome ?? 'unspecified',
                });
            }
        } catch (error) {
            // ANNOTATED_SCREENSHOTS_ON_FAILURE: capture screenshot on action failure
            if (process.env.ANNOTATED_SCREENSHOTS_ON_FAILURE === 'true' && action?.elements?.length) {
                const shotPath = tmpPath(`ibr-failure-step-${this.executionIndex}-${Date.now()}.png`);
                await this.annotationService.captureAnnotatedScreenshot(
                    action.elements,
                    shotPath,
                    this.domSimplifier.xpaths
                ).catch(() => {}); // non-fatal
                // WSM: persist failure screenshot as artifact for visual evidence
                await wsmAdapter.recordArtifact(shotPath, 'screenshot').catch(() => {});
            }

            const alreadyAnnotated = error.message.includes('--- observability ---');
            const obs = alreadyAnnotated ? '' : this.observabilityBuffer.flush();
            const errMsg = alreadyAnnotated
                ? error.message
                : `${error.message}\n--- observability ---\n${obs}`;
            logger.error(`${context} failed`, {
                error: errMsg,
                executionIndex: this.executionIndex
            });
            throw alreadyAnnotated
                ? error
                : ensureCliError(error, 'RUNTIME_ERROR', { message: errMsg });
        }
    }

    /**
     * The action model answered `not_found` with no element for a step that
     * must act on one. `no_element_needed`, an undefined outcome and
     * non-acting steps (scroll) keep the historical skip.
     */
    #isActingMiss(action, instruction) {
        if (action?.elements?.length) return false;
        // After a wait the step must act: an empty answer, whatever its outcome,
        // is a miss, never a silent skip.
        if (instruction._afterWait) return ACTING_TYPES.has(String(action?.type ?? instruction.name).toLowerCase());
        if (action?.outcome !== 'not_found') return false;
        return ACTING_TYPES.has(String(action.type ?? instruction.name).toLowerCase());
    }

    /**
     * Build the Playwright locator for a text-path (aria/dom) descriptor:
     * pseudo-button ref, DOM xpath ref, or role/name resolution.
     * @param {Object} descriptor
     * @param {boolean} isAria
     * @returns {{locator: import('playwright').Locator|null, locatorDesc: string}}
     */
    #locatorForDescriptor(descriptor, isAria) {
        const elementRef = descriptor.x;
        const refStr = elementRef != null ? String(elementRef).replace(/^@/, '') : '';
        if (!isAria && refStr.startsWith('c') && this.pseudoButtonRefs[refStr]) {
            return { locator: this.#resolvePseudoButtonRef(refStr), locatorDesc: `data-ibr-ref=${refStr}` };
        }
        if (!isAria && refStr) {
            const xpath = this.domSimplifier.xpaths[elementRef];
            if (xpath) {
                return { locator: this.ctx.page.locator(`xpath=${xpath}`), locatorDesc: `xpath=${xpath}` };
            }
        }
        return { locator: resolveElement(this.ctx.page, descriptor), locatorDesc: JSON.stringify(descriptor) };
    }

    /**
     * Match count for a locator, allowing a brief settle for an element still
     * being rendered before calling it zero. Null when counting itself fails
     * (the caller then proceeds exactly as before this check existed).
     * @param {import('playwright').Locator} locator
     * @returns {Promise<number|null>}
     */
    async #settledCount(locator) {
        let count;
        try {
            count = await locator.count();
        } catch {
            return null;
        }
        if (count !== 0) return count;
        try {
            await locator.first().waitFor({ state: 'attached', timeout: ZERO_MATCH_SETTLE_MS });
            return await locator.count();
        } catch {
            return 0;
        }
    }

    /**
     * Resolve a multi-match target to exactly one element, or return null
     * when the locator is not ambiguous (count <= 1) or counting fails.
     * Order: exact accessible name, prompt scope, the single usable
     * candidate, one model re-ask listing the candidates, healing relocate.
     * @throws {CliError} ELEMENT_AMBIGUOUS when nothing resolves it
     */
    async #resolveAmbiguous(context, instruction, action, descriptor, locator, locatorDesc, isAria) {
        let count;
        try { count = await locator.count(); } catch { return null; }
        if (count <= 1) return null;

        const kind = String(action.type ?? instruction.name).toLowerCase();
        const pick = (loc, desc, why) => {
            logger.info(`${context}: Multiple matches (${count}), ${why}`);
            return {
                action, isAria, descriptor, locator: loc, locatorDesc: desc,
                relocation: { from: locatorDesc, to: desc, via: 'narrowing' },
            };
        };

        let exactMatches = 0;
        const exact = await exactNameLocator(this.ctx.page, descriptor);
        if (exact) {
            const n = await exact.count();
            if (n === 1) return pick(exact, `exact(${JSON.stringify(descriptor)})`, 'exact accessible name');
            if (n > 1) { locator = exact; count = n; exactMatches = n; }
        }
        if (instruction.prompt) {
            // When several elements carry the exact name, scope among those only.
            const scoped = await this.#scopeByPromptContext(descriptor, instruction.prompt, kind, { exact: exactMatches > 1 });
            if (scoped) return pick(scoped, `scoped(${JSON.stringify(descriptor)})`, 'scoped to prompt context');
        }
        const narrowed = await narrowToActionable(locator, count, kind);
        if (narrowed) return pick(narrowed, `narrowed(${JSON.stringify(descriptor)})`, 'narrowed to the one usable candidate');

        // Re-ask once with the candidates listed.
        const list = await describeCandidates(locator, count, kind);
        const note = redact(`Note: the element chosen previously, ${locatorDesc}, matched ${count} elements:\n${list}\n` +
            `Choose the element that fulfils the instruction, with a descriptor that matches exactly ONE usable element.`);
        const { action: reAction, isAria: reAria } = await this.#resolveTextAction(instruction, context, { note, useCache: false });
        const reDescriptor = reAction?.elements?.[0];
        if (reDescriptor) {
            const { locator: reLoc, locatorDesc: reDesc } = this.#locatorForDescriptor(reDescriptor, reAria);
            const n = reLoc ? await this.#settledCount(reLoc) : 0;
            let one = n === 1 ? reLoc : null;
            if (!one && n > 1) one = await narrowToActionable(reLoc, n, kind);
            if (one) {
                return {
                    action: reAction, isAria: reAria, descriptor: reDescriptor, locator: one, locatorDesc: reDesc,
                    relocation: { from: locatorDesc, to: reDesc, via: 'reask' },
                };
            }
        }

        const ambiguous = new CliError(
            'ELEMENT_AMBIGUOUS',
            `Element ${locatorDesc} matched ${count} elements and none could be chosen. ` +
            `Run "ibr snap <url> -i" to inspect the page, then retry with a more specific prompt.`,
            { step: this.executionIndex, action: kind }
        );
        if (!this.ignoreAugmentations) {
            const fix = await this.#healCall(instruction, locator, ambiguous);
            if (fix?.action === 'relocate' && fix.locator) {
                const to = JSON.stringify(fix.descriptor);
                return {
                    action, isAria, descriptor: fix.descriptor, locator: fix.locator, locatorDesc: to,
                    relocation: { from: locatorDesc, to, via: 'healing' },
                };
            }
        }
        throw ambiguous;
    }

    /**
     * attemptHeal for this instruction, passing the cached visual frame when
     * one exists. One budget per instruction (HEAL_BUDGET_PER_STEP) caps the
     * healer calls across every rung; spent, it returns null so the caller
     * raises its own error. `opts` (outcome-verified heals) skips the frame.
     */
    async #healCall(instruction, locator, error, opts = null) {
        const budget = readIntEnv('IBR_HEAL_BUDGET', HEAL_BUDGET_PER_STEP);
        if ((this._healCalls ?? 0) >= budget) {
            logger.info(`Heal budget spent (${budget} per instruction), not healing again: ${instruction.prompt}`);
            return null;
        }
        this._healCalls = (this._healCalls ?? 0) + 1;
        if (opts) return await this.healingService.attemptHeal(this.ctx.page, instruction, locator, error, null, opts);
        const visual = this._visualRepresentation;
        return visual
            ? await this.healingService.attemptHeal(this.ctx.page, instruction, locator, error, {
                image: visual.image, mime: visual.mime, markMap: visual.markMap,
            })
            : await this.healingService.attemptHeal(this.ctx.page, instruction, locator, error);
    }

    /**
     * The planned target matched nothing: re-ask the action model ONCE with
     * a fresh snapshot and a note naming the stale descriptor. Accept the
     * answer only when it matches exactly one element (or is scoped to one
     * by the prompt context). Otherwise try the visual rung under --mode
     * auto, then a healing relocate hypothesis, then raise ELEMENT_NOT_FOUND
     * naming both descriptors.
     *
     * @returns {Promise<{action, isAria, descriptor, locator, locatorDesc, via: 'reask'|'healing'}|{visualTarget: string}>}
     */
    async #reaskZeroMatch(context, instruction, action, staleLocator, fromDesc, staleIsAria, { reported = false } = {}) {
        logger.info(`${context}: target ${reported ? 'reported not found' : 'matched nothing'}, re-asking once with a fresh snapshot`, { from: fromDesc });
        const note = reported
            ? `Note: the element for this instruction was previously reported as not found on the page. ` +
              `Look again at the current page; choose the element that fulfils the instruction, or return no elements with outcome "not_found" if none does.`
            : `Note: the element chosen previously, ${fromDesc}, matched nothing on the current page. ` +
              `Choose the element on the current page that fulfils the instruction, or return no elements if none does.`;
        let reAction;
        let isAria = staleIsAria;
        if (this.mode === 'visual') {
            // Explicit visual mode never reads the text snapshot: look again
            // at a fresh capture instead.
            this.#resetVisualRepresentation();
            reAction = await this.#resolveVisualAction({ ...instruction, prompt: `${instruction.prompt}\n\n${note}` }, action?.value);
            if (reAction?.visual) {
                logger.info(`${context}: re-ask found the target on a fresh capture`, { label: reAction.visual.label });
                const locatorDesc = reAction.visual.locator ? `visual-mark=${reAction.visual.label}` : `visual-grid=${reAction.visual.label}`;
                return { action: reAction, isAria, descriptor: reAction.elements[0], locator: reAction.visual.locator ?? null, locatorDesc, via: 'reask' };
            }
        } else {
            ({ action: reAction, isAria } = await this.#resolveTextAction(instruction, context, { note, useCache: false }));
        }

        const reDescriptor = this.mode === 'visual' ? null : reAction?.elements?.[0];
        let reDesc = 'none';
        let reason = 'returned no element';
        if (reDescriptor) {
            let { locator, locatorDesc } = this.#locatorForDescriptor(reDescriptor, isAria);
            reDesc = locatorDesc;
            const count = locator ? await this.#settledCount(locator) : 0;
            if (count > 1 && instruction.prompt) {
                const scoped = await this.#scopeByPromptContext(reDescriptor, instruction.prompt, String(reAction?.type ?? instruction.name).toLowerCase());
                if (scoped) {
                    return { action: reAction, isAria, descriptor: reDescriptor, locator: scoped, locatorDesc: `scoped(${JSON.stringify(reDescriptor)})`, via: 'reask' };
                }
            }
            if (count === 1) {
                logger.info(`${context}: re-ask relocated the target`, { from: fromDesc, to: locatorDesc });
                return { action: reAction, isAria, descriptor: reDescriptor, locator, locatorDesc, via: 'reask' };
            }
            reason = count > 1 ? `matched ${count} elements` : 'also matched nothing';
        }

        if (this.mode === 'auto') {
            const visualTarget = await this.#attemptVisualEscalation(instruction, 'text target matched nothing', action.value);
            if (visualTarget) return { visualTarget };
        }

        const notFound = new CliError(
            'ELEMENT_NOT_FOUND',
            `Element ${fromDesc} ${reported ? 'was reported not found' : 'matched nothing'} on the current page; the re-asked target ${reDesc} ${reason}. ` +
            `The page may have changed since the plan was made. ` +
            `Run "ibr snap <url> -i" to inspect available interactive elements, then retry with a more specific prompt.`,
            { step: this.executionIndex, action: action.type?.toLowerCase() || instruction.name }
        );
        notFound.healingExhausted = true; // raised only after re-ask, visual and healing

        if (!this.ignoreAugmentations) {
            const fix = await this.#healCall(instruction, staleLocator, notFound);
            // Only a relocation can help a target that matches nothing.
            if (fix?.action === 'relocate' && fix.locator) {
                const locatorDesc = JSON.stringify(fix.descriptor);
                logger.info(`${context}: healing relocated the target`, { from: fromDesc, to: locatorDesc });
                const healed = action.elements?.length
                    ? action
                    : { ...action, type: action.type ?? instruction.name, elements: [fix.descriptor] };
                return { action: healed, isAria: staleIsAria, descriptor: fix.descriptor, locator: fix.locator, locatorDesc, via: 'healing' };
            }
        }

        throw notFound;
    }

    /**
     * Resolve a text (aria/dom) action for an instruction: fresh page
     * snapshot, cache lookup, then the action model. Used for the first
     * attempt and for the single zero-match re-ask.
     *
     * @param {Object} instruction
     * @param {string} context - log prefix
     * @param {{note?: string, useCache?: boolean}} [opts] - `note` is appended
     *   to the prompt sent to the model (never to the cache key); `useCache`
     *   false skips the cache read so the model sees the current page
     * @returns {Promise<{action: Object|null, isAria: boolean}>}
     */
    async #resolveTextAction(instruction, context, { note = null, useCache = true } = {}) {
        if (instruction._afterWait && instruction._tail) {
            note = afterWaitNote(instruction._tail) + (note ? `\n\n${note}` : '');
            useCache = false;
        }
        const { context: pageContext, isAria } = await this.#getPageContext();
        let action = null;
        const domSignature = createDomSignature(redact(pageContext));

        // Check cache first
        const cacheKey = this.cacheManager.generateKey(this.url, instruction.prompt, 'action');
        const cached = await this.cacheManager.get('action', cacheKey);

        if (useCache && cached && isDomCompatible(cached.metadata.lastDomSignature, domSignature)) {
            try {
                // Try to apply cached schema (ARIA descriptors)
                const { elementDescriptors, actionType, actionValue } = cached.schema;
                if (elementDescriptors && elementDescriptors.length > 0) {
                    action = {
                        elements: elementDescriptors,
                        type: actionType,
                        value: actionValue
                    };
                    await this.cacheManager.recordSuccess('action', cacheKey);
                    this.cacheStats.hits += 1;
                    logger.info(`${context} completed (CACHE HIT)`, { actionType });
                }
            } catch (error) {
                logger.debug('Cache application failed', { error: error.message });
                await this.cacheManager.recordFailure('action', cacheKey);
                action = null;
            }
        }

        // Cache miss or invalid - call AI
        if (!action) {
            this.cacheStats.misses += 1;
            const makeAction = isAria ? makeActionInstructionMessage : makeActionInstructionMessageDom;
            const prompt = note ? `${instruction.prompt}\n\n${note}` : instruction.prompt;
            const messages = makeAction(prompt, pageContext);

            logger.debug('Sending action instruction to AI', {
                promptLength: instruction.prompt.length,
                contextLength: pageContext.length,
                isAria
            });

            const response = await generateAIResponse(
                this.ctx.aiProvider.modelInstance,
                messages,
                { temperature: this.temperature }
            );

            this.#updateTokenUsage(response.usage);

            const output = response.content?.trim();

            try {
                action = output ? parseActionInstructionResponse(output) : { elements: [] };
            } catch (parseErr) {
                logger.warn(createParseErrorMessage('action', output, parseErr));
                action = { elements: [] };
            }

            logger.debug(`${context} parsed`, {
                actionType: action.type,
                elementCount: action.elements?.length || 0,
                promptTokens: response.usage.promptTokens,
                completionTokens: response.usage.completionTokens
            });

            // Never cache an action carrying a placeholder this instruction does not own.
            this.#checkActionSecrets(action);

            // Cache successful result
            if (action.elements && action.elements.length > 0) {
                const schema = extractSchema('action', action);
                await this.cacheManager.set('action', cacheKey, {
                    schema,
                    metadata: { lastDomSignature: domSignature }
                });
                this.cacheStats.created += 1;
            }
        }

        return { action, isAria };
    }

    /**
     * Get (or reuse) the current instruction's Set-of-Marks screenshot +
     * markMap for --mode visual (SPEC Unit 3, explicit path).
     *
     * Memoized on this.\_visualRepresentation so repeat calls within ONE
     * instruction return the SAME captured frame — spec: "Construct
     * VisualRepresenter once per instruction, reuse image for find+extract
     * if both run." `#resetVisualRepresentation()` clears the cache at the
     * start of each action/extract instruction handler so a later
     * instruction captures a fresh frame rather than a stale one.
     *
     * @returns {Promise<{image: Buffer, mime: string, markMap: Map<string,Object>, strategy: string}>}
     */
    async #getVisualRepresentation() {
        if (!this._visualRepresentation) {
            this._visualRepresentation = await this.visualRepresenter.represent(this.ctx.page);
        }
        return this._visualRepresentation;
    }

    /** Drop the cached visual representation — call at the start of each instruction. */
    #resetVisualRepresentation() {
        this._visualRepresentation = null;
    }

    /**
     * --mode visual --annotate: write the ALREADY-CAPTURED marked screenshot
     * (this._visualRepresentation.image — the Set-of-Marks/grid overlay
     * buffer VisualRepresenter sent to the model) to disk as the --annotate
     * artifact, instead of routing a synthetic {visualMark}/{gridCenter}
     * descriptor through AnnotationService.captureAnnotatedScreenshot.
     *
     * That would-be alternative resolves descriptor.x (AnnotationService's
     * #resolveEntries), which a visual-mode action descriptor never has —
     * 0 entries resolved -> #resolveBoxes returns null -> {success:false} ->
     * no artifact written at all, silently (caught by .catch(()=>{}) and
     * skipped since success:false never reaches recordArtifact). Writing
     * the buffer we already hold sidesteps that resolution entirely and is
     * also the FRAME the model actually saw (element marks or grid),
     * strictly better than the disk sink's own text-mode capture.
     *
     * Non-fatal: a write/record failure never fails the instruction, same
     * tolerance as the existing --annotate disk paths.
     */
    async #writeVisualAnnotateArtifact() {
        if (!this._visualRepresentation?.image) return;
        const shotPath = tmpPath(`ibr-annotate-step-${this.executionIndex}-${Date.now()}.png`);
        try {
            await fsPromises.writeFile(shotPath, this._visualRepresentation.image);
            await wsmAdapter.recordArtifact(shotPath, 'screenshot').catch(() => {});
        } catch {
            // non-fatal — mirrors the .catch(()=>{}) tolerance on the
            // text-mode disk-capture annotate paths
        }
    }

    /**
     * The single visual-refusal error, shared by every path that can refuse
     * one: the pre-resolve short-circuit in #resolveVisualAction and both
     * executors (#performVisualAction, #performVisualGridAction). A refused
     * visual action is ALWAYS this structured error — stderr JSON and a
     * non-zero exit — never a silent skip, so the caller never gets exit 0
     * having had a step quietly dropped.
     *
     * Names the offending action type AND the instruction index, because the
     * caller cannot see which internal strategy the run picked, and states
     * the remedy: a page-level scroll needs no visual resolution, so the
     * non-visual modes perform it directly.
     *
     * @param {string|undefined} actionType
     * @param {string} [surface] where the refusal happened, for the message
     * @returns {CliError}
     */
    #unsupportedVisualAction(actionType, surface = 'the visual (Set-of-Marks) path') {
        const named = actionType ?? 'unknown';
        return new CliError(
            'UNSUPPORTED_VISUAL_ACTION',
            `Instruction ${this.executionIndex} ("${named}") cannot be performed on ${surface}. ` +
            `The visual (Set-of-Marks) path supports ${[...VISUAL_ACTION_TYPES].join(', ')} only. ` +
            `Re-run that instruction with --mode auto (or --mode aria / --mode dom): ` +
            `a page-level scroll needs no element, so it is performed without visual resolution.`,
            { step: this.executionIndex, action: named },
        );
    }

    /**
     * --mode visual find: send the marked screenshot to the model and
     * resolve its {mark:"<label>"} reply against markMap. Returns an
     * `action`-shaped object compatible with #actionInstruction's existing
     * locator-resolution/click machinery via the `visual` field, or an
     * action with an empty `elements` array when the model's reply doesn't
     * resolve (unknown label, empty response, etc.) — mirrors the text-mode
     * "no matching elements found" outcome rather than throwing.
     *
     * fill/type/press need a value, which lives only in the free-form
     * instruction prose — so the visual find prompt asks for an optional
     * "value" alongside the mark (same {type,value} pairing the text action
     * prompt already uses). `fallbackValue` takes precedence when supplied:
     * on the auto-escalation path the failed TEXT action already carries the
     * value the model resolved from the same prose, so the retry reuses it
     * verbatim rather than asking the model a second time.
     *
     * @param {Object} instruction
     * @param {string} [fallbackValue] value from a failed text action, reused
     *   for the visual retry in preference to re-deriving it.
     * An instruction the visual path cannot PERFORM (scroll — see
     * VISUAL_ACTION_TYPES) is REFUSED before the screenshot and vision call:
     * resolving a mark we could only act on wrongly buys nothing but a
     * wasted request. The refusal is a structured UNSUPPORTED_VISUAL_ACTION
     * error, never a silent skip — under explicit --mode visual a user who
     * asked for a scroll must learn it cannot be done there rather than get
     * exit 0 having done nothing. Callers that are NOT an explicit user
     * request for the visual path (auto-escalation) must filter the
     * instruction out before calling this, not catch the refusal.
     *
     * @throws {CliError} UNSUPPORTED_VISUAL_ACTION when the instruction's
     *   action type cannot be performed against a visual mark.
     * @returns {Promise<{elements: Array, type: 'click'|'fill'|'type'|'press', value?: string, visual?: {locator?: Object, gridCenter?: {x:number,y:number}, label: string}}>}
     */
    async #resolveVisualAction(instruction, fallbackValue) {
        if (!VISUAL_ACTION_TYPES.has(instruction.name)) {
            throw this.#unsupportedVisualAction(instruction.name);
        }

        const { image, mime, markMap } = await this.#getVisualRepresentation();
        const labels = [...markMap.keys()];

        const messages = makeVisualFindMessage(instruction._afterWait && instruction._tail ? `${instruction.prompt}\n\n${afterWaitNote(instruction._tail)}` : instruction.prompt, labels);
        const response = await generateAIResponse(
            this.ctx.aiProvider.modelInstance,
            messages,
            { temperature: this.temperature, image, mime, provider: this.ctx.aiProvider.provider, model: this.ctx.aiProvider.model }
        );

        this.#updateTokenUsage(response.usage);

        const output = response.content?.trim();
        let found;
        try {
            found = output ? parseFindElementsResponse(output) : [];
        } catch (parseErr) {
            logger.warn(createParseErrorMessage('visual find', output, parseErr));
            found = [];
        }

        // Safe unconditionally: the guard at the top of this method already
        // threw for anything outside VISUAL_ACTION_TYPES, so by here the
        // instruction names an action the visual path can actually perform.
        const actionType = instruction.name;

        const descriptor = Array.isArray(found) && found.length > 0 ? found[0] : null;
        const label = descriptor?.mark ?? null;
        const mark = label != null ? markMap.get(label) : null;
        // A click reply legitimately omits "value" — keep it undefined then,
        // exactly as the text action path does.
        const value = fallbackValue !== undefined && fallbackValue !== null
            ? fallbackValue
            : (descriptor?.value ?? undefined);

        if (!mark) {
            // Label missing/unparseable/not in markMap: visual-find failure —
            // report as "no matching elements" (same shape #actionInstruction
            // already treats as a no-op skip), never crash.
            if (label != null) {
                logger.warn('Visual find: model returned a label not present in markMap', { label, availableLabels: labels });
            }
            return { elements: [], type: actionType, value, outcome: 'not_found' };
        }

        return {
            elements: [{ visualMark: label }],
            type: actionType,
            value,
            visual: mark.element
                ? { locator: mark.element, label }
                : { gridCenter: { x: mark.bbox.x + mark.bbox.width / 2, y: mark.bbox.y + mark.bbox.height / 2 }, label },
        };
    }

    /**
     * Auto-mode escalation ladder (aria->dom->visual, capped) — SPEC Unit 3
     * auto path / plan "Operations: auto-escalation ladder". Called from
     * #actionInstruction when this.mode === 'auto' and the normal text
     * (aria/dom) attempt has just failed for this instruction, at either
     * failure point: the find reported a genuine miss (outcome "not_found",
     * no action attempted), or the found element's action threw (BEFORE
     * healingService.attemptHeal).
     *
     * Escalation is PER-INSTRUCTION and capped per run by
     * VISUAL_MAX_ESCALATIONS (this.visualMaxEscalations, read once at
     * construction) — explicit --mode visual never calls this method, so
     * it is unaffected by the cap. Reuses the explicit-visual resolve path
     * (#resolveVisualAction: represent -> visual find ->
     * resolve mark) and, on a resolved mark, performs the SAME action the
     * failed text attempt was trying (click / fill / type / press) via the
     * existing click/mouse machinery.
     *
     * Never escalates silently: emits a 'visual.escalation' event via the
     * NDJSON streamer when an attempt is made, or a 'visual.escalation_capped'
     * note when the cap blocks the attempt.
     *
     * @param {Object} instruction
     * @param {string} [reason] - which failure point triggered the escalation,
     *   carried on the 'visual.escalation' event
     * @param {string} [failedActionValue] the value the failed text action
     *   was going to use (fill/type text, press key). Reused verbatim by the
     *   visual retry so it performs the SAME action with the SAME value.
     * @returns {Promise<string|null>} the executed visual target's
     *   description (`visual-mark=<label>` / `visual-grid=<label>`, the
     *   explicit --mode visual path's locatorDesc convention) when the visual
     *   attempt resolved AND the action executed successfully — the caller
     *   treats the instruction as done and skips healing; null if escalation
     *   was capped, the visual find didn't resolve a mark, or the resolved
     *   visual action itself failed (the caller falls through to its own
     *   failure handling — healing on the act-failure path, the historical
     *   skip on the find-miss path).
     */
    async #attemptVisualEscalation(instruction, reason = 'text find/act failed', failedActionValue) {
        if (!VISUAL_ACTION_TYPES.has(instruction.name)) {
            // A refused visual action is ALWAYS a structured error — but
            // this path must never REACH a refusal, so it filters instead.
            //
            // Escalation is a best-effort last rung of the aria->dom->visual
            // ladder, reached only after the text attempt already failed for
            // this instruction. The user asked for --mode auto, not for a
            // visual attempt, and under auto a page-level scroll is
            // legitimate and must keep working — turning an unperformable
            // type into a thrown error here would abort a run over an
            // internal strategy choice the user never made. Escalating an
            // action the visual rung could not perform is meaningless work,
            // so the instruction is filtered out before the attempt: no
            // screenshot, no vision call, and no escalation budget spent.
            // The caller then falls through to its own handling (healing on
            // the act-failure path, the historical skip on a find miss),
            // exactly as if the visual rung did not exist.
            //
            // The error contract lives on the EXPLICIT path
            // (#resolveVisualAction), which is where the user actually asked
            // for the visual path and so must be told it cannot comply.
            logger.warn('Auto-escalation: action type not performable on a visual mark, skipping visual attempt', {
                instructionIndex: this.executionIndex,
                actionType: instruction.name,
            });
            return null;
        }

        // A secret is never typed into an element chosen from a screenshot:
        // whatever has focus there may be an overlay, not the field.
        if ((instruction.name === 'fill' || instruction.name === 'type')
            && (findSecretNames(String(failedActionValue ?? '')).length > 0 || findSecretNames(String(instruction.prompt ?? '')).length > 0)) {
            logger.warn('Auto-escalation: not typing a secret into a visually chosen target, skipping visual attempt', {
                instructionIndex: this.executionIndex,
            });
            return null;
        }

        if (this._visualEscalationsUsed >= this.visualMaxEscalations) {
            streamer.visualEscalationCapped({
                instructionIndex: this.executionIndex,
                cap: this.visualMaxEscalations,
            });
            logger.warn('Auto-escalation: VISUAL_MAX_ESCALATIONS reached, skipping visual attempt', {
                instructionIndex: this.executionIndex,
                cap: this.visualMaxEscalations,
            });
            return null;
        }

        this._visualEscalationsUsed += 1;
        streamer.visualEscalation({
            instructionIndex: this.executionIndex,
            reason,
            escalationsUsed: this._visualEscalationsUsed,
            cap: this.visualMaxEscalations,
        });
        logger.info(`Auto-escalation: ${reason}, attempting visual resolution`, {
            instructionIndex: this.executionIndex,
            escalationsUsed: this._visualEscalationsUsed,
            cap: this.visualMaxEscalations,
        });

        let visualAction;
        try {
            visualAction = await this.#resolveVisualAction(instruction, failedActionValue);
        } catch (err) {
            this.#recordEscalationFailure('resolution', err);
            logger.warn('Auto-escalation: visual resolution errored, visual attempt abandoned', { error: err.message });
            return null;
        }

        if (!visualAction?.visual) {
            // Visual find didn't resolve a mark (empty/unknown label) — same
            // "no matching elements" shape #resolveVisualAction already
            // returns for the explicit path. Nothing to execute.
            return null;
        }

        const { locator, gridCenter, label } = visualAction.visual;
        const target = locator ? `visual-mark=${label}` : `visual-grid=${label}`;
        try {
            if (locator) {
                await this.#performVisualAction(locator, visualAction);
            } else {
                await this.#performVisualGridAction(gridCenter, visualAction, label);
            }
        } catch (err) {
            this.#recordEscalationFailure('execution', err, target);
            logger.warn('Auto-escalation: visual action execution failed, visual attempt abandoned', { target, error: err.message });
            return null;
        }

        if (this.annotateMode) {
            await this.#writeVisualAnnotateArtifact();
        }

        return target;
    }

    /**
     * Surface an auto-escalation error that #attemptVisualEscalation
     * absorbs. Control flow is unchanged — the caller still returns null and
     * falls through to healing, which is the deliberate resilience. What
     * this adds is visibility: without it the only trace is a logger.warn on
     * the log sink, so a scripted consumer reading the NDJSON stream or the
     * run result sees a clean run even when a real fault (a detached
     * element, a mid-action navigation, a vision-provider outage, a refused
     * MISSING_ACTION_VALUE) was swallowed.
     *
     * @param {'resolution'|'execution'} phase - the vision call, or acting on the resolved mark
     * @param {Error} err - the absorbed error; `code` is carried when it has one
     * @param {string} [target] - `visual-mark=<label>` / `visual-grid=<label>`, known only in the execution phase
     */
    #recordEscalationFailure(phase, err, target) {
        const record = {
            instructionIndex: this.executionIndex,
            phase,
            error: err?.message ?? String(err),
        };
        if (err?.code) record.code = err.code;
        if (target) record.target = target;

        this.visualEscalationFailures.push(record);
        streamer.visualEscalationFailed(record);
    }

    /**
     * Success bookkeeping for an instruction completed by an auto-escalation
     * visual attempt, shared by both entry points in #actionInstruction (the
     * act-failure catch and the find-miss else branch): emit the action event,
     * record the tool call, then the same post-action settle the text path
     * performs.
     * @param {string} context
     * @param {Object} instruction
     * @param {{type?: string, value?: string}|null} action - parsed text action; carries no usable type on a find miss
     * @param {string} selector - executed visual target, as returned by #attemptVisualEscalation
     * @param {number} actionStartMs
     */
    async #completeEscalatedAction(context, instruction, action, selector, actionStartMs) {
        const actionType = action?.type?.toLowerCase() || instruction.name;
        streamer.action({
            actionType,
            selector,
            valueLength: action?.value != null ? String(action.value).length : 0,
            status: 'success',
        });
        await wsmAdapter.recordToolCall(
            actionType,
            { selector, prompt: instruction.prompt },
            { status: 'success' },
            Date.now() - actionStartMs,
        );
        await this.#waitJitteredDelay(INSTRUCTION_EXECUTION_DELAY_MS);
        this.snapshotDiffer.reset();
        logger.info(`${context}: resolved via auto-escalation to visual`, { actionType, selector });
    }

    /**
     * Execute the resolved action type against a visual-mark locator.
     * Shared by #attemptVisualEscalation (auto path); the explicit --mode
     * visual path performs the same switch inline in #actionInstruction's
     * main flow (its locator additionally goes through the strict-mode
     * scoping / scrollIntoViewIfNeeded steps that don't apply to a
     * last-resort escalation retry).
     * @param {import('playwright').Locator} locator
     * @param {{type: string, value?: string}} action
     */
    async #performVisualAction(locator, action) {
        const actionType = action.type?.toLowerCase();
        switch (actionType) {
            case 'click':
                await locator.click();
                break;
            case 'fill':
                await this.#typeInto(locator, 'fill', action.value);
                break;
            case 'type':
                await this.#typeInto(locator, 'type', action.value);
                break;
            case 'press':
                await this.#secretAct(() => locator.press(this.#secretText(action.value)));
                break;
            default:
                // Never fall through to a click: performing SOME other
                // action is strictly worse than performing none. `scroll`
                // lands here by design (see VISUAL_ACTION_TYPES).
                throw this.#unsupportedVisualAction(actionType, 'a visual mark');
        }
    }

    /**
     * Execute the resolved action type against a GRID cell centre — the
     * fallback strategy when VisualRepresenter detected no interactive
     * elements (canvas / unlabelled pages). There is no locator here, only a
     * coordinate, so text entry is click-to-focus followed by
     * page.keyboard.type/press rather than locator.fill/type/press.
     *
     * A grid cell is a plausible text target on exactly the pages this
     * strategy exists for, so a fill/type must NOT degrade to a bare click:
     * that silently drops the value the model resolved and reports success.
     * A missing value is refused outright for the same reason.
     *
     * @param {{x: number, y: number}} gridCenter
     * @param {{type: string, value?: string}} action
     * @param {string} label - the grid mark label, for logging
     */
    async #performVisualGridAction(gridCenter, action, label) {
        const { x: cx, y: cy } = gridCenter;
        const actionType = action.type?.toLowerCase();

        if (!VISUAL_ACTION_TYPES.has(actionType)) {
            throw this.#unsupportedVisualAction(actionType, 'a visual grid cell');
        }

        if (actionType !== 'click' && (action.value == null || action.value === '')) {
            throw new CliError(
                'MISSING_ACTION_VALUE',
                `Action type "${actionType}" on visual grid cell ${label} has no value to apply. ` +
                `The grid strategy has no element to inspect, so there is nothing to ${actionType}. ` +
                `Make the instruction state the text or key explicitly (e.g. "type 'hello' into the canvas field").`,
                { step: this.executionIndex, action: actionType },
            );
        }

        logger.info(`Visual grid cell: performing ${actionType}`, {
            label,
            x: cx,
            y: cy,
            valueLength: action.value != null ? String(action.value).length : 0,
        });

        // Focus the cell first — every supported type needs the click, and
        // for click it IS the whole action.
        await this.ctx.page.mouse.click(cx, cy);

        switch (actionType) {
            case 'click':
                break;
            case 'fill':
            case 'type':
                {
                    const resolved = this.#secretText(action.value);
                    await this.#secretAct(async () => {
                        const read = async () => {
                            try {
                                const v = await this.ctx.page.evaluate(() => {
                                    const el = document.activeElement;
                                    return el && typeof el.value === 'string' ? el.value : null;
                                });
                                return typeof v === 'string' ? v : undefined;
                            } catch { return undefined; /* focus is not a text field */ }
                        };
                        const before = actionType === 'fill' ? await read() : undefined;
                        await this.ctx.page.keyboard.type(resolved);
                        const echoed = await read();
                        if (resolved !== action.value) this.#registerEcho(action.value, resolved, echoed);
                        // Typing appends: the field must now hold what it held plus the
                        // text (or pass the same mask test as a fill). Compared in place.
                        if (actionType === 'fill' && typeof echoed === 'string' && resolved !== ''
                            && !(fillTook(before, echoed, resolved) || echoed.normalize('NFC').endsWith(resolved.normalize('NFC')))) {
                            throw new Error('fill did not take: the focused field does not hold the requested value (match=false)');
                        }
                    });
                }
                break;
            case 'press':
                await this.#secretAct(() => this.ctx.page.keyboard.press(this.#secretText(action.value)));
                break;
        }
    }

    /**
     * --mode visual extract-from-image: send the marked screenshot to the
     * model with the extraction prompt; parses identically to the text
     * extract path (verdict handling included) — same sink, same shape.
     *
     * @param {string} userPrompt
     * @returns {Promise<{extract: Array, usage: Object}>}
     */
    async #resolveVisualExtract(userPrompt) {
        const { image, mime } = await this.#getVisualRepresentation();
        const messages = makeVisualExtractMessage(userPrompt);
        const response = await generateAIResponse(
            this.ctx.aiProvider.modelInstance,
            messages,
            { temperature: this.temperature, image, mime, provider: this.ctx.aiProvider.provider, model: this.ctx.aiProvider.model }
        );

        this.#updateTokenUsage(response.usage);

        const output = response.content?.trim();
        let extract;
        try {
            if (output) {
                const parsed = parseExtractionResponse(output);
                extract = Array.isArray(parsed) ? parsed : [parsed];
            } else {
                extract = [];
            }
        } catch (parseErr) {
            logger.warn(createParseErrorMessage('visual extraction', output, parseErr));
            extract = [];
        }

        return { extract, usage: response.usage };
    }

    /**
     * Get page context string for AI.
     * Uses quality-based mode selection (aria/dom) with optional forced mode.
     * Returns {context: string, domTree: Object|null, isAria: boolean}
     *
     * forExtract: (cache on) the extract step needs the simplified DOM tree for the map
     * key/signature in every mode. `auto` uses the DOM representation (so the
     * LLM call can emit `_x` refs and a map gets built); forced `aria` keeps
     * the ARIA prompt but also returns the DOM tree for replay lookup.
     */
    async #getPageContext({ forExtract: wantsMap = false } = {}) {
        // Page maps only exist with the cache on; without it keep the plain
        // mode selection (no extra DOM tree, no DOM prompt switch).
        const forExtract = wantsMap && !!this.cacheManager.enabled;
        const url = this.#getCurrentPageUrl();
        const activeRules = url ? this.augmentationEngine.getRulesForUrl(url) : [];

        if (!this.ignoreAugmentations && activeRules.length > 0) {
            const ruleIds = activeRules.map(r => r.id);
            logger.info('Applying augmentations to page', { url, count: activeRules.length, rules: ruleIds });
            noteIsolatedRuleScripts(this.ctx.browserHandle?.kind ?? this.ctx.browserKind, activeRules);
            await this.ctx.page.evaluate((rules) => {
                rules.forEach(rule => {
                    // 1. DOM Mutations: Remove
                    rule.domMutations?.remove?.forEach(sel => {
                        document.querySelectorAll(sel).forEach(el => el.remove());
                    });

                    // 2. DOM Mutations: Isolate
                    if (rule.domMutations?.isolate?.length > 0) {
                        const targets = rule.domMutations.isolate.flatMap(sel => 
                            Array.from(document.querySelectorAll(sel))
                        );
                        if (targets.length > 0) {
                            // Keep only targets and their ancestors
                            const keep = new Set();
                            targets.forEach(t => {
                                let curr = t;
                                while (curr) {
                                    keep.add(curr);
                                    curr = curr.parentElement;
                                }
                            });
                            const all = document.querySelectorAll('*');
                            all.forEach(el => {
                                if (!keep.has(el) && el.parentElement && el.tagName !== 'HTML' && el.tagName !== 'BODY' && el.tagName !== 'HEAD') {
                                    el.remove();
                                }
                            });
                        }
                    }

                    // 3. DOM Mutations: AddClass
                    rule.domMutations?.addClass?.forEach(({ selector, class: className }) => {
                        document.querySelectorAll(selector).forEach(el => el.classList.add(className));
                    });

                    // 4. Scripting: evaluateBeforeSnapshot
                    if (rule.scripting?.evaluateBeforeSnapshot) {
                        try {
                            // Indirect eval to run in global scope
                            (0, eval)(rule.scripting.evaluateBeforeSnapshot);
                        } catch (err) {
                            console.error(`Augmentation script error [${rule.id}]:`, err.message);
                        }
                    }
                });
            }, activeRules);
        }

        const extractDom = forExtract && this.mode === 'auto';
        const snapshot = extractDom ? null : await getSnapshot(this.ctx.page);
        const { mode, reason } = extractDom
            ? { mode: 'dom', reason: 'extract-map' }
            : selectMode(snapshot, this.mode);

        if (mode === 'aria') {
            if (typeof snapshot !== 'string') {
                // selectMode should have prevented this via forced-aria-unavailable,
                // but guard defensively in case snapshot is still null.
                logger.warn('aria mode selected but snapshot is null, falling back to dom', { reason });
            } else {
                logger.info('using aria mode', { reason });
                const ariaDomTree = forExtract ? await this.domSimplifier.simplify() : null;
                return { context: snapshot, domTree: ariaDomTree, isAria: true };
            }
        }

        logger.info(`falling back to dom mode: ${reason}`);
        const domTree = await this.domSimplifier.simplify();
        await this.domSimplifier.injectAttributes(this.ctx.page, this.domSimplifier.xpaths);
        const pseudoButtons = await this.domSimplifier.extractPseudoButtons(this.ctx.page);
        await this.#injectPseudoButtonRefs(pseudoButtons);
        const rawContext = this.domSimplifier.stringifySimplifiedDom(domTree);
        const context = this.domSimplifier.appendPseudoButtonsToSnapshot(rawContext, pseudoButtons);
        return { context, domTree, isAria: false };
    }

    /**
     * Injects data-ibr-ref attributes onto pseudo-button elements.
     * @param {Array} pseudoButtons - Result from extractPseudoButtons
     */
    async #injectPseudoButtonRefs(pseudoButtons) {
        if (!pseudoButtons || pseudoButtons.length === 0) return;
        this.pseudoButtonRefs = {};
        try {
            await this.ctx.page.evaluate((buttons) => {
                buttons.forEach((btn, i) => {
                    const ref = `c${i + 1}`;
                    try {
                        const el = document.querySelector(btn.selector);
                        if (el) el.setAttribute('data-ibr-ref', ref);
                    } catch {
                        // skip individual failures
                    }
                });
            }, pseudoButtons);

            pseudoButtons.forEach((btn, i) => {
                const ref = `c${i + 1}`;
                this.pseudoButtonRefs[ref] = btn.selector;
            });
        } catch (err) {
            logger.warn('Failed to inject pseudo-button refs', { error: err.message });
        }
    }

    /**
     * Returns a Playwright locator for a @c ref.
     * @param {string} ref - e.g. "c1"
     * @returns {import('playwright').Locator}
     */
    #resolvePseudoButtonRef(ref) {
        return this.ctx.page.locator(`[data-ibr-ref="${ref}"]`);
    }

    async #waitJitteredDelay(delay) {
        await new Promise((resolve) => setTimeout(resolve, delay + Math.random() * INSTRUCTION_EXECUTION_JITTER_MS - INSTRUCTION_EXECUTION_JITTER_MS / 2));
    }

    /**
     * Scroll down so lazy content is present: to the bottom of a finite page,
     * however long, and for as long as an endless one keeps growing, within
     * two bounds:
     *  - IBR_PREPARE_MAX_MS (default 20 s) is the TOTAL time of the whole
     *    preparation, whatever the page does;
     *  - IBR_PREPARE_MAX_SCROLLS (default 40) counts only steps where the
     *    document grew.
     * A step that did not grow the page scrolls a full viewport with no delay;
     * only a growing page gets the settle delay. Each page call is time-boxed.
     * `0` for either skips the preparation.
     */
    async #preparePage() {
        const maxScrolls = readIntEnv('IBR_PREPARE_MAX_SCROLLS', PREPARE_MAX_SCROLLS);
        const maxMs = readMsEnv('IBR_PREPARE_MAX_MS', PREPARE_MAX_MS);
        if (maxScrolls === 0 || maxMs === 0) return;
        const started = Date.now();
        const deadline = started + maxMs;
        const bounded = (fn) => withTimeout(this.ctx.page.evaluate(fn), Math.max(1, deadline - Date.now()), 'page preparation');
        let prev = null;
        let growthSteps = 0;
        let stuck = 0;
        let settledAtBottom = false;
        try {
            for (let step = 0; step < PREPARE_MAX_TOTAL_STEPS; step++) {
                if (Date.now() >= deadline) {
                    logger.warn('Page preparation hit its time bound; continuing with what loaded', { maxMs, steps: step });
                    return;
                }
                const m = await bounded(() => ({
                    y: window.scrollY,
                    h: document.documentElement.scrollHeight,
                    vh: window.innerHeight,
                }));
                // Nothing measurable (no document, a stub): nothing to scroll.
                if (!m || typeof m.h !== 'number' || typeof m.y !== 'number') return;
                const grew = !!prev && m.h > prev.h;
                if (grew) {
                    growthSteps++;
                    if (growthSteps >= maxScrolls) {
                        logger.warn('Page kept growing while scrolling it into view; continuing with what loaded', { growthSteps, maxScrolls });
                        return;
                    }
                }
                stuck = prev && m.y === prev.y && m.h === prev.h ? stuck + 1 : 0;
                const atBottom = m.y + m.vh >= m.h - 1;
                if (stuck >= 2 || (prev && atBottom && m.h === prev.h)) {
                    // Content that arrives by fetch or an IntersectionObserver shows
                    // up after the scroll, not within it: give the page one settle
                    // delay at the bottom and look again before calling it the end.
                    if (settledAtBottom) return;
                    settledAtBottom = true;
                    await this.#waitJitteredDelay(PAGE_LOADING_DELAY_MS);
                    stuck = 0;
                    continue;
                }
                if (grew || (prev && m.y !== prev.y)) settledAtBottom = false;
                prev = m;
                if (grew) {
                    await bounded(() => window.scrollTo(0, window.scrollY + window.screen.height * 0.5));
                    await this.#waitJitteredDelay(PAGE_LOADING_DELAY_MS);
                } else {
                    await bounded(() => window.scrollBy(0, window.innerHeight));
                    // two frames: layout and observers run before the next measure
                    // (a hidden or background page never runs rAF: race it with a timer,
                    // and survive a page that has none)
                    await bounded(() => new Promise((resolve) => {
                        const timer = setTimeout(resolve, 50);
                        if (typeof requestAnimationFrame !== 'function') return;
                        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
                    }));
                }
            }
            logger.warn('Stopped scrolling a very long page into view', { steps: PREPARE_MAX_TOTAL_STEPS });
        } catch (err) {
            if (err?.name !== 'TimeoutError') throw err;
            logger.warn('Page did not answer within the preparation time bound; continuing', { error: err.message });
        }
    }

    async #findElements(userPrompt) {
        const context = createErrorContext('find instruction', {
            instructionIndex: this.executionIndex
        });

        logger.info(`${context}: ${userPrompt}`);

        try {
            const { context: pageContext, domTree, isAria } = await this.#getPageContext();
            const domSignature = createDomSignature(redact(pageContext));

            // Check cache first
            const cacheKey = this.cacheManager.generateKey(this.url, userPrompt, 'find');
            const cached = await this.cacheManager.get('find', cacheKey);

            if (cached && isDomCompatible(cached.metadata.lastDomSignature, domSignature)) {
                try {
                    // Try to apply cached schema (ARIA descriptors)
                    const descriptors = cached.schema.elementDescriptors || [];

                    if (descriptors.length > 0) {
                        await this.cacheManager.recordSuccess('find', cacheKey);
                        this.cacheStats.hits += 1;
                        logger.info(`${context} completed (CACHE HIT)`, {
                            elementCount: descriptors.length
                        });
                        return descriptors;
                    }
                } catch (error) {
                    logger.debug('Cache application failed', { error: error.message });
                    await this.cacheManager.recordFailure('find', cacheKey);
                }
            }

            // Cache miss or invalid - call AI; prefer diff when available (dom mode only)
            this.cacheStats.misses += 1;
            let messages;
            let usedDiff = false;
            let diff = null;

            if (!isAria && this.snapshotDiffer.shouldUseDiff()) {
                diff = this.snapshotDiffer.computeDiff(domTree, this.domSimplifier.xpaths);
                if (!diff.largeChange) {
                    messages = makeFindInstructionWithDiffMessage(userPrompt, diff, pageContext);
                    usedDiff = true;
                    const diffSize = diff.added.length + diff.removed.length + diff.modified.length;
                    const estimatedSavedTokens = Math.max(0, pageContext.length - JSON.stringify(diff).length);
                    logger.debug('Using diff snapshot for AI find', {
                        diffSize,
                        estimatedSavedTokens,
                        summary: diff.summary,
                    });
                } else {
                    logger.debug('Diff too large (>50% nodes changed), falling back to full snapshot');
                    messages = makeFindInstructionMessageDom(userPrompt, pageContext);
                }
            } else if (!isAria) {
                messages = makeFindInstructionMessageDom(userPrompt, pageContext);
            } else {
                messages = makeFindInstructionMessage(userPrompt, pageContext);
            }

            // Store snapshot after deciding which path to use (dom mode only)
            if (!isAria && domTree) {
                this.snapshotDiffer.captureSnapshot(domTree, this.domSimplifier.xpaths);
            }

            logger.debug('Sending find instruction to AI', {
                promptLength: userPrompt.length,
                contextLength: pageContext.length,
                isAria,
                usedDiff,
            });

            const response = await generateAIResponse(
                this.ctx.aiProvider.modelInstance,
                messages,
                { temperature: this.temperature }
            );

            this.#updateTokenUsage(response.usage);

            const output = response.content?.trim();
            let elements;

            try {
                elements = output ? parseFindElementsResponse(output) : [];
            } catch (parseErr) {
                logger.warn(createParseErrorMessage('element finding', output, parseErr));
                elements = [];
            }

            // Cache successful result
            if (elements.length > 0) {
                const schema = extractSchema('find', elements);
                await this.cacheManager.set('find', cacheKey, {
                    schema,
                    metadata: { lastDomSignature: domSignature }
                });
                this.cacheStats.created += 1;
            }

            const elementCount = Array.isArray(elements) ? elements.length : 0;
            logger.info(`${context} completed`, {
                elementCount,
                usedDiff,
                ...(usedDiff && diff ? { diffSummary: diff.summary } : {}),
                promptTokens: response.usage.promptTokens,
                completionTokens: response.usage.completionTokens
            });

            // --annotate mode: capture screenshot of found elements
            if (this.annotateMode && elementCount > 0) {
                const shotPath = tmpPath(`ibr-annotate-step-${this.executionIndex}-${Date.now()}.png`);
                await this.annotationService.captureAnnotatedScreenshot(
                    elements,
                    shotPath,
                    this.domSimplifier.xpaths
                );
                // WSM: persist annotated screenshot as visual evidence artifact
                await wsmAdapter.recordArtifact(shotPath, 'screenshot').catch(() => {});
            }

            return elements;
        } catch (error) {
            const alreadyAnnotated = error.message.includes('--- observability ---');
            const obs = alreadyAnnotated ? '' : this.observabilityBuffer.flush();
            const errMsg = alreadyAnnotated
                ? error.message
                : `${error.message}\n--- observability ---\n${obs}`;
            logger.error(`${context} failed`, {
                error: errMsg,
                executionIndex: this.executionIndex
            });
            throw alreadyAnnotated
                ? error
                : ensureCliError(error, 'RUNTIME_ERROR', { message: errMsg });
        }
    }

    async #waitForHumanInstruction(instruction) {
        const context = createErrorContext('wait for human instruction', {
            instructionIndex: this.executionIndex
        });

        const reason = instruction.prompt || 'Manual intervention needed';

        // Guard: waiting for ENTER on a stdin that is not a TTY (headless CLI,
        // n8n, `< /dev/null`) blocks forever — the line never arrives. Fail
        // fast with an actionable error instead of hanging silently, unless
        // the caller explicitly opted in to waiting on piped stdin.
        const allowPiped = process.env.IBR_WAIT_FOR_HUMAN_ALLOW_PIPED?.toLowerCase() === 'true';
        if (!process.stdin.isTTY && !allowPiped) {
            const message =
                `${context}: cannot wait for human input ("${reason}") — stdin is not a TTY, ` +
                `so ENTER would never arrive and the task would hang. If this step was meant ` +
                `to wait for the page or an element to load, rephrase it as a timed wait ` +
                `(e.g. "wait 5 seconds") — page/element waits must not be wait_for_human. ` +
                `To wait for a line on piped stdin anyway, set IBR_WAIT_FOR_HUMAN_ALLOW_PIPED=true.`;
            logger.error(message);
            throw new CliError('WAIT_FOR_HUMAN_NO_TTY', message, { step: 'wait_for_human' });
        }

        logger.warn(`${context}: PAUSED - ${reason}`);
        console.warn(`\n[ibr] PAUSED: ${reason}`);
        console.warn(`[ibr] Waiting for you — please perform the necessary actions in the browser window.`);
        console.warn(`[ibr] Press ENTER in this terminal when ready to resume...`);

        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        return new Promise((resolve, reject) => {
            let resumed = false;
            rl.on('line', () => {
                resumed = true;
                rl.close();
                logger.info(`${context} resumed`);
                resolve();
            });
            // Piped stdin can end (EOF) before any line arrives; without this
            // the promise would never settle and the task would hang forever.
            rl.on('close', () => {
                if (resumed) return;
                const message =
                    `${context}: stdin ended before ENTER was received while waiting for ` +
                    `human input ("${reason}"). Provide a line on stdin to resume, or ` +
                    `rephrase page/element waits as timed "wait" instructions.`;
                logger.error(message);
                reject(new CliError('WAIT_FOR_HUMAN_STDIN_CLOSED', message, { step: 'wait_for_human' }));
            });
        });
    }

    async #waitInstruction(instruction) {
        const context = createErrorContext('wait instruction', {
            instructionIndex: this.executionIndex
        });

        const prompt = String(instruction.prompt ?? '').trim();
        const timedMs = parseWaitDuration(prompt);
        if (!prompt || timedMs !== null) {
            let ms = prompt ? timedMs : 5000; // an empty wait keeps its 5 s default
            if (ms > TIMED_WAIT_MAX_MS) {
                logger.warn(`${context}: a timed wait of ${ms / 1000}s is capped at ${TIMED_WAIT_MAX_MS / 1000}s`, { prompt });
                ms = TIMED_WAIT_MAX_MS;
            }
            logger.info(`${context}: Waiting for ${ms / 1000} seconds`);
            if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
            logger.info(`${context} completed`);
            return;
        }
        await this.#waitForCondition(context, instruction);
        logger.info(`${context} completed`);
    }

    /**
     * A non-duration wait prompt is a condition, positive ("until the results
     * appear") or negative ("until the spinner disappears"). The page is
     * polled; the model gives a yes/no verdict, and is only asked again after
     * the snapshot changed, at most WAIT_CONDITION_MAX_CHECKS times, with a
     * doubling gap between asks (the last ask is kept for the deadline).
     * On timeout the step fails into healing, whose hypothesis is accepted
     * only when the condition flips from false to true, and finally raises
     * WAIT_CONDITION_TIMEOUT.
     */
    async #waitForCondition(context, instruction) {
        const timeoutMs = readMsEnv('IBR_WAIT_TIMEOUT_MS', WAIT_CONDITION_TIMEOUT_MS);
        const pollMs = readMsEnv('IBR_WAIT_POLL_MS', WAIT_CONDITION_POLL_MS, { allowZero: false });
        logger.info(`${context}: Waiting until: ${instruction.prompt}`, { timeoutMs });

        let lastContext = null;
        let checks = 0;
        let nextCheckAt = 0;
        const holds = async ({ force = false } = {}) => {
            const { context: pageContext } = await this.#getPageContext();
            // An unchanged page already got its verdict (false).
            if (pageContext === lastContext) return false;
            if (!force && (checks >= WAIT_CONDITION_MAX_CHECKS - 1 || Date.now() < nextCheckAt)) return false;
            lastContext = pageContext;
            checks += 1;
            nextCheckAt = Date.now() + Math.min(pollMs * 2 ** (checks - 1), WAIT_CONDITION_MAX_BACKOFF_MS);
            const response = await generateAIResponse(
                this.ctx.aiProvider.modelInstance,
                makeConditionVerdictMessage(instruction.prompt, pageContext),
                { temperature: this.temperature }
            );
            this.#updateTokenUsage(response.usage);
            return parseConditionVerdict(response.content);
        };

        const deadline = Date.now() + timeoutMs;
        for (;;) {
            if (await holds()) return;
            if (Date.now() >= deadline) break;
            await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
        }
        // The reserved last check, so a condition that came true late is seen.
        if (timeoutMs > 0 && await holds({ force: true })) return;

        const timeout = new CliError(
            'WAIT_CONDITION_TIMEOUT',
            `Condition not met within ${Math.round(timeoutMs / 1000)}s: "${instruction.prompt}". ` +
            `Run "ibr snap <url> -i" to inspect the page, or use a numeric wait for a fixed delay.`,
            { step: this.executionIndex, action: 'wait' }
        );
        if (!this.ignoreAugmentations) {
            const fix = await this.#healCall(
                instruction, null, timeout,
                { verify: () => holds({ force: true }), allowRelocate: false, baseline: false },
            );
            if (fix && fix.action !== 'switch_provider' && fix.action !== 'relocate') {
                await this.augmentationEngine.upsertRule(fix);
                await this.healingService.commit(fix);
                return;
            }
        }
        throw timeout;
    }

}
