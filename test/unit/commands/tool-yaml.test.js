/**
 * parseToolYaml against the shipped tools/*.yaml and multi-line steps.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import {
  parseToolYaml,
  buildPrompt,
  loadAndBuildPrompt,
  resolveToolPath,
  listTools,
} from '../../../src/commands/tool.js';

/** Top-level items of a block sequence, counted from the raw text. */
function countItems(raw, key) {
  const lines = raw.split('\n');
  const start = lines.findIndex(l => l.startsWith(`${key}:`));
  if (start === -1) return 0;
  let seqIndent = null;
  let n = 0;
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (!/^\s/.test(line)) break;
    const m = line.match(/^(\s*)-(\s|$)/);
    if (!m) continue;
    seqIndent ??= m[1].length;
    if (m[1].length === seqIndent) n++;
  }
  return n;
}

describe('shipped tools parse cleanly', () => {
  const tools = listTools();

  it('finds the shipped tools', () => {
    expect(tools.length).toBeGreaterThan(10);
  });

  for (const name of tools) {
    it(name, () => {
      const raw = fs.readFileSync(resolveToolPath(name), 'utf8');
      const tool = parseToolYaml(raw);

      expect(Array.isArray(tool.instructions), 'instructions is a list').toBe(true);
      expect(tool.instructions).toHaveLength(countItems(raw, 'instructions'));
      for (const step of tool.instructions) {
        expect(typeof step, JSON.stringify(step)).toBe('string');
        expect(step.trim()).not.toBe('');
        expect(step).not.toContain('[object Object]');
      }

      const params = tool.params ?? [];
      expect(params).toHaveLength(countItems(raw, 'params'));
      for (const p of params) {
        expect(typeof p, JSON.stringify(p)).toBe('object');
        expect(typeof p.name).toBe('string');
        expect(p.name).not.toBe('');
      }

      expect(buildPrompt(tool)).not.toContain('[object Object]');
    });
  }
});

describe('parseToolYaml multi-line steps', () => {
  it('folds a plain continuation line into its step', () => {
    const yaml = [
      'instructions:',
      '  - extract the top 5 results; for each include title,',
      '    score, and url',
      '  - return the list',
    ].join('\n');
    expect(parseToolYaml(yaml).instructions).toEqual([
      'extract the top 5 results; for each include title, score, and url',
      'return the list',
    ]);
  });

  it('keeps a continued last step and the keys after it', () => {
    const yaml = [
      'instructions:',
      '  - wait for load',
      '  - extract the top results; for each include title,',
      '    score, comment_count, url, and snippet',
      'name: after',
    ].join('\n');
    const result = parseToolYaml(yaml);
    expect(result.instructions).toEqual([
      'wait for load',
      'extract the top results; for each include title, score, comment_count, url, and snippet',
    ]);
    expect(result.name).toBe('after');
  });

  it('keeps a nested sub-list inside its step', () => {
    const yaml = [
      'instructions:',
      '  - wait for load',
      '  - extract fields:',
      '      - name: package name',
      '      - version: latest',
      '  - if tags is "true":',
      '      - open the top result',
      '      - for each tag include:',
      '          - tag: tag name',
      '  - done',
    ].join('\n');
    expect(parseToolYaml(yaml).instructions).toEqual([
      'wait for load',
      'extract fields:\n  - name: package name\n  - version: latest',
      'if tags is "true":\n  - open the top result\n  - for each tag include:\n      - tag: tag name',
      'done',
    ]);
  });

  it('buildPrompt indents the lines of a multi-line step under it', () => {
    const prompt = buildPrompt({ instructions: ['extract:\n  - a\n  - b', 'done'] });
    expect(prompt).toBe('instructions:\n  - extract:\n      - a\n      - b\n  - done');
  });

  it('a step with a colon stays a string', () => {
    const yaml = 'instructions:\n  - return: a, b, and c\n  - done';
    expect(parseToolYaml(yaml).instructions).toEqual(['return: a, b, and c', 'done']);
  });
});

describe('rendered tool prompts carry no template syntax', () => {
  const requiredValues = name => {
    const tool = parseToolYaml(fs.readFileSync(resolveToolPath(name), 'utf8'));
    return Object.fromEntries((tool.params ?? [])
      .filter(p => p.required === true || p.required === 'true')
      .map(p => [p.name, 'x']));
  };

  for (const name of listTools()) {
    it(name, () => {
      const { prompt } = loadAndBuildPrompt(name, requiredValues(name));
      expect(prompt).not.toMatch(/\{%|%\}/);
      expect(prompt).not.toMatch(/\{\{|\}\}/);
    });
  }

  it('ebay: sold=true asks for the sold-listing URL filter', () => {
    const { prompt } = loadAndBuildPrompt('ebay', { query: 'iphone', sold: 'true' });
    expect(prompt).not.toMatch(/\{%|%\}/);
    expect(prompt).toContain('LH_Sold=1&LH_Complete=1');
    expect(prompt).toMatch(/sold-only filter: true/);
  });

  it('ebay: sold unset states the filter is off', () => {
    const { prompt, tool } = loadAndBuildPrompt('ebay', { query: 'iphone' });
    expect(prompt).not.toMatch(/\{%|%\}/);
    expect(prompt).toMatch(/sold-only filter: false/);
    expect(tool.instructions[0]).toBe('navigate to https://www.ebay.com/sch/i.html?_nkw=iphone');
  });
});

describe('parseToolYaml params', () => {
  it('parses a name-only param as a mapping', () => {
    const yaml = [
      'params:',
      '  - name: query',
      '  - name: count',
      '    default: "5"',
      '  - name: last',
    ].join('\n');
    expect(parseToolYaml(yaml).params).toEqual([
      { name: 'query' },
      { name: 'count', default: '5' },
      { name: 'last' },
    ]);
  });
});
