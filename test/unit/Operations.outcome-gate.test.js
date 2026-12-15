/**
 * Outcome gates:
 *  - a "wait" whose prompt is not a number is a CONDITION: the page is
 *    polled until the condition holds; on timeout the step fails into
 *    healing, then WAIT_CONDITION_TIMEOUT. A numeric prompt still sleeps.
 *  - an extract that declares `fields` and returns every field empty is
 *    re-asked once, healed once, then fails with EXTRACT_EMPTY.
 *
 * Stubbed page and AI — no browser, no network.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { HealingService } from '../../src/services/HealingService.js';
import { Operations } from '../../src/Operations.js';
import logger from '../../src/utils/logger.js';

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('k'),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
}); });

let snapshot;
function makePage() {
    const body = {
        count: vi.fn().mockResolvedValue(1),
        click: vi.fn().mockResolvedValue(undefined),
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        ariaSnapshot: vi.fn().mockImplementation(async () => snapshot()),
    };
    return {
        content: vi.fn().mockResolvedValue('<html><head></head><body></body></html>'),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForLoadState: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(0),
        url: vi.fn().mockReturnValue('https://example.com/'),
        locator: vi.fn().mockReturnValue(body),
        getByRole: vi.fn().mockReturnValue(body),
        getByText: vi.fn().mockReturnValue(body),
    };
}

const aiResp = (content) => ({ content, usage: { promptTokens: 1, completionTokens: 1 } });
// A wait condition is judged with a yes/no verdict.
const FOUND = aiResp(JSON.stringify({ holds: true }));
const NONE = aiResp(JSON.stringify({ holds: false }));
const mk = (page) => new Operations({ aiProvider: { modelInstance: {} }, page }, { mode: 'aria' });

describe('Operations: wait with a non-numeric prompt is a condition', () => {
    let healSpy;
    beforeEach(() => {
        vi.clearAllMocks();
        generateAIResponse.mockReset();
        process.env.IBR_WAIT_TIMEOUT_MS = '120';
        process.env.IBR_WAIT_POLL_MS = '10';
        let n = 0;
        snapshot = () => `- generic "tick ${n++}"`;
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });
    afterEach(() => {
        healSpy.mockRestore();
        delete process.env.IBR_WAIT_TIMEOUT_MS;
        delete process.env.IBR_WAIT_POLL_MS;
    });

    const task = (prompt) => ({ url: 'https://example.com/', instructions: [{ name: 'wait', prompt }] });

    it('returns as soon as the condition holds, polling the page', async () => {
        generateAIResponse.mockResolvedValueOnce(NONE).mockResolvedValueOnce(NONE).mockResolvedValueOnce(FOUND);

        await expect(mk(makePage()).executeTask(task('until the results appear'))).resolves.toBeUndefined();

        expect(generateAIResponse).toHaveBeenCalledTimes(3);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('fails into healing on timeout, then raises WAIT_CONDITION_TIMEOUT', async () => {
        generateAIResponse.mockResolvedValue(NONE);

        const err = await mk(makePage()).executeTask(task('until the results appear')).catch((e) => e);

        expect(err.code).toBe('WAIT_CONDITION_TIMEOUT');
        expect(healSpy).toHaveBeenCalledTimes(1);
        // healing is verified against the condition, not against a target
        expect(typeof healSpy.mock.calls[0][5]?.verify).toBe('function');
    });

    it('succeeds when healing makes the condition hold', async () => {
        generateAIResponse.mockResolvedValue(NONE);
        healSpy.mockResolvedValue({ id: 'fix', urlPattern: '.', domMutations: { remove: ['#x'] } });

        await expect(mk(makePage()).executeTask(task('until the results appear'))).resolves.toBeUndefined();
    });

    it('does not call the model again while the page is unchanged', async () => {
        snapshot = () => '- generic "static"';
        generateAIResponse.mockResolvedValue(NONE);

        await mk(makePage()).executeTask(task('until the results appear')).catch(() => {});

        expect(generateAIResponse).toHaveBeenCalledTimes(1);
    });

    it('a negative condition is held only when the verdict says so', async () => {
        // "until the spinner disappears": a finder would see the spinner and
        // return at once; the verdict waits for the page that lacks it.
        generateAIResponse.mockResolvedValueOnce(NONE).mockResolvedValueOnce(FOUND);

        await expect(mk(makePage()).executeTask(task('until the spinner disappears'))).resolves.toBeUndefined();

        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        const sent = generateAIResponse.mock.calls[0][1].map((m) => m.content).join('\n');
        expect(sent).toMatch(/Condition: until the spinner disappears/);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('caps the model checks of a page that keeps changing', async () => {
        process.env.IBR_WAIT_TIMEOUT_MS = '400';
        process.env.IBR_WAIT_POLL_MS = '1';
        generateAIResponse.mockResolvedValue(NONE);

        const err = await mk(makePage()).executeTask(task('until the results appear')).catch((e) => e);

        expect(err.code).toBe('WAIT_CONDITION_TIMEOUT');
        // every poll changed the snapshot; the cap (6) bounds the asks
        expect(generateAIResponse.mock.calls.length).toBeLessThanOrEqual(6);
        expect(generateAIResponse.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('backs off between model checks instead of asking on every change', async () => {
        process.env.IBR_WAIT_TIMEOUT_MS = '300';
        process.env.IBR_WAIT_POLL_MS = '20';
        generateAIResponse.mockResolvedValue(NONE);
        const stamps = [];
        generateAIResponse.mockImplementation(async () => { stamps.push(Date.now()); return NONE; });

        await mk(makePage()).executeTask(task('until the results appear')).catch(() => {});

        // 20 ms polls over 300 ms is ~15 changes; doubling gaps allow far fewer
        expect(stamps.length).toBeLessThanOrEqual(6);
        const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
        expect(gaps[1] ?? 40).toBeGreaterThanOrEqual(30);
    });

    it('sees a condition that came true by the deadline (reserved last check)', async () => {
        process.env.IBR_WAIT_TIMEOUT_MS = '100';
        process.env.IBR_WAIT_POLL_MS = '10';
        // false on the early checks, true only on the final forced one
        let calls = 0;
        generateAIResponse.mockImplementation(async () => (++calls >= 4 ? FOUND : NONE));

        await expect(mk(makePage()).executeTask(task('until the results appear'))).resolves.toBeUndefined();
        expect(healSpy).not.toHaveBeenCalled();
    });

    for (const [prompt, ms] of [['500ms', 500], ['1 minute', 60_000], ['5 sec.', 5000], ['2 mins', 120_000], ['10', 10_000]]) {
        it(`reads "${prompt}" as a timed wait of ${ms} ms, with no model call`, async () => {
            // Long sleeps fire at once; their requested delay is what we assert.
            const delays = [];
            const realSetTimeout = global.setTimeout;
            const spy = vi.spyOn(global, 'setTimeout').mockImplementation((fn, d, ...rest) => {
                if (d >= 400) { delays.push(d); return realSetTimeout(fn, 0, ...rest); }
                return realSetTimeout(fn, d, ...rest);
            });
            try {
                await mk(makePage()).executeTask(task(prompt));
            } finally {
                spy.mockRestore();
            }
            expect(delays).toContain(ms);
            expect(generateAIResponse).not.toHaveBeenCalled();
            expect(healSpy).not.toHaveBeenCalled();
        });
    }

    const NO_ELEMENT = aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'no_element_needed' }));
    const NOT_FOUND = aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'not_found' }));
    const clickTask = (prompt) => ({ url: 'https://example.com/', instructions: [{ name: 'click', prompt }] });

    it('a timed wait longer than 10 minutes is capped, with a warning', async () => {
        const delays = [];
        const realSetTimeout = global.setTimeout;
        const spy = vi.spyOn(global, 'setTimeout').mockImplementation((fn, d, ...rest) => {
            if (d >= 400) { delays.push(d); return realSetTimeout(fn, 0, ...rest); }
            return realSetTimeout(fn, d, ...rest);
        });
        try {
            await mk(makePage()).executeTask(task('2 hours'));
        } finally {
            spy.mockRestore();
        }
        expect(delays).toContain(600_000);
        expect(delays).not.toContain(7_200_000);
        expect(logger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/capped at 600s/);
    });

    it('a click step that is wait-shaped with nothing to click runs as a wait', async () => {
        generateAIResponse.mockResolvedValueOnce(NOT_FOUND).mockResolvedValueOnce(FOUND);

        await expect(mk(makePage()).executeTask(clickTask('wait for the search results page to load'))).resolves.toBeUndefined();

        const sent = generateAIResponse.mock.calls[1][1].map((m) => m.content).join('\n');
        expect(sent).toMatch(/Condition: wait for the search results page to load/);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('a click step "wait 0.1 seconds" with nothing to click sleeps instead of failing', async () => {
        generateAIResponse.mockResolvedValueOnce(NO_ELEMENT);
        const t0 = Date.now();
        await expect(mk(makePage()).executeTask(clickTask('wait 0.1 seconds'))).resolves.toBeUndefined();
        expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
    });

    it('"wait for the Submit button then click it" still clicks when the model finds the button', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify({ elements: [{ role: 'button', name: 'Submit' }], type: 'click' })));
        const page = makePage();

        await mk(page).executeTask(clickTask('wait for the Submit button then click it'));

        expect(page.getByRole().click).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(1); // no wait verdict
    });

    it('a "Wait list" button is clicked, not waited for', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify({ elements: [{ role: 'button', name: 'Wait list' }], type: 'click' })));
        const page = makePage();

        await mk(page).executeTask(clickTask('wait list'));

        expect(page.getByRole().click).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
    });

    const CLOSE = aiResp(JSON.stringify({ elements: [{ role: 'button', name: 'Close' }], type: 'click' }));
    const compoundRun = async (prompt) => {
        generateAIResponse.mockResolvedValueOnce(NOT_FOUND).mockResolvedValueOnce(FOUND).mockResolvedValueOnce(CLOSE);
        const page = makePage();
        await mk(page).executeTask(clickTask(prompt));
        const text = (i) => generateAIResponse.mock.calls[i][1].map((m) => m.content).join('\n');
        return { page, verdict: text(1), resolve: text(2) };
    };

    it('wait-then-click: waits on the condition, re-resolves with the FULL prompt, clicks once', async () => {
        const { page, verdict, resolve } = await compoundRun('wait for the Submit button to appear then click it');

        expect(verdict).toMatch(/Condition: wait for the Submit button to appear\n/);
        expect(verdict).not.toMatch(/then click it/);
        // "click it" alone has no referent: the resolve carries the whole prompt
        expect(resolve).toMatch(/wait for the Submit button to appear then click it/);
        expect(page.getByRole().click).toHaveBeenCalledTimes(1);
        expect(generateAIResponse).toHaveBeenCalledTimes(3); // no second wait, no loop
    });

    it('"wait for the Save and Close button then click it" keeps the whole button phrase as the condition', async () => {
        const { verdict } = await compoundRun('wait for the Save and Close button then click it');
        expect(verdict).toMatch(/Condition: wait for the Save and Close button\n/);
    });

    it('splits on the LAST "then", and on "and" only before an unambiguous click verb', async () => {
        const { verdict } = await compoundRun('wait for the page then the dialog then click Close');
        expect(verdict).toMatch(/Condition: wait for the page then the dialog\n/);

        generateAIResponse.mockReset();
        const { verdict: v2 } = await compoundRun('wait for the popup and click Close');
        expect(v2).toMatch(/Condition: wait for the popup\n/);
    });

    it('after the wait the step is not routed to a wait again: a miss then is ELEMENT_NOT_FOUND', async () => {
        generateAIResponse.mockResolvedValueOnce(NOT_FOUND).mockResolvedValueOnce(FOUND)
            .mockResolvedValueOnce(NOT_FOUND).mockResolvedValueOnce(NOT_FOUND);

        const err = await mk(makePage()).executeTask(clickTask('wait for the popup then click Close')).catch((e) => e);

        expect(err.code).toBe('ELEMENT_NOT_FOUND');
        expect(generateAIResponse).toHaveBeenCalledTimes(4);
    });

    it('after the wait, no_element_needed is a miss (re-ask, heal, ELEMENT_NOT_FOUND), never a silent success', async () => {
        const NO_ELEMENT_NEEDED = aiResp(JSON.stringify({ elements: [], type: 'click', outcome: 'no_element_needed' }));
        generateAIResponse.mockResolvedValueOnce(NOT_FOUND).mockResolvedValueOnce(FOUND)
            .mockResolvedValueOnce(NO_ELEMENT_NEEDED).mockResolvedValueOnce(NO_ELEMENT_NEEDED);
        const page = makePage();

        const err = await mk(page).executeTask(clickTask('wait for the popup then click Close')).catch((e) => e);

        expect(err?.code).toBe('ELEMENT_NOT_FOUND');
        expect(generateAIResponse).toHaveBeenCalledTimes(4); // plan-miss, verdict, resolve, one re-ask
        expect(healSpy).toHaveBeenCalledTimes(1);
        expect(page.getByRole().click).not.toHaveBeenCalled();
    });

    it('"wait for Submit then click Close" acts on Close: the resolver is told which part to act on', async () => {
        generateAIResponse.mockResolvedValueOnce(NOT_FOUND).mockResolvedValueOnce(FOUND).mockResolvedValueOnce(CLOSE);
        const page = makePage();

        await mk(page).executeTask(clickTask('wait for the Submit button to appear then click Close'));

        const resolve = generateAIResponse.mock.calls[2][1].map((m) => m.content).join('\n');
        expect(resolve).toMatch(/Act ONLY on this part: "click Close"/);
        expect(resolve).toMatch(/wait for the Submit button to appear then click Close/); // full prompt still present
        expect(page.getByRole).toHaveBeenCalledWith('button', expect.objectContaining({ name: 'Close' }));
        expect(page.getByRole().click).toHaveBeenCalledTimes(1);
    });

    it('a quoted label is never split: click "Save then Close" keeps its words together', async () => {
        const { verdict, resolve } = await compoundRun('wait for the page then click "Save then Close"');
        expect(verdict).toMatch(/Condition: wait for the page\n/);
        expect(resolve).toMatch(/Act ONLY on this part: "click "Save then Close""/);

        generateAIResponse.mockReset();
        generateAIResponse.mockResolvedValueOnce(NOT_FOUND).mockResolvedValueOnce(NOT_FOUND);
        // nothing outside the quotes splits: a plain failing click, not a wait
        const err = await mk(makePage()).executeTask(clickTask('click "Save then Close"')).catch((e) => e);
        expect(err.code).toBe('ELEMENT_NOT_FOUND');
    });

    it('a non-wait-shaped click with nothing to click still fails', async () => {
        generateAIResponse.mockResolvedValue(NOT_FOUND);
        const err = await mk(makePage()).executeTask(clickTask('click the Wait list button')).catch((e) => e);
        expect(err.code).toBe('ELEMENT_NOT_FOUND');
    });

    it('honours IBR_WAIT_TIMEOUT_MS=0 as a single check and ignores negatives', async () => {
        process.env.IBR_WAIT_TIMEOUT_MS = '0';
        generateAIResponse.mockResolvedValue(NONE);
        const err = await mk(makePage()).executeTask(task('until the results appear')).catch((e) => e);
        expect(err.code).toBe('WAIT_CONDITION_TIMEOUT');
        expect(generateAIResponse).toHaveBeenCalledTimes(1);

        process.env.IBR_WAIT_TIMEOUT_MS = '-5';
        process.env.IBR_WAIT_POLL_MS = '-1';
        generateAIResponse.mockReset();
        generateAIResponse.mockResolvedValue(FOUND);
        await expect(mk(makePage()).executeTask(task('until the results appear'))).resolves.toBeUndefined();
    });

    it('heals with the baseline known false and verifies the flip', async () => {
        generateAIResponse.mockResolvedValue(NONE);

        await mk(makePage()).executeTask(task('until the results appear')).catch(() => {});

        const opts = healSpy.mock.calls[0][5];
        expect(opts.baseline).toBe(false);
        expect(opts.allowRelocate).toBe(false);
    });

    it('still sleeps for a numeric prompt, no model call, no healing', async () => {
        const t0 = Date.now();
        await mk(makePage()).executeTask(task('0.2 seconds'));
        expect(Date.now() - t0).toBeGreaterThanOrEqual(190);

        expect(generateAIResponse).not.toHaveBeenCalled();
        expect(healSpy).not.toHaveBeenCalled();
    });
});

describe('Operations: extract with declared fields that all come back empty', () => {
    let healSpy;
    beforeEach(() => {
        vi.clearAllMocks();
        generateAIResponse.mockReset();
        snapshot = () => '- heading "Page"';
        healSpy = vi.spyOn(HealingService.prototype, 'attemptHeal').mockResolvedValue(null);
    });
    afterEach(() => healSpy.mockRestore());

    const task = (extra = {}) => ({
        url: 'https://example.com/',
        instructions: [{ name: 'extract', prompt: 'get title and price', fields: ['title', 'price'], ...extra }],
    });
    const EMPTY = aiResp(JSON.stringify([{ title: '', price: null }]));
    const FULL = aiResp(JSON.stringify([{ title: 'Foo', price: '$5' }]));

    it('re-asks once and accepts a populated answer', async () => {
        generateAIResponse.mockResolvedValueOnce(EMPTY).mockResolvedValueOnce(FULL);
        const ops = mk(makePage());

        await ops.executeTask(task());

        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        expect(ops.extracts).toEqual([[{ title: 'Foo', price: '$5' }]]);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('heals once after the re-ask, then fails with EXTRACT_EMPTY', async () => {
        generateAIResponse.mockResolvedValue(EMPTY);

        const err = await mk(makePage()).executeTask(task()).catch((e) => e);

        expect(err.code).toBe('EXTRACT_EMPTY');
        expect(healSpy).toHaveBeenCalledTimes(1);
        expect(typeof healSpy.mock.calls[0][5]?.verify).toBe('function');
    });

    it('keys differing only in case, "_", "-" or spaces count as the declared fields', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ product_title: 'Foo', Price: '$5' }])));
        const ops = mk(makePage());
        await ops.executeTask(task({ fields: ['title', 'price'] }));
        // "Price" matches; product_title is extra: usable, no re-ask, no heal
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(healSpy).not.toHaveBeenCalled();
        const t2 = task({ fields: ['product title'] });
        generateAIResponse.mockReset();
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ 'Product-Title': 'Foo' }])));
        await mk(makePage()).executeTask(t2);
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
    });

    it('values under undeclared keys are a key mismatch: re-asked with the names, never healed', async () => {
        generateAIResponse
            .mockResolvedValueOnce(aiResp(JSON.stringify([{ product_title: 'Foo', cost: '$5' }])))
            .mockResolvedValueOnce(FULL);
        const ops = mk(makePage());

        await ops.executeTask(task());

        expect(ops.extracts).toEqual([[{ title: 'Foo', price: '$5' }]]);
        const asked = JSON.stringify(generateAIResponse.mock.calls[1][1]);
        expect(asked).toMatch(/exactly these keys: title, price/);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('a mismatch the re-ask does not fix keeps the data and does not fail or heal', async () => {
        const wrong = aiResp(JSON.stringify([{ product_title: 'Foo' }]));
        generateAIResponse.mockResolvedValue(wrong);
        const ops = mk(makePage());

        await expect(ops.executeTask(task())).resolves.toBeUndefined();

        expect(ops.extracts).toEqual([[{ product_title: 'Foo' }]]);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('declared fields are named in the extract prompt; undeclared extracts get the plain prompt', async () => {
        generateAIResponse.mockResolvedValue(FULL);
        await mk(makePage()).executeTask(task());
        expect(JSON.stringify(generateAIResponse.mock.calls[0][1])).toMatch(/exactly these keys: title, price/);

        generateAIResponse.mockReset();
        generateAIResponse.mockResolvedValue(FULL);
        const plain = task();
        delete plain.instructions[0].fields;
        await mk(makePage()).executeTask(plain);
        expect(JSON.stringify(generateAIResponse.mock.calls[0][1])).not.toMatch(/exactly these keys/);
    });

    it('declared keys present but empty is EXTRACT_EMPTY whatever other keys say', async () => {
        generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ name: '', price: '', note: 'no products' }])));
        const t = task({ fields: ['name', 'price'] });

        const err = await mk(makePage()).executeTask(t).catch((e) => e);

        expect(err.code).toBe('EXTRACT_EMPTY');
        expect(healSpy).toHaveBeenCalledTimes(1);
    });

    it('an {error: ...} extract has no declared key: a key mismatch (re-ask, kept), not EXTRACT_EMPTY', async () => {
        generateAIResponse.mockResolvedValue(aiResp(JSON.stringify([{ error: 'page blocked' }])));
        const ops = mk(makePage());

        await expect(ops.executeTask(task())).resolves.toBeUndefined();

        expect(ops.extracts).toEqual([[{ error: 'page blocked' }]]);
        expect(generateAIResponse).toHaveBeenCalledTimes(2);
        expect(healSpy).not.toHaveBeenCalled();
    });

    it('keys that matched by normalisation are renamed to the declared names', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ Title: 'Foo', 'PRICE': '$5', extra: 'x' }])));
        const ops = mk(makePage());
        await ops.executeTask(task());
        expect(ops.extracts).toEqual([[{ title: 'Foo', price: '$5', extra: 'x' }]]);
    });

    it('heal verification needs a populated declared field, not just "not empty"', async () => {
        generateAIResponse.mockResolvedValue(EMPTY);
        await mk(makePage()).executeTask(task()).catch(() => {});
        const verify = healSpy.mock.calls[0][5].verify;
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ unrelated: 'text' }])));
        expect(await verify()).toBe(false);
        generateAIResponse.mockResolvedValueOnce(FULL);
        expect(await verify()).toBe(true);
    });

    it('treats an empty record list as empty too', async () => {
        generateAIResponse.mockResolvedValue(aiResp('[]'));
        const err = await mk(makePage()).executeTask(task()).catch((e) => e);
        expect(err.code).toBe('EXTRACT_EMPTY');
    });

    it('does not gate when only some fields are empty', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp(JSON.stringify([{ title: 'Foo', price: '' }])));
        await expect(mk(makePage()).executeTask(task())).resolves.toBeUndefined();
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
    });

    it('does not gate an extract that declares no fields', async () => {
        generateAIResponse.mockResolvedValueOnce(aiResp('[]'));
        const t = task();
        delete t.instructions[0].fields;
        await expect(mk(makePage()).executeTask(t)).resolves.toBeUndefined();
        expect(generateAIResponse).toHaveBeenCalledTimes(1);
        expect(healSpy).not.toHaveBeenCalled();
    });
});
