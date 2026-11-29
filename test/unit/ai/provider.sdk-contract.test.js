/**
 * generateAIResponse against the real `ai` generateText (no SDK mock).
 *
 * Prompt builders in src/utils/prompts.js put the system prompt in the
 * messages array; the SDK must accept it there.
 */
import { describe, it, expect } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { generateAIResponse } from '../../../src/ai/provider.js';

function mockModel() {
  const calls = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (opts) => {
      calls.push(opts);
      return {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 3 }, outputTokens: { total: 1 } },
        warnings: [],
      };
    },
  });
  return { model, calls };
}

describe('generateAIResponse — SDK contract', () => {
  it('accepts a system message in messages and forwards it to the model', async () => {
    const { model, calls } = mockModel();
    const res = await generateAIResponse(model, [
      { role: 'system', content: 'You are a parser.' },
      { role: 'user', content: 'Parse this.' },
    ]);

    expect(res.content).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt.map((m) => m.role)).toEqual(['system', 'user']);
    expect(calls[0].prompt[0].content).toBe('You are a parser.');
  });

  it('maps the SDK usage shape (inputTokens/outputTokens) to non-zero token counts', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 7 }, outputTokens: { total: 3 } },
        warnings: [],
      }),
    });
    const res = await generateAIResponse(model, [{ role: 'user', content: 'hi' }]);
    expect(res.usage).toEqual({ promptTokens: 7, completionTokens: 3, totalTokens: 10 });
  });
});
