/**
 * Task-plan cache: parseTaskDescription replays the parse result (no LLM
 * call) for the same task text + model + parser prompt + ibr version.
 * Real CacheManager on a temp dir; only the AI provider is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { dir } = vi.hoisted(() => {
  const fsH = require('fs'); const osH = require('os'); const pathH = require('path');
  const d = fsH.mkdtempSync(pathH.join(osH.tmpdir(), 'ibr-plan-cache-'));
  process.env.CACHE_DIR = d;
  process.env.CACHE_ENABLED = 'true';
  return { dir: d };
});

vi.mock('../../src/ai/provider.js');
vi.mock('../../src/utils/logger.js');

import { generateAIResponse } from '../../src/ai/provider.js';
import { CacheManager } from '../../src/cache/CacheManager.js';
import { Operations } from '../../src/Operations.js';

const PLAN = { url: 'https://example.com', instructions: [{ name: 'click', prompt: 'the button' }] };
const resp = (plan = PLAN) => ({
  content: JSON.stringify(plan),
  usage: { promptTokens: 1000, completionTokens: 210 },
});

function makeOps(model = 'gpt-4', provider = 'openai') {
  return new Operations({
    aiProvider: { modelInstance: {}, provider, model },
    page: { content: vi.fn().mockResolvedValue('<html></html>') },
  });
}

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('task-plan cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CACHE_PLAN_TTL_DAYS;
    generateAIResponse.mockResolvedValue(resp());
  });

  it('second identical run makes no LLM call and reports plan.cached', async () => {
    const a = makeOps();
    await a.parseTaskDescription('go to example.com and click');
    expect(a.getRunStats().plan).toEqual({
      cached: false, calls: 1, tokens: { prompt: 1000, completion: 210, total: 1210 },
    });
    const b = makeOps();
    const plan = await b.parseTaskDescription('go to example.com and click');
    expect(plan).toEqual(PLAN);
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    const s = b.getRunStats();
    expect(s.plan).toEqual({ cached: true, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 } });
    expect(s.tokenUsage.total).toBe(0);
    expect(b.taskText).toBe('go to example.com and click');
  });

  it('whitespace-only change hits; text / case / model / provider change misses', async () => {
    await makeOps().parseTaskDescription('go  to example.com\n and click');
    await makeOps().parseTaskDescription('  go to example.com and click ');
    expect(generateAIResponse).toHaveBeenCalledTimes(1);
    await makeOps().parseTaskDescription('go to example.com and CLICK');
    expect(generateAIResponse).toHaveBeenCalledTimes(2);
    await makeOps('gpt-5').parseTaskDescription('go to example.com and click');
    expect(generateAIResponse).toHaveBeenCalledTimes(3);
    await makeOps('gpt-4', 'anthropic').parseTaskDescription('go to example.com and click');
    expect(generateAIResponse).toHaveBeenCalledTimes(4);
  });

  it('key changes with prompt version and ibr version', () => {
    const cm = new CacheManager();
    const base = { text: 't', provider: 'p', model: 'm', promptVersion: 'v1', version: '1.0.0' };
    const k = cm.generatePlanKey(base);
    expect(cm.generatePlanKey({ ...base })).toBe(k);
    expect(cm.generatePlanKey({ ...base, text: ' t ' })).toBe(k);
    expect(cm.generatePlanKey({ ...base, promptVersion: 'v2' })).not.toBe(k);
    expect(cm.generatePlanKey({ ...base, version: '1.0.1' })).not.toBe(k);
    expect(cm.generatePlanKey({ ...base, model: 'm2' })).not.toBe(k);
  });

  it('cache disabled: always parses, writes nothing', async () => {
    const a = makeOps(); a.cacheManager.enabled = false;
    const b = makeOps(); b.cacheManager.enabled = false;
    await a.parseTaskDescription('x');
    await b.parseTaskDescription('x');
    expect(generateAIResponse).toHaveBeenCalledTimes(2);
    expect(b.getRunStats().plan.cached).toBe(false);
  });

  it('invalid cached plan (bad shape / unknown instruction) is dropped and re-parsed once', async () => {
    const seed = makeOps();
    await seed.parseTaskDescription('task');
    const planDir = path.join(dir, 'plan');
    const [file] = fs.readdirSync(planDir);
    const fp = path.join(planDir, file);
    for (const bad of [
      { url: 'https://example.com', instructions: [{ name: 'teleport', prompt: 'x' }] },
      { url: 'https://example.com', instructions: [] },
    ]) {
      const entry = JSON.parse(fs.readFileSync(fp, 'utf8'));
      entry.plan = bad;
      fs.writeFileSync(fp, JSON.stringify(entry));
      generateAIResponse.mockClear();
      const ops = makeOps();
      const plan = await ops.parseTaskDescription('task');
      expect(plan).toEqual(PLAN);
      expect(generateAIResponse).toHaveBeenCalledTimes(1);
      expect(ops.getRunStats().plan.cached).toBe(false);
      // entry rewritten with the good plan
      expect(JSON.parse(fs.readFileSync(fp, 'utf8')).plan).toEqual(PLAN);
    }
  });

  it('TTL: expires after CACHE_PLAN_TTL_DAYS; <=0 never expires', async () => {
    await makeOps().parseTaskDescription('task');
    const planDir = path.join(dir, 'plan');
    const fp = path.join(planDir, fs.readdirSync(planDir)[0]);
    const entry = JSON.parse(fs.readFileSync(fp, 'utf8'));
    entry.metadata.createdAt = new Date(Date.now() - 30 * 86400000).toISOString();
    fs.writeFileSync(fp, JSON.stringify(entry));

    process.env.CACHE_PLAN_TTL_DAYS = '0';
    await makeOps().parseTaskDescription('task');
    expect(generateAIResponse).toHaveBeenCalledTimes(1);

    delete process.env.CACHE_PLAN_TTL_DAYS; // default 7d
    await makeOps().parseTaskDescription('task');
    expect(generateAIResponse).toHaveBeenCalledTimes(2);
  });
});
