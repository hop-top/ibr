/**
 * Per-LLM-call timeout (AI_CALL_TIMEOUT_MS) against the real `ai` generateText.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { generateAIResponse } from '../../../src/ai/provider.js';

const msgs = [{ role: 'user', content: 'hi' }];

function hangingModel() {
  const calls = [];
  const model = new MockLanguageModelV3({
    doGenerate: (opts) => {
      calls.push(opts);
      return new Promise((_, reject) => {
        opts.abortSignal?.addEventListener('abort', () => reject(opts.abortSignal.reason));
      });
    },
  });
  return { model, calls };
}

function okModel(calls = []) {
  return new MockLanguageModelV3({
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
}

describe('generateAIResponse — per-call timeout', () => {
  afterEach(() => {
    delete process.env.AI_CALL_TIMEOUT_MS;
    delete process.env.AI_MAX_OUTPUT_TOKENS;
  });

  it('rejects a hung call with AI_TIMEOUT, once, without retrying', async () => {
    process.env.AI_CALL_TIMEOUT_MS = '100';
    const { model, calls } = hangingModel();
    const start = Date.now();
    await expect(generateAIResponse(model, msgs)).rejects.toMatchObject({
      name: 'CliError',
      code: 'AI_TIMEOUT',
      message: expect.stringContaining('AI_CALL_TIMEOUT_MS'),
    });
    expect(Date.now() - start).toBeLessThan(1500);
    expect(calls).toHaveLength(1);
  }, 5000);

  it('does not trip when the call completes in time', async () => {
    process.env.AI_CALL_TIMEOUT_MS = '5000';
    const res = await generateAIResponse(okModel(), msgs);
    expect(res.content).toBe('ok');
  });

  it('AI_CALL_TIMEOUT_MS=0 disables the timeout', async () => {
    process.env.AI_CALL_TIMEOUT_MS = '0';
    const calls = [];
    await generateAIResponse(okModel(calls), msgs);
    expect(calls[0].abortSignal).toBeUndefined();
  });

  it('invalid AI_CALL_TIMEOUT_MS -> CONFIG_ERROR', async () => {
    process.env.AI_CALL_TIMEOUT_MS = 'abc';
    await expect(generateAIResponse(okModel(), msgs)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('forwards AI_MAX_OUTPUT_TOKENS as maxOutputTokens', async () => {
    process.env.AI_MAX_OUTPUT_TOKENS = '512';
    const calls = [];
    await generateAIResponse(okModel(calls), msgs);
    expect(calls[0].maxOutputTokens).toBe(512);
  });

  it('a caller abort is not reported as AI_TIMEOUT', async () => {
    process.env.AI_CALL_TIMEOUT_MS = '60000';
    const { model } = hangingModel();
    const ac = new AbortController();
    const p = generateAIResponse(model, msgs, { abortSignal: ac.signal });
    setTimeout(() => ac.abort(new Error('user abort')), 50);
    await expect(p).rejects.not.toMatchObject({ code: 'AI_TIMEOUT' });
  });
});
