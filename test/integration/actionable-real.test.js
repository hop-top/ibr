/**
 * Integration: the actionability gate against a real Chromium page built
 * with setContent (no network, no live sites).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { chromium } from 'playwright';
import { actionableState, waitActionable } from '../../src/utils/actionable.js';

let browser;
let page;

beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser.close(); });
beforeEach(async () => { page = await browser.newPage(); });
afterEach(async () => {
    await page.close();
    delete process.env.IBR_ACTIONABLE_TIMEOUT_MS;
});

describe('actionableState on a real page', () => {
    it('a key-driven <div tabindex=0> widget is usable for type and never throws', async () => {
        await page.setContent('<div id="pad" tabindex="0" role="application">pad</div>');
        const pad = page.locator('#pad');
        await expect(actionableState(pad, 'type')).resolves.toMatchObject({ ok: true });
        await expect(actionableState(pad, 'fill')).resolves.toBeDefined();
        await pad.focus();
        await pad.type('x'); // would throw if the widget could not take key input
    });

    it('a detached element is labelled "detached" quickly', async () => {
        await page.setContent('<button id="b">go</button>');
        const b = page.locator('#b');
        await page.evaluate(() => document.getElementById('b').remove());
        const t0 = Date.now();
        const st = await actionableState(b, 'click');
        expect(st.reasons).toEqual(['detached']);
        expect(Date.now() - t0).toBeLessThan(1000);
    });

    it('inert and read-only targets are hard states', async () => {
        await page.setContent('<div inert><button id="i">x</button></div><input id="ro" readonly>');
        expect(await actionableState(page.locator('#i'), 'click')).toMatchObject({ ok: false, hard: true, reasons: ['inert'] });
        expect(await actionableState(page.locator('#ro'), 'fill')).toMatchObject({ ok: false, hard: true });
        expect(await actionableState(page.locator('#ro'), 'click')).toMatchObject({ ok: true });
    });
});

describe('an open modal dialog', () => {
    const MODAL = '<input id="email" aria-label="Email"><dialog id="d"><p>Cookies?</p><button>OK</button></dialog><script>document.getElementById("d").showModal()</script>';

    it('makes a target outside it not actionable, and one inside it actionable', async () => {
        await page.setContent(MODAL);
        expect(await actionableState(page.locator('#email'), 'fill')).toMatchObject({ ok: false, hard: true, reasons: ['outside the open modal'] });
        expect(await actionableState(page.getByRole('button', { name: 'OK' }), 'click')).toMatchObject({ ok: true });
    });

    it('a control inside a shadow root within the open dialog is actionable and clickable', async () => {
        await page.setContent(`<input id="email"><dialog id="d"><div id="host"></div></dialog><script>
            const root = document.getElementById('host').attachShadow({ mode: 'open' });
            root.innerHTML = '<button id="deep" onclick="document.title=\\'clicked\\'">Deep OK</button>';
            document.getElementById('d').showModal();
        </script>`);
        const deep = page.getByRole('button', { name: 'Deep OK' });
        expect(await actionableState(deep, 'click')).toMatchObject({ ok: true });
        await waitActionable(deep, 'click');
        await deep.click({ timeout: 3000 });
        expect(await page.title()).toBe('clicked');
        expect(await actionableState(page.locator('#email'), 'fill')).toMatchObject({ ok: false });
    });

    it('with two open modals a target inside either counts', async () => {
        await page.setContent(`<input id="a"><dialog id="d1"><button id="b1">One</button></dialog>
            <dialog id="d2"><button id="b2">Two</button></dialog>
            <script>document.getElementById('d1').showModal(); document.getElementById('d2').showModal();</script>`);
        expect(await actionableState(page.locator('#b2'), 'click')).toMatchObject({ ok: true });
        expect(await actionableState(page.locator('#b1'), 'click')).toMatchObject({ ok: true });
        expect(await actionableState(page.locator('#a'), 'fill')).toMatchObject({ ok: false });
    });

    it('imposes no limit once the dialog is closed', async () => {
        await page.setContent(MODAL);
        await page.evaluate(() => document.getElementById('d').close());
        expect(await actionableState(page.locator('#email'), 'fill')).toMatchObject({ ok: true });
    });

    it('waitActionable fails fast on it (hard state)', async () => {
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '20000';
        await page.setContent(MODAL);
        const t0 = Date.now();
        await expect(waitActionable(page.locator('#email'), 'fill')).rejects.toMatchObject({ name: 'TargetNotActionable' });
        expect(Date.now() - t0).toBeLessThan(6000);
    }, 15000);
});

describe('waitActionable on a real page', () => {
    it('waits past 3s for a button that enables at ~4s', async () => {
        process.env.IBR_ACTIONABLE_TIMEOUT_MS = '8000';
        await page.setContent('<button id="b" disabled>go</button><script>setTimeout(()=>{document.getElementById("b").disabled=false},3600)</script>');
        const t0 = Date.now();
        await waitActionable(page.locator('#b'), 'click');
        expect(Date.now() - t0).toBeGreaterThan(3000);
    }, 15000);
});
