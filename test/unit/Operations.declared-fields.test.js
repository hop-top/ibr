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
import { applyDeclaredFields } from '../../src/utils/declaredFields.js';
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

describe('tool YAML fields', () => {
    it('parseToolYaml reads a top-level fields list; buildPrompt does not write it', () => {
        const tool = parseToolYaml('name: t\nurl: https://example.com\nfields:\n  - title\n  - url\ninstructions:\n  - extract papers\n');
        expect(tool.fields).toEqual(['title', 'url']);
        expect(buildPrompt(tool)).toBe('url: https://example.com\ninstructions:\n  - extract papers');
    });
});

describe('applyDeclaredFields', () => {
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

describe('Operations.parseTaskDescription with out-of-band fields', () => {
    beforeEach(() => { vi.clearAllMocks(); generateAIResponse.mockReset(); });

    it('puts fields on the extract step; the planner sees the prompt untouched', async () => {
        generateAIResponse.mockResolvedValueOnce(resp(PLAN()));
        const ops = mk();
        ops.declaredFields = ['title', 'url'];
        const plan = await ops.parseTaskDescription(BASE);

        expect(plan.instructions[0].fields).toEqual(['title', 'url']);
        expect(generateAIResponse.mock.calls[0][1]).toEqual(makeTaskDescriptionMessage(BASE));
    });

    it('a text with its own "fields:" line and blank lines reaches the planner byte for byte', async () => {
        const text = 'url: https://example.com\n\n\nfields: keep me\ninstructions:\n  - extract papers';
        generateAIResponse.mockResolvedValueOnce(resp(PLAN()));
        const plan = await mk().parseTaskDescription(text);

        expect(plan.instructions[0].fields).toBeUndefined();
        expect(generateAIResponse.mock.calls[0][1]).toEqual(makeTaskDescriptionMessage(text));
    });

    it('without declared fields nothing is added', async () => {
        generateAIResponse.mockResolvedValueOnce(resp(PLAN()));
        const plan = await mk().parseTaskDescription(BASE);
        expect(plan.instructions[0].fields).toBeUndefined();
    });
});
