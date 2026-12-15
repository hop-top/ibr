import { Session } from '@hop-top/fit';
import { xrrService } from './XrrService.js';
import { generateAIResponse } from '../ai/provider.js';
import { augmentationEngine } from './AugmentationEngine.js';
import { infraManager } from '../browser/resolvers/InfraManager.js';
import { createDomSignature } from '../cache/CacheUtils.js';
import { resolveElement } from '../utils/ariaSimplifier.js';
import logger from '../utils/logger.js';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { redactDeep } from '../utils/secrets.js';
import { boundedCheck } from '../utils/boundedCheck.js';
import { actionableState } from '../utils/actionable.js';

export { boundedCheck, TARGET_CHECK_TIMEOUT_MS } from '../utils/boundedCheck.js';

const LEARNINGS_PATH = path.join(os.homedir(), '.ibr', 'learnings.json');

/**
 * LearningsStore — indexes successful heals by structural signature and error type.
 */
class LearningsStore {
  constructor(filePath = process.env.IBR_LEARNINGS_FILE || LEARNINGS_PATH) {
    this.filePath = filePath;
    this.learnings = {};
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;
    try {
      const data = await fs.readFile(this.filePath, 'utf8');
      this.learnings = JSON.parse(data);
    } catch (err) {
      this.learnings = {};
    }
    this.initialized = true;
  }

  async save() {
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath, JSON.stringify(this.learnings, null, 2), 'utf8');
    } catch (err) {
      logger.error('LearningsStore: failed to save', { error: err.message });
    }
  }

  /**
   * Get successful rules for a similar structural signature.
   */
  getSimilarLearnings(signature, errorType) {
    const key = `${signature}:${errorType}`;
    return this.learnings[key] || [];
  }

  async recordSuccess(signature, errorType, rule) {
    const key = `${signature}:${errorType}`;
    if (!this.learnings[key]) this.learnings[key] = [];
    
    // Avoid duplicates
    if (!this.learnings[key].find(r => r.id === rule.id)) {
      // redact only the entry being written, never the whole stored file
      this.learnings[key].push(redactDeep(rule));
      await this.save();
    }
  }
}

/**
 * A relocate hypothesis names its new target by aria role + accessible name.
 * Anything else is malformed and scores null.
 */
function isRelocateDescriptor(d) {
  return d != null && typeof d === 'object'
    && typeof d.role === 'string' && d.role.trim() !== ''
    && typeof d.name === 'string' && d.name.trim() !== '';
}

/**
 * Whether the target currently matches nothing. Unknown (no count, or the
 * count fails) is treated as "still matches", which keeps relocation off.
 */
async function targetMatchesNothing(locator) {
  if (locator == null) return true; // no locator at all: nothing was found
  try {
    return typeof locator?.count === 'function' && (await locator.count()) === 0;
  } catch {
    return false;
  }
}

/**
 * Why the target cannot be acted on as it stands, or null when it can (or
 * that is unknown). 'ambiguous': several matches; 'unusable': one match
 * that is hidden or disabled. Relocation is offered for any of these.
 */
async function targetUnusableReason(locator, actionType) {
  if (locator == null || typeof locator.count !== 'function') return null;
  try {
    const n = await locator.count();
    if (n > 1) return 'ambiguous';
    if (n === 1) {
      // The same gate the action passes: hidden, disabled, inert, read-only
      // (fill) or behind a modal all make the target unusable.
      const state = await actionableState(locator, actionType ?? 'click');
      return state.ok ? null : 'unusable';
    }
  } catch {
    return null;
  }
  return null;
}

/** Bound of one trial click (it waits for actionability, so keep it short). */
const TRIAL_CLICK_TIMEOUT_MS = 500;

/**
 * Would a click land? Playwright's trial click runs every actionability check
 * and the hit-target check, and stops short of the click. It still moves the
 * pointer over the target, so hover handlers (mouseover) fire. Bounded to
 * TRIAL_CLICK_TIMEOUT_MS; any failure is false.
 */
async function trialClick(locator) {
  try {
    return (await boundedCheck(async (o) => { await locator.click({ trial: true, timeout: o.timeout }); return true; }, TRIAL_CLICK_TIMEOUT_MS)) === true;
  } catch {
    return false;
  }
}

/**
 * HealingScorer — verifies if a proposed fix makes the target element clickable.
 */
class HealingScorer {
  /**
   * @param {import('playwright').Page} page
   * @param {import('playwright').Locator} targetLocator
   * @param {{allowRelocate?: boolean}} [opts] - relocation is only scored
   *   when the original target matches nothing
   */
  constructor(page, targetLocator, { allowRelocate = false, verify = null, actionType = null, baseline } = {}) {
    this.verify = verify;
    // Known state of the outcome before any mutation (false when the caller just
    // observed the failure); undefined = measured lazily before the first rule.
    this.outcomeBaseline = baseline;
    this.actionType = actionType;
    this.page = page;
    this.targetLocator = targetLocator;
    this.allowRelocate = allowRelocate;
  }

  /**
   * Score a relocate hypothesis on the NEW locator: exactly one match,
   * visible and enabled. The page is not mutated.
   */
  async scoreRelocate(rule) {
    if (!isRelocateDescriptor(rule.descriptor)) {
      logger.warn('HealingScorer: malformed relocate descriptor', { ruleId: rule.id });
      return { score: null, metadata: { error: 'malformed relocate descriptor' } };
    }
    if (!this.allowRelocate) {
      logger.debug('HealingScorer: relocate rejected, original target still matches', { ruleId: rule.id });
      return { score: null, metadata: { error: 'relocate not allowed: target still matches' } };
    }

    const candidate = resolveElement(this.page, rule.descriptor);
    const count = candidate ? await candidate.count() : 0;
    if (count !== 1) {
      return { score: 0.0, breakdown: { unique: 0.0 } };
    }
    const isVisible = await boundedCheck((o) => candidate.isVisible(o));
    const isEnabled = await boundedCheck((o) => candidate.isEnabled(o));
    logger.debug('HealingScorer: check relocated target state', { isVisible, isEnabled });

    if (isVisible && isEnabled) {
      // Same gate the action itself passes: inert / read-only never scores.
      if (this.actionType && !(await actionableState(candidate, this.actionType)).ok) {
        return { score: 0.0, breakdown: { unique: 1.0, visible: 1.0, enabled: 1.0, actionable: 0.0 } };
      }
      return { score: 1.0, breakdown: { unique: 1.0, visible: 1.0, enabled: 1.0 }, metadata: { rule } };
    }
    return { score: 0.0, breakdown: { unique: 1.0, visible: isVisible ? 1.0 : 0.0, enabled: isEnabled ? 1.0 : 0.0 } };
  }

  async score(output, context) {
    try {
      const rule = JSON.parse(output);
      
      if (rule.action === 'switch_provider') {
          logger.info('HealingScorer: accepting infra-switch hypothesis', { provider: rule.provider });
          return { score: 1.0, breakdown: { switch: 1.0 }, metadata: { rule } };
      }

      if (rule.action === 'relocate') {
          return await this.scoreRelocate(rule);
      }

      // Nothing to judge a removal against (no target, no outcome check):
      // reject it BEFORE it touches the page. Relocate is the only option.
      if (!this.verify && !this.targetLocator) {
        logger.debug('HealingScorer: removal rejected, no target to verify it against', { ruleId: rule.id });
        return { score: 0.0, breakdown: { target: 0.0 } };
      }

      logger.debug('HealingScorer: testing rule', { ruleId: rule.id, mutations: rule.domMutations });

      // Outcome-checked heal (no target): take the baseline BEFORE the
      // mutation, so only a false -> true change can be credited to it.
      let baseline = null;
      if (this.verify) {
        if (this.outcomeBaseline === undefined) this.outcomeBaseline = await this.verify();
        baseline = this.outcomeBaseline;
        if (baseline) {
          logger.debug('HealingScorer: outcome already holds before the rule, nothing to attribute', { ruleId: rule.id });
          return { score: 0.0, breakdown: { baseline: 1.0 } };
        }
      }

      // A removal needs a target that exists: one matching nothing cannot be
      // healed by removing something, so reject before touching the page.
      if (!this.verify && await targetMatchesNothing(this.targetLocator)) {
        logger.debug('HealingScorer: removal rejected, the target matches nothing', { ruleId: rule.id });
        return { score: 0.0, breakdown: { target: 0.0 } };
      }

      // Click heals: the click itself is the test. A trial click must fail
      // before the rule and pass after it. The state before is measured once
      // and carried forward from the previous hypothesis' state after.
      const trial = this.actionType === 'click' && typeof this.targetLocator?.click === 'function';
      if (trial && !this.verify) {
        this.trialState ??= await trialClick(this.targetLocator);
        if (this.trialState) {
          logger.debug('HealingScorer: the click already works, nothing to attribute', { ruleId: rule.id });
          return { score: 0.0, breakdown: { trialBefore: 1.0 } };
        }
      }

      // fill/type/press: the same idea with the action gate. Already
      // actionable before the rule means the rule cannot be credited.
      const gated = !trial && !this.verify && this.actionType && this.actionType !== 'click';
      if (gated) {
        this.gateState ??= (await actionableState(this.targetLocator, this.actionType)).ok;
        if (this.gateState) {
          logger.debug('HealingScorer: the target is already actionable, nothing to attribute', { ruleId: rule.id });
          return { score: 0.0, breakdown: { actionableBefore: 1.0 } };
        }
      }

      const removed = await this.page.evaluate((r) => {
        let n = 0;
        (r.domMutations?.remove ?? []).forEach((sel) => {
          let el = null;
          try { el = document.querySelector(sel); } catch { el = null; }
          if (el) { el.remove(); n += 1; }
        });
        return n;
      }, rule);

      // A rule whose selectors match nothing changes nothing: whatever the
      // page does next is not evidence the rule works, and it must never be
      // scored as a fix or persisted.
      if (!(removed > 0)) {
        logger.debug('HealingScorer: rejecting no-op removal rule', { ruleId: rule.id });
        return { score: 0.0, breakdown: { matched: 0.0 } };
      }

      if (this.verify) {
        // Accept only a false -> true change after a rule that matched.
        const ok = await this.verify();
        this.outcomeBaseline = ok; // the next hypothesis starts from this state
        return ok ? { score: 1.0, breakdown: { outcome: 1.0 }, metadata: { rule } } : { score: 0.0, breakdown: { outcome: 0.0 } };
      }

      if (trial) {
        const after = await trialClick(this.targetLocator);
        this.trialState = after; // the next hypothesis starts from this state
        return after
          ? { score: 1.0, breakdown: { trialBefore: 0.0, trialAfter: 1.0 }, metadata: { rule } }
          : { score: 0.0, breakdown: { trialBefore: 0.0, trialAfter: 0.0 } };
      }

      const isVisible = await boundedCheck((o) => this.targetLocator.isVisible(o));
      const isEnabled = await boundedCheck((o) => this.targetLocator.isEnabled(o));
      
      logger.debug('HealingScorer: check target state', { isVisible, isEnabled });

      if (isVisible && isEnabled) {
        // Same gate the action itself passes: a target still inert or
        // read-only is not healed by removing something else.
        if (this.actionType && !(await actionableState(this.targetLocator, this.actionType)).ok) {
          return { score: 0.0, breakdown: { visible: 1.0, enabled: 1.0, actionable: 0.0 } };
        }
        this.gateState = true;
        return { score: 1.0, breakdown: { visible: 1.0, enabled: 1.0 }, metadata: { rule } };
      }
      
      return { score: 0.0, breakdown: { visible: isVisible ? 1.0 : 0.0, enabled: isEnabled ? 1.0 : 0.0 } };
    } catch (err) {
      logger.warn('HealingScorer: failed to score', { error: err.message });
      return { score: null, metadata: { error: err.message } };
    }
  }
}

/**
 * HealingService — autonomous self-healing for page obstructions.
 */
export class HealingService {
  constructor(ops) {
    this.ops = ops;
    this.learningsStore = new LearningsStore();
  }

  async init() {
    await this.learningsStore.init();
  }

  /**
   * Record the learning of the fix attemptHeal just returned. The caller
   * runs this after its gated retry succeeded, so a rule that did not
   * actually get the step done is never remembered.
   */
  async commit(rule) {
    const pending = this.pendingLearning;
    if (!pending || pending.rule?.id !== rule?.id) return;
    this.pendingLearning = null;
    await this.learningsStore.recordSuccess(pending.signature, pending.errorType, pending.rule);
  }

  /**
   * Attempt to heal a failed operation.
   *
   * `visualContext` (SPEC Unit 4) is an OPTIONAL trailing arg — {image, mime,
   * markMap} from Operations.js's cached _visualRepresentation, when a visual
   * escalation resolved a mark but the subsequent action then failed. When
   * omitted (every caller before this feature, and the pure-text-failure
   * path), behavior is byte-identical to before this feature: no image is
   * added to the heal prompt or the generateAIResponse options, and the
   * emitted fix shape (the persisted augmentations rule) is unchanged either
   * way — the image only informs the HYPOTHESIS, never the output shape.
   *
   * @param {import('playwright').Page} page
   * @param {Object} instruction
   * @param {import('playwright').Locator} targetLocator
   * @param {Error} error
   * @param {{image?: Buffer, mime?: string, markMap?: Map}} [visualContext]
   */
  async attemptHeal(page, instruction, targetLocator, error, visualContext = null, { verify = null, baseline, allowRelocate: relocateOverride, actionType: actionTypeOverride } = {}) {
    this.pendingLearning = null; // a learning from an earlier call is never committed by this one
    logger.info('HealingService: initiating Heal Mode', { instruction: instruction.prompt });
    
    const named = String(actionTypeOverride ?? instruction.name).toLowerCase();
    const actionType = ['click', 'fill', 'type', 'press'].includes(named) ? named : null;
    const url = page.url();
    const html = await page.content(); // Fallback context
    const signature = createDomSignature(html);
    const errorType = error.name || 'UNKNOWN_ERROR';
    // Relocation is offered only for a target that matches nothing (e.g. a
    // relabelled control); an existing target keeps the removal-only prompt.
    const matchesNothing = await targetMatchesNothing(targetLocator);
    const unusableReason = matchesNothing ? null : await targetUnusableReason(targetLocator, actionType);
    const allowRelocate = relocateOverride === false ? false : (matchesNothing || unusableReason !== null);

    // 1. Get similar learnings to guide inference
    const similarRules = this.learningsStore.getSimilarLearnings(signature, errorType);
    const iclContext = similarRules.length > 0 
      ? `\n\nPreviously successful fixes for similar structures:\n${similarRules.map(r => `- ${JSON.stringify(r.domMutations)}`).join('\n')}`
      : '';

    // Visual-informed hypothesis (SPEC Unit 4, additive-only): when the
    // caller passed a screenshot from a visual escalation attempt, name its
    // marks in the prompt so the healer can point at the visual obstruction
    // (e.g. "mark @e7 is a full-screen modal"). With no image, this block
    // contributes nothing and the prompt is byte-identical to before.
    const hasVisualImage = Boolean(visualContext?.image);
    const visualMarkLabels = visualContext?.markMap ? [...visualContext.markMap.keys()] : [];
    const visualContextText = hasVisualImage
      ? `\n\nA screenshot of the current page is attached, with visual marks overlaid at candidate elements${visualMarkLabels.length > 0 ? ` (labels: ${visualMarkLabels.join(', ')})` : ''}. Use it to identify what is visually blocking or obscuring the target — name the mark if relevant.`
      : '';

    // 2. Define fit Advisor (LLM as Healer)
    const healerAdvisor = {
      modelId: () => 'healer-v1',
      generateAdvice: async (input) => {
        const strategy = infraManager.getStrategyForUrl(url);
        const availableCloud = strategy.providers.filter(p => p !== 'local');
        const cloudContext = availableCloud.length > 0 
          ? `\n\nYou can also suggest switching to one of these cloud providers if the site is blocking local traffic: ${availableCloud.join(', ')}.
If you want to switch, return ONLY this JSON: { "id": "infra-switch", "action": "switch_provider", "provider": "provider-name" }`
          : '';
        const relocateContext = !allowRelocate
          ? ''
          : unusableReason
          ? `\n\nThe target ${unusableReason === 'ambiguous' ? 'matches several elements' : 'is hidden, disabled, inert, read-only or behind a modal'}, so it cannot be acted on. If exactly one other element on the current page fulfils the operation, return ONLY this JSON instead:
{ "id": "relocate-${Date.now()}", "action": "relocate", "descriptor": { "role": "aria-role", "name": "accessible name" } }`
          : allowRelocate
          ? `\n\nThe target matches NO element on the current page; it may have been renamed or relabelled. If an element on the current page fulfils the operation under a different name, return ONLY this JSON instead:
{ "id": "relocate-${Date.now()}", "action": "relocate", "descriptor": { "role": "aria-role", "name": "accessible name" } }`
          : '';

        const prompt = `You are an expert browser automation healer. 
An operation failed: "${input.prompt}"
Error: "${error.message}"
Current Page URL: ${url}

Hypothesize a CSS selector to remove a blocking overlay or noise.
Return ONLY a valid JSON object matching AugmentationProfile schema:
{
  "id": "auto-fix-${Date.now()}",
  "urlPattern": "${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}",
  "domMutations": { "remove": ["#the-blocking-selector"] }
}
${iclContext}${cloudContext}${relocateContext}${visualContextText}`;

        const response = await generateAIResponse(
            this.ops.ctx.aiProvider.modelInstance,
            [{ role: 'user', content: prompt }],
            hasVisualImage
              ? {
                  temperature: 0,
                  purpose: 'healing',
                  provider: this.ops.ctx.aiProvider.provider,
                  model: this.ops.ctx.aiProvider.model,
                  image: visualContext.image,
                  mime: visualContext.mime,
                }
              : { temperature: 0, purpose: 'healing' }
        );

        return {
          steering_text: response.content,
          metadata: { response: response.content }
        };
      }
    };

    // 3. Define fit Adapter (Execution of hypothesis)
    const executionAdapter = {
      call: async (prompt, advice) => {
        // The advice steering_text IS the new rule
        return { output: advice.steering_text, meta: {} };
      }
    };

    const scorer = new HealingScorer(page, targetLocator, { allowRelocate, verify, actionType, baseline });
    const session = new Session(healerAdvisor, executionAdapter, scorer, {
      mode: 'multi-turn',
      maxSteps: 3,
      rewardThreshold: 1.0
    });

    try {
      const results = await session.run(instruction.prompt);
      const successfulStep = Array.isArray(results) ? results.find(r => r.reward.score === 1.0) : (results.reward.score === 1.0 ? results : null);

      if (successfulStep) {
        const rule = JSON.parse(successfulStep.output);
        logger.info('HealingService: found successful fix', { ruleId: rule.id });

        if (rule.action === 'relocate') {
          // Not recorded as a learning: relocations are not persisted.
          return { ...rule, locator: resolveElement(page, rule.descriptor) };
        }
        
        // Recorded for future Site B "intuition" only once the caller's
        // retry has succeeded: see commit().
        this.pendingLearning = { signature, errorType, rule };
        
        return rule;
      }
    } catch (err) {
      logger.error('HealingService: session failed', { error: err.message });
    }

    return null;
  }
}
