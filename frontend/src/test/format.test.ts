import { describe, expect, it } from 'vitest';
import {
  agyBucket,
  budgetState,
  compact,
  fmt,
  modelQuota,
  niceStep,
  priorChange,
  quotaLabel,
  rankLevels,
  sourceProblems,
  total,
  usd,
} from '../lib/format';

describe('format helpers', () => {
  it('formats tokens, currency, and steps accurately', () => {
    expect(fmt(12345)).toBe('12,345');
    expect(compact(1_500_000)).toBe('1.5M');
    expect(usd(12.345)).toBe('$12.35');
    expect(usd(125.9)).toBe('$126');
    expect(usd(null)).toBe('—');
    expect(total({ uncached_input: 100, cached_input: 400, output: 50, cache_creation: 25 })).toBe(575);
    expect(niceStep(100)).toBe(25);
  });

  it('matches backend quotaLabel & modelQuota conventions', () => {
    expect(agyBucket('gemini-argon-wtu-weekly')).toEqual({
      family: 'Gemini',
      window: '주간',
      suffix: 'argon-wtu',
    });
    expect(quotaLabel({ route: 'antigravity', bucket: '3p-weekly-2' })).toBe('Antigravity 주간 3rd party 2');
    expect(quotaLabel({ route: 'claude-code', bucket: 'five_hour' })).toBe('Claude 5시간');
    expect(quotaLabel({ route: 'claude-code', bucket: 'seven_day_sonnet' })).toBe('Claude Sonnet 주간');
    expect(quotaLabel({ route: 'claude-code:alt', bucket: 'seven_day', account_label: 'Max 5x' })).toBe(
      'Claude(Max 5x) 주간'
    );
    expect(modelQuota({ route: 'claude-code', bucket: 'seven_day_sonnet' })).toBe(true);
    expect(modelQuota({ route: 'claude-code', bucket: 'five_hour' })).toBe(false);
    expect(modelQuota({ route: 'codex', bucket: 'gpt-6-spark · 300분' })).toBe(true);
    expect(modelQuota({ route: 'codex', bucket: 'codex · 300분' })).toBe(false);
  });

  it('computes budget state, prior changes, rank levels, and source problems', () => {
    expect(budgetState({ tokens: 900, cost: 8 }, { tokens: 1000, usd: 10 }).level).toBe('mid');
    expect(budgetState({ tokens: 1200, cost: 12 }, { tokens: 1000, usd: 10 }).level).toBe('low');
    expect(priorChange({ mode: 'previous', running: false, complete: true }, '7d', 200, 100)).toBe('직전 7일 대비 2.0배');
    const level = rankLevels([10, 20, 30, 40, 50]);
    expect(level(0)).toBe(0);
    expect(level(50)).toBe(5);
    const prob = sourceProblems([{ name: '수집기', status: 'error', checked: 10, detail: 'down' }], 100);
    expect(prob.action.length).toBe(1);
    expect(prob.collectorDown).toBe(true);
  });
});
