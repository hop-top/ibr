/**
 * Declared extract fields: a tool YAML's `fields:` reaches the plan's extract
 * step (enabling the empty-extract gate) without changing what the planner
 * is shown, and tasks without fields are untouched.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/cache/CacheManager.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';
import { buildPrompt, parseToolYaml } from '../../src/commands/tool.js';
import { splitDeclaredFields, applyDeclaredFields } from '../../src/utils/declaredFields.js';
import { makeTaskDescriptionMessage } from '../../src/utils/prompts.js';

CacheManager.mockImplementation(function () { return ({
    init: vi.fn().mockResolvedValue(undefined),
    generateKey: vi.fn().mockReturnValue('key'),
    generatePlanKey: vi.fn().mockReturnValue('pk'),
    invalidate: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    recordSuccess: vi.fn().mockResolvedValue(undefined),
    recordFailure: vi.fn().mockResolvedValue(undefined),
}); });

const resp = (o) => ({ content: JSON.stringify(o), usage: { promptTokens: 1, completionTokens: 1 } });
const PLAN = () => ({ url: 'https://example.com', instructions: [{ name: 'extract', prompt: 'papers with title and url' }] });
const mk = () => new Operations({ aiProvider: { modelInstance: {}, provider: 'openai', model: 'gpt-4' }, page: { content: vi.fn() } });
const BASE = 'url: https://example.com\ninstructions:\n  - extract papers with title and url';

describe('tool YAML fields reach the prompt', () => {
    it('parseToolYaml reads a top-level fields list and buildPrompt writes one line', () => {
        const tool = parseToolYaml('name: t\nurl: https://example.com\nfields:\n  - title\n  - url\ninstructions:\n  - extract papers\n');
        expect(tool.fields).toEqual(['title', 'url']);
        expect(buildPrompt(tool)).toBe('url: https://example.com\nfields: title, url\ninstructions:\n  - extract papers');
    });

    it('a tool without fields builds the exact prompt it always did', () => {
        const tool = parseToolYaml('name: t\nurl: https://example.com\ninstructions:\n  - extract papers\n');
        expect(buildPrompt(tool)).toBe('url: https://example.com\ninstructions:\n  - extract papers');
    });
});

describe('splitDeclaredFields / applyDeclaredFields', () => {
    it('removes the line and lists the names', () => {
        const r = splitDeclaredFields('url: https://x\nfields: title, "url" , price\ninstructions:\n  - extract y');
        expect(r.fields).toEqual(['title', 'url', 'price']);
        expect(r.text).toBe('url: https://x\ninstructions:\n  - extract y');
    });

    it('leaves text without the line byte-identical', () => {
        expect(splitDeclaredFields(BASE)).toEqual({ text: BASE, fields: [] });
    });

    it('applies to exactly one extract step, nested included, and never overrides', () => {
        const nested = { instructions: [{ name: 'loop', prompt: 'p', instructions: [{ name: 'extract', prompt: 'e' }] }] };
        expect(applyDeclaredFields(nested, ['a'])).toBe(true);
        expect(nested.instructions[0].instructions[0].fields).toEqual(['a']);
        const two = { instructions: [{ name: 'extract', prompt: 'a' }, { name: 'extract', prompt: 'b' }] };
        expect(applyDeclaredFields(two, ['a'])).toBe(false);
        expect(two.instructions[0].fields).toBeUndefined();
        const own = { instructions: [{ name: 'extract', prompt: 'a', fields: ['z'] }] };
        expect(applyDeclaredFields(own, ['a'])).toBe(false);
        expect(own.instructions[0].fields).toEqual(['z']);
    });
});

describe('Operations.parseTaskDescription with a fields: line', () => {
    beforeEach(() => { vi.clearAllMocks(); generateAIResponse.mockReset(); });

    it('puts fields on the extract step and shows the planner no fields line', async () => {
        generateAIResponse.mockResolvedValueOnce(resp(PLAN()));
        const plan = await mk().parseTaskDescription('url: https://example.com\nfields: title, url\ninstructions:\n  - extract papers with title and url');

        expect(plan.instructions[0].fields).toEqual(['title', 'url']);
        const sent = JSON.stringify(generateAIResponse.mock.calls[0][1]);
        expect(sent).not.toMatch(/fields:/);
        // identical to what a fields-free task would have sent
        expect(generateAIResponse.mock.calls[0][1]).toEqual(makeTaskDescriptionMessage(BASE));
    });

    it('a task without fields: sends the planner the same messages and adds nothing', async () => {
        generateAIResponse.mockResolvedValueOnce(resp(PLAN()));
        const plan = await mk().parseTaskDescription(BASE);

        expect(plan.instructions[0].fields).toBeUndefined();
        expect(generateAIResponse.mock.calls[0][1]).toEqual(makeTaskDescriptionMessage(BASE));
    });
});
