import { describe, expect, it } from 'vitest';
import {
  agyBucket,
  agyFamilies,
  antigravityStaleHint,
  availability,
  blockedByText,
  budgetState,
  compact,
  evenUse,
  expiringResources,
  familyOf,
  fmt,
  formatHours,
  groupSlots,
  kstDateInput,
  modelQuota,
  multiAntigravity,
  niceStep,
  partitionResources,
  priorChange,
  quotaLabel,
  quotaObservation,
  rankLevels,
  resetCountdownText,
  resourceSoonestExpiry,
  secondsToResetOf,
  serviceFull,
  serviceShort,
  setAntigravityAccounts,
  shortResetText,
  sourceName,
  sourceProblems,
  total,
  unitLabel,
  usd,
} from '../lib/format';
import type { LimitRow, ResourceRow } from '../lib/types';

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

  it('extracts reset grant expiry dates, alerts within 24h, and partitions resources cleanly', () => {
    const now = 1_760_000_000;
    const codexReset: ResourceRow = {
      id: 'codex-reset',
      route: 'codex',
      kind: 'reset',
      origin: 'auto',
      label: 'Codex 초기화권',
      unit: 'count',
      amount: 2,
      expires: null,
      expiry_known: false,
      active_account: true,
      effective: true,
      grants: [
        { id: 'g1', amount: 1, expires: now + 3600 * 6, targets: ['five_hour'], usable: true },
        { id: 'g2', amount: 1, expires: now + 86400 * 5, targets: ['seven_day'], usable: true },
      ],
    };
    const allowanceOnly: ResourceRow = {
      id: 'claude-allowance',
      route: 'claude-code',
      kind: 'usage_credit',
      origin: 'auto',
      label: 'Claude 추가 사용 지출 한도',
      unit: 'USD',
      amount: 50,
      allowance: true,
      active_account: true,
      effective: true,
    };
    const creditLater: ResourceRow = {
      id: 'claude-credit',
      route: 'claude-code',
      kind: 'usage_credit',
      origin: 'auto',
      label: 'Claude 사용 크레딧',
      unit: 'USD',
      amount: 25,
      expires: now + 86400 * 10,
      active_account: true,
      effective: true,
    };

    const info = resourceSoonestExpiry(codexReset, now);
    expect(info.expires).toBe(now + 3600 * 6);
    expect(info.activeGrants).toHaveLength(2);
    expect(info.isPartial).toBe(true);

    const alerts = expiringResources([creditLater, allowanceOnly, codexReset], now, 86400);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].resource.id).toBe('codex-reset');
    expect(alerts[0].grantAmount).toBe(1);

    const { primary, reference } = partitionResources([creditLater, allowanceOnly, codexReset], now);
    expect(primary.map((r) => r.id)).toEqual(['codex-reset', 'claude-credit']);
    expect(reference.map((r) => r.id)).toEqual(['claude-allowance']);

    // Expired resource stuck in stale status must still fold into reference
    const staleExpiredCloud: ResourceRow = {
      id: 'claude-cloud-expired',
      route: 'claude-code',
      kind: 'usage_credit',
      origin: 'auto',
      label: 'Claude 클라우드 전용 크레딧',
      unit: 'USD',
      amount: 230.8,
      status: 'stale',
      expires: now - 86400,
      expiry_known: true,
      active_account: true,
      effective: true,
    };
    const part2 = partitionResources([staleExpiredCloud, creditLater], now);
    expect(part2.primary.map((r) => r.id)).toEqual(['claude-credit']);
    expect(part2.reference.map((r) => r.id)).toEqual(['claude-cloud-expired']);

    // Ended subscription resource with non-zero balance must fold into reference and never trigger expiry alerts
    const endedReset: ResourceRow = {
      id: 'claude-ended-reset',
      route: 'claude-code:bbbbbbbbbbbb',
      kind: 'reset',
      origin: 'auto',
      label: 'Claude 초기화권',
      unit: 'count',
      amount: 1,
      status: 'ended',
      expires: now + 3600,
      expiry_known: true,
      active_account: true,
      effective: true,
    };
    expect(expiringResources([endedReset, codexReset], now, 86400).map((a) => a.resource.id)).toEqual(['codex-reset']);
    const partEnded = partitionResources([endedReset, creditLater], now);
    expect(partEnded.primary.map((r) => r.id)).toEqual(['claude-credit']);
    expect(partEnded.reference.map((r) => r.id)).toEqual(['claude-ended-reset']);
    expect(unitLabel('minor')).toBe('');
    expect(unitLabel('count')).toBe('회');
    expect(unitLabel('USD')).toBe('USD');

    const hint = antigravityStaleHint(
      [
        { name: 'antigravity-records', status: 'ok', checked: now - 60, detail: '' },
        { name: 'antigravity-tokens', status: 'ok', checked: now - 120, detail: '' },
      ],
      now - 1800
    );
    expect(hint).toContain('정상 수집 중');
    expect(hint).toContain('한도 값이 비어 있어');
  });

  it('handles seconds_to_reset, blocked_by object, KST date input, and hour labels', () => {
    const now = 1_760_000_000;
    const row: LimitRow = {
      route: 'claude-code',
      bucket: 'five_hour',
      remaining: 80,
      resets: now + 7200,
      checked: now - 60,
      status: 'fresh',
      seconds_to_reset: 7200,
      blocked_by: { bucket: 'seven_day', resets: now + 86400 * 2, seconds_to_reset: 86400 * 2 },
    };
    expect(secondsToResetOf(row, now)).toBe(7200);
    expect(blockedByText(row, now)).toContain('주간 소진으로 사용 불가');
    // 2026-11-29 01:00 KST is 2026-11-28 16:00 UTC -> must remain 2026-11-29 in KST!
    const kstMorningTs = Date.parse('2026-11-29T01:00:00+09:00') / 1000;
    expect(kstDateInput(kstMorningTs)).toBe('2026-11-29');
    expect(formatHours(0.5)).toBe('30분');
    expect(formatHours(2)).toBe('2시간');

    // resets=0.0 on unused 100% bucket must not show elapsed reset
    const unused3p5h: LimitRow = {
      route: 'antigravity',
      bucket: '3p-5h',
      remaining: 100,
      resets: 0,
      checked: now - 3600,
      status: 'stale',
      seconds_to_reset: null,
    };
    const unused3pWk: LimitRow = {
      route: 'antigravity',
      bucket: '3p-weekly',
      remaining: 100,
      resets: 0,
      checked: now - 3600,
      status: 'stale',
      seconds_to_reset: null,
    };
    const staleGemini5h: LimitRow = {
      route: 'antigravity',
      bucket: 'gemini-5h',
      remaining: 41.7,
      resets: now + 1440,
      checked: now - 3600,
      status: 'stale',
      seconds_to_reset: 1440,
    };
    const staleGeminiWk: LimitRow = {
      route: 'antigravity',
      bucket: 'gemini-weekly',
      remaining: 15.7,
      resets: now + 86400 * 4,
      checked: now - 3600,
      status: 'stale',
      seconds_to_reset: 86400 * 4,
    };
    expect(secondsToResetOf(unused3p5h, now)).toBeNull();
    expect(resetCountdownText(unused3p5h, now)).toBe('미사용 (사용 시 초기화 시작)');
    expect(shortResetText(unused3p5h, now)).toBe('미사용');
    // Stale fallback picks tightest stale row (15.7%), never 3p-5h (100%)
    expect(quotaObservation([unused3p5h, unused3pWk, staleGemini5h, staleGeminiWk])?.bucket).toBe('gemini-weekly');
    // Antigravity families group Gemini (5h -> weekly) then 3rd party (5h -> weekly)
    const fams = agyFamilies([unused3pWk, staleGeminiWk, unused3p5h, staleGemini5h]);
    expect(fams.map((f) => f.family)).toEqual(['Gemini', '3rd party']);
    expect(fams[0].rows.map((r) => r.bucket)).toEqual(['gemini-5h', 'gemini-weekly']);
    expect(fams[0].tightest?.bucket).toBe('gemini-weekly');
    expect(fams[1].rows.map((r) => r.bucket)).toEqual(['3p-5h', '3p-weekly']);

    // Blocked five_hour vs exhausted seven_day: picks seven_day & exposes blocked_by reset time
    const blocked5h: LimitRow = {
      route: 'claude-code:alt',
      bucket: 'five_hour',
      remaining: 100,
      resets: null,
      checked: now - 60,
      status: 'fresh',
      seconds_to_reset: null,
      blocked_by: { bucket: 'seven_day', resets: now + 23600, seconds_to_reset: 23600 },
    };
    const exhaustedWk: LimitRow = {
      route: 'claude-code:alt',
      bucket: 'seven_day',
      remaining: 0,
      resets: now + 23600,
      checked: now - 60,
      status: 'fresh',
      seconds_to_reset: 23600,
      blocked_by: null,
    };
    expect(secondsToResetOf(blocked5h, now)).toBeNull();
    expect(blockedByText(blocked5h, now)).toContain('후 해제');
    expect(resetCountdownText(blocked5h, now)).toBe('초기화 정보 미제공');
    expect(resetCountdownText({ ...unused3p5h, resets: null }, now)).toBe('초기화 정보 미제공');
    expect(shortResetText({ ...unused3p5h, route: 'codex', scope: { reset_unparsed: true } }, now)).toBe('초기화 시각 해석 실패');
    for (const status of ['stale', 'error', 'unavailable', 'ended']) {
      expect(availability([{ ...staleGemini5h, status }])).toBeNull();
    }
    expect(quotaObservation([{ ...staleGemini5h, status: 'error' }])).toBeNull();
    expect(agyFamilies([staleGemini5h, { ...unused3p5h, omitted_latest: true }]).map((g) => g.family)).toEqual(['Gemini']);
    expect(availability([blocked5h, exhaustedWk])?.bucket).toBe('seven_day');
  });

  it('formats multi-account Antigravity routes, sources, quotas, and palette slots', () => {
    const second = 'antigravity:a1b2c3d4e5f6';
    setAntigravityAccounts([
      { route: 'antigravity', label: '메인' },
      { route: second, label: '보조', homes: [{ kind: 'zerosub', name: 'antigravity-alt000000001' }] },
    ]);
    try {
      expect(multiAntigravity()).toBe(true);
      expect(familyOf(second)).toBe('antigravity');
      expect(serviceFull('antigravity')).toBe('Google / Antigravity · 메인');
      expect(serviceFull(second)).toBe('Google / Antigravity · 보조');
      expect(serviceShort(second)).toBe('Antigravity(보조)');
      expect(quotaLabel({ route: second, bucket: 'gemini-5h' })).toBe('Antigravity(보조) 5시간 Gemini');
      expect(sourceName('antigravity-zerosub:a1b2c3d4e5f6')).toBe('antigravity-zerosub · 보조');
      expect(sourceName('WSL Antigravity DB:a1b2c3d4e5f6')).toBe('WSL Antigravity DB · 보조');
      const unusedSecond: LimitRow = {
        route: second,
        bucket: '3p-5h',
        remaining: 100,
        resets: 0,
        checked: 1_760_000_000,
        status: 'fresh',
        seconds_to_reset: null,
      };
      expect(shortResetText(unusedSecond, 1_760_000_000)).toBe('미사용');
      const slots = groupSlots('account', ['antigravity', second]);
      expect(slots[second]).toBeDefined();
      expect(slots[second]).not.toBe(slots['antigravity']);
    } finally {
      setAntigravityAccounts([]);
    }
  });
});

describe('evenUse', () => {
  it('shows the passed share of the window and the used share of the quota', () => {
    const pace = evenUse({ elapsed_percent: 40.4, used_percent: 69.6 });
    expect(pace?.text).toBe('경과 40% · 사용 70%');
    expect(pace?.marker).toBeCloseTo(59.6);
    expect(pace?.title).toContain('예측이 아닙니다');
  });

  it('keeps the marker on the bar at both ends of a window', () => {
    expect(evenUse({ elapsed_percent: 0, used_percent: 3 })?.marker).toBe(100);
    expect(evenUse({ elapsed_percent: 100, used_percent: 100 })?.marker).toBe(0);
  });

  it('has nothing to show when the server gave no comparison', () => {
    expect(evenUse(null)).toBeNull();
    expect(evenUse(undefined)).toBeNull();
    expect(evenUse({ elapsed_percent: Number.NaN, used_percent: 10 })).toBeNull();
  });
});
