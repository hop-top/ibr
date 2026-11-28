/**
 * arxiv tool: category folds into the search URL (advanced search,
 * cross_list_category term); the results page has no category control.
 */
import { describe, it, expect } from 'vitest';
import { loadAndBuildPrompt } from '../../../src/commands/tool.js';

const termFor = (url, field) => {
  const qs = new URL(url).searchParams;
  for (let i = 0; qs.has(`terms-${i}-field`); i++) {
    if (qs.get(`terms-${i}-field`) === field) return qs.get(`terms-${i}-term`);
  }
  return undefined;
};

describe('arxiv tool category', () => {
  it('category set: URL restricts the search to that category', () => {
    const { tool } = loadAndBuildPrompt('arxiv', { query: 'llm', category: 'cs.AI' });
    expect(termFor(tool.url, 'all')).toBe('llm');
    expect(termFor(tool.url, 'cross_list_category')).toBe('cs.AI');
  });

  it('category empty: URL query is the plain search, no category term', () => {
    const { tool, prompt } = loadAndBuildPrompt('arxiv', { query: 'llm' });
    expect(termFor(tool.url, 'all')).toBe('llm');
    expect(termFor(tool.url, 'cross_list_category') ?? '').toBe('');
    expect(prompt).not.toMatch(/cs\.AI/);
  });

  it('no instruction step asks the page for a category control', () => {
    const { tool } = loadAndBuildPrompt('arxiv', { query: 'llm', category: 'cs.AI' });
    expect(tool.instructions.join('\n')).not.toMatch(/category/i);
  });

  it('single extraction step: count and fields together, one object per paper', () => {
    const { tool } = loadAndBuildPrompt('arxiv', { query: 'llm', category: 'cs.AI' });
    expect(tool.instructions).toEqual([
      'extract up to 5 papers from the results list as a list of objects, each with title, authors (as a list), abstract, and arXiv URL',
    ]);
  });
});
