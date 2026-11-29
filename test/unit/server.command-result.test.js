import { describe, it, expect } from 'vitest';
import { buildCommandResult } from '../../src/server/commandResult.js';

describe('daemon buildCommandResult', () => {
  it('includes stats alongside top-level tokenUsage, same shape as CLI stats', () => {
    const stats = {
      tokenUsage: { prompt: 5, completion: 3, total: 8 },
      cache: { hits: 1, misses: 2, created: 2 },
      map_created: 0,
      map_reused: 1,
    };
    const ops = {
      extracts: [[{ a: 1 }]],
      tokenUsage: { prompt: 5, completion: 3, total: 8 },
      visualEscalationFailures: [],
      getRunStats: () => stats,
    };
    const r = JSON.parse(buildCommandResult(ops));
    expect(r.extracts).toEqual([[{ a: 1 }]]);
    expect(r.tokenUsage).toEqual(stats.tokenUsage);
    expect(r.stats).toEqual(stats);
    expect(r.visualEscalationFailures).toEqual([]);
  });
});
