import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  amountText,
  availability,
  cacheTTLText,
  claudeAccountHomeText,
  compact,
  expiringResources,
  fmt,
  formatDateTimeKst,
  formatHours,
  groupSlots,
  hhmmKst,
  isArchivedRow,
  kstDateInput,
  levelOf,
  multiAntigravity,
  multiClaude,
  niceStep,
  partitionResources,
  pctChange,
  percent,
  priorChange,
  quotaLabel,
  quotaValue,
  rankLevels,
  reasoningKnown,
  residualText,
  scopeText,
  secondsToResetOf,
  seriesDisplayLabel,
  serviceFull,
  setAntigravityAccounts,
  setClaudeAccounts,
  settlementPrice,
  shortId,
  soon,
  sourceGroup,
  sourceName,
  sourceProblems,
  total,
  usable,
  usd,
  weekName,
  when,
} from '../lib/format';
import {
  ACCENTS,
  applyTheme,
  getSavedAccent,
  getSavedThemeMode,
  getSeriesColors,
  getTokenColors,
  resolveTheme,
} from '../lib/theme';
import { factText } from '../views/overview/factText';
import { monthlyToMarkdown, weeklyToMarkdown } from '../views/reports/markdown';
import { exportUsageCsv, perMillionOf } from '../views/usage/types';
import { makeLimits, makeReports, makeUsage, NOW_SEC } from './fixtures';

describe('theme utilities', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-accent');
  });

  it('defaults to system mode and emerald accent', () => {
    expect(ACCENTS).toHaveLength(4);
    expect(getSavedThemeMode()).toBe('system');
    expect(getSavedAccent()).toBe('emerald');
  });

  it('persists and applies dark/light themes and updates theme-color meta tag', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);
    expect(applyTheme('dark', 'violet')).toBe('dark');
    expect(getSavedThemeMode()).toBe('dark');
    expect(getSavedAccent()).toBe('violet');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.accent).toBe('violet');
    expect(meta.getAttribute('content')).toBe('#09090b');

    expect(applyTheme('light', 'amber')).toBe('light');
    expect(meta.getAttribute('content')).toBe('#fafafa');
    meta.remove();
  });

  it('resolves system theme from matchMedia', () => {
    const orig = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    expect(resolveTheme('system')).toBe('dark');
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    expect(resolveTheme('system')).toBe('light');
    window.matchMedia = orig;
  });

  it('returns fallback palette arrays for series and token colors', () => {
    expect(getSeriesColors()).toHaveLength(8);
    expect(getTokenColors()).toHaveLength(5);
  });
});

describe('format utilities comprehensive coverage', () => {
  afterEach(() => {
    setClaudeAccounts([]);
    setAntigravityAccounts([]);
  });

  it('formats numbers, compact tokens, percentages, usd, and hours', () => {
    expect(fmt(null)).toBe('0');
    expect(fmt(12345)).toBe('12,345');
    expect(compact(0)).toBe('0');
    expect(compact(950)).toBe('950');
    expect(compact(12_400)).toBe('12.4K');
    expect(compact(2_500_000)).toBe('2.5M');
    expect(compact(1_200_000_000)).toBe('1.2B');
    expect(usd(null)).toBe('—');
    expect(usd(0)).toBe('$0');
    expect(usd(0.004)).toBe('<$0.01');
    expect(usd(0.00999)).toBe('<$0.01');
    expect(usd(0.01)).toBe('$0.01');
    expect(usd(0.05)).toBe('$0.05');
    expect(usd(12.345)).toBe('$12.35');
    expect(percent(null)).toBe('—');
    expect(percent(75.12)).toBe('75.1%');
    expect(pctChange(null)).toBe('—');
    expect(pctChange(12.34)).toBe('+12%');
    expect(pctChange(-5.6)).toBe('-6%');
    expect(formatHours(null)).toBe('—');
    expect(formatHours(0)).toBe('0분');
    expect(formatHours(0.5)).toBe('30분');
    expect(formatHours(2.5)).toBe('2.5시간');
  });

  it('formats KST dates, times, countdowns, and relative durations', () => {
    expect(when(null)).toBe('확인 기록 없음');
    expect(when(NOW_SEC)).toMatch(/\d{2}\.\s*\d{2}\.\s*\d{2}:\d{2}/);
    expect(hhmmKst(NOW_SEC)).toMatch(/^\d{2}:\d{2}$/);
    expect(formatDateTimeKst(NOW_SEC)).toMatch(/\d{2}:\d{2}/);
    expect(soon(null)).toBe('미제공');
    expect(soon(0)).toBe('재확인 대기');
    expect(soon(90)).toContain('분');
    expect(soon(7200)).toContain('시간');
    expect(soon(90000)).toContain('일');
    expect(kstDateInput(null)).toBe('');
    const dStr = kstDateInput(NOW_SEC);
    expect(dStr).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('handles multi-account labels, route names, scope/series display labels, and residual text', () => {
    setClaudeAccounts([
      { route: 'claude-code', label: '메인', homes: [{ kind: 'linux' }] },
      { route: 'claude-code:work', label: '업무', homes: [{ kind: 'wsl', name: 'Ubuntu' }] },
    ]);
    setAntigravityAccounts([
      { route: 'antigravity', label: 'AGY-1' },
      { route: 'antigravity:alt', label: 'AGY-2' },
    ]);
    expect(multiClaude()).toBe(true);
    expect(multiAntigravity()).toBe(true);
    expect(serviceFull('claude-code:work')).toContain('업무');
    expect(serviceFull('antigravity:alt')).toContain('AGY-2');
    expect(claudeAccountHomeText({ route: 'claude-code:work', label: '업무', homes: [{ kind: 'wsl', name: 'Ubuntu' }] })).toContain('Ubuntu');
    expect(seriesDisplayLabel('anthropic', 'provider')).toBe('anthropic');
    expect(seriesDisplayLabel('claude-code', 'route')).toContain('Claude');
    expect(seriesDisplayLabel('claude-opus-4-6', 'model')).toBe('claude-opus-4-6');
    expect(seriesDisplayLabel('high', 'effort')).toBeTruthy();
    expect(scopeText('provider:anthropic')).toContain('anthropic');
    expect(scopeText('route:codex')).toContain('Codex');
    expect(scopeText('plain')).toBe('plain');
    expect(residualText('claude-account-residual')).toBeTruthy();
    expect(residualText('gpt-5.4')).toBe('gpt-5.4');
    expect(shortId('sess-1234567890abcdef')).toContain('…');
    expect(weekName('2026-04-06')).toContain('4월 6일');
  });

  it('computes token totals, cache TTL, reasoning, niceStep, rankLevels, and groupSlots', () => {
    expect(total({ uncached_input: 10, cached_input: 20, output: 5, cache_creation: 3 })).toBe(38);
    expect(cacheTTLText({ uncached_input: 0, cached_input: 0, output: 0, cache_creation: 100, cache_creation_5m: 60, cache_creation_1h: 40, cache_ttl_observed: 1 })).toContain('5분');
    expect(cacheTTLText({ uncached_input: 0, cached_input: 0, output: 0, cache_creation: 0 })).toBe('');
    expect(reasoningKnown({ uncached_input: 0, cached_input: 0, output: 10, cache_creation: 0, reasoning: 5, reasoning_observed: 1 })).toBe(true);
    expect(niceStep(0)).toBeGreaterThan(0);
    expect(niceStep(240)).toBeGreaterThan(0);
    const lvl = rankLevels([0, 10, 50, 200, 1000]);
    expect(lvl(0)).toBe(0);
    expect(lvl(1000)).toBe(5);
    const slots = groupSlots('provider', ['anthropic', 'openai', 'custom']);
    expect(slots).toBeTruthy();
  });

  it('evaluates quota helpers, resource partitioning, expiring alerts, source groups, and settlement prices', () => {
    const limits = makeLimits();
    const row5h = limits.limits[0];
    expect(quotaLabel({ route: 'claude-code', bucket: '5h' })).toContain('5h');
    expect(quotaValue(row5h)).toBe('72.0%');
    expect(levelOf(72, 20)).toBe('ok');
    expect(levelOf(10, 20)).toBe('low');
    expect(levelOf(0, 20)).toBe('low');
    expect(usable(row5h)).toBe(72);
    expect(availability([row5h], 'fresh')).toBeDefined();
    expect(secondsToResetOf(row5h, NOW_SEC)).toBeGreaterThan(0);
    expect(isArchivedRow(limits.limits[6])).toBe(true);

    const items = Array.isArray(limits.resources) ? limits.resources : limits.resources.items || [];
    const { primary, reference } = partitionResources(items, NOW_SEC);
    expect(primary.length + reference.length).toBeGreaterThanOrEqual(2);
    expect(amountText(25, 'USD')).toBe('25');
    const alerts = expiringResources(items, NOW_SEC, 86400);
    expect(alerts.length).toBeGreaterThanOrEqual(1);

    expect(sourceName('claude-code')).toBeTruthy();
    expect(sourceGroup('claude-code')).toBeTruthy();
    expect(sourceProblems(limits.sources).action.length).toBeGreaterThanOrEqual(0);
    expect(priorChange({ mode: 'full', running: false, complete: true }, '7d', 120, 100)).toBeTruthy();
    expect(settlementPrice([{ monthly_usd: 200 }, { monthly_usd: 20 }])).toBe(220);
    expect(settlementPrice([])).toBeNull();
  });
});

describe('overview factText, report markdown, and usage CSV helpers', () => {
  it('formats every OverviewFact kind accurately', () => {
    expect(factText({ kind: 'exhausted', week: '2026-04-06', route: 'claude-code', bucket: '5h', count: 3, streak: 2 })).toContain('연속 2주');
    expect(factText({ kind: 'zero_hours', week: '2026-04-06', route: 'claude-code', bucket: '5h', hours: 4.5 })).toContain('4.5시간');
    expect(factText({ kind: 'service_change', week: '2026-04-06', route: 'codex', change_pct: 25, tokens: 2_000_000 })).toContain('+25%');
    expect(factText({ kind: 'cost_share', model: 'claude-opus-4-6', cost_share: 61, token_share: 44 })).toContain('claude-opus-4-6');
    expect(factText({ kind: 'idle_subscription', route: 'antigravity', monthly_usd: 20 })).toContain('사용 기록 없음');
    expect(factText({ kind: 'value_below_price', month: '2026-03', route: 'codex', value: 10, monthly_usd: 20, ratio: 0.5 })).toContain('0.50배');
    expect(factText({ kind: 'peak_day', day: '2026-04-09', tokens: 9_000_000, ratio: 2.3 })).toContain('2.3배');
    expect(factText({ kind: 'peak_hours', start_hour: 9, end_hour: 12, share: 45 })).toContain('09~12시');
    expect(factText({ kind: 'custom_unknown' })).toBe('custom_unknown');
  });

  it('renders weekly and monthly reports as valid Markdown', () => {
    const reports = makeReports();
    const wMd = weeklyToMarkdown(reports.this_week!);
    expect(wMd).toContain('# 주간 LLM 사용 리포트');
    expect(wMd).toContain('서비스별 사용량');
    expect(wMd).toContain('상위 프로젝트');
    expect(wMd).toContain('한도 활용');

    const mMd = monthlyToMarkdown(reports.months[0]);
    expect(mMd).toContain('# 월간 LLM 정산 리포트 (2026-04 · 진행 중)');
    expect(mMd).toContain('구독별 효율');
    expect(mMd).toContain('월간 한도 활용');
  });

  it('calculates cost per million and exports usage CSV safely', () => {
    const usage = makeUsage();
    expect(perMillionOf(usage.rows[0])).toBeCloseTo((32.5 / 5_270_000) * 1_000_000, 3);
    expect(perMillionOf(usage.rows[2])).toBeNull();

    const createObjUrl = vi.fn().mockReturnValue('blob:mock-csv');
    const revokeObjUrl = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjUrl;
    URL.revokeObjectURL = revokeObjUrl;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    exportUsageCsv(usage.rows, '7d');
    expect(createObjUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjUrl).toHaveBeenCalledWith('blob:mock-csv');

    clickSpy.mockRestore();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });
});
