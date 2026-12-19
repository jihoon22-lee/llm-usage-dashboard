import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  agyFamilies, blockedByText, bucketName, quotaLabel, quotaObservation, resetCountdownText,
  secondsToResetOf, shortResetText,
} from '../lib/format';
import type { LimitRow } from '../lib/types';
import { OverviewQuotaStrip } from '../views/overview/OverviewQuotaStrip';
import { WeeklyReportsSection } from '../views/reports/WeeklyReportsSection';
import { monthlyToMarkdown, weeklyToMarkdown } from '../views/reports/markdown';
import { makeReports } from './fixtures';

const now = 42_000;
const windowRow = (bucket: string, remaining: number | null, extra: Partial<LimitRow> = {}): LimitRow =>
  ({ bucket, route: 'antigravity', remaining, status: 'fresh', checked: now, resets: null, ...extra });

describe('Provider quota snapshots', () => {
  it('selects a real exhausted window before its dependents and excludes retired and model-only observations', () => {
    const root = windowRow('weekly', 0, { route: 'codex' });
    const blocked = windowRow('rolling', 77, { route: 'codex', blocked_by: 'weekly' });
    const model = windowRow('preview · 5h', 0, { route: 'codex' });
    expect(quotaObservation([model, blocked, root])).toBe(root);
    expect(quotaObservation([root, blocked])).toBe(root);
    expect(quotaObservation([model, { ...root, retired: true }, { ...root, previous_account: true }])).toBeNull();
    expect(blockedByText(blocked, now)).toBe('주간 소진으로 사용 불가');
    expect(blockedByText({ ...blocked, blocked_by: { bucket: 'weekly' } }, now)).toBe('주간 소진으로 사용 불가');
    expect(blockedByText({ ...blocked, blocked_by: { bucket: 'weekly', seconds_to_reset: 120 } }, now)).toContain('2분');
    expect(blockedByText({ ...blocked, blocked_by: { bucket: 'weekly', resets: now + 3600 } }, now)).toContain('1시간');
    const onOpenQuota = vi.fn();
    render(<OverviewQuotaStrip activeLimitRoutes={new Map([['codex', [blocked]]])}
      lowThreshold={15} now={now} onOpenQuota={onOpenQuota} />);
    const summary = screen.getByRole('button', { name: /사용 불가/ });
    expect(summary).not.toHaveTextContent('5시간 소진');
    expect(summary).toHaveTextContent('주간 소진');
    fireEvent.click(summary);
    expect(onOpenQuota).toHaveBeenCalledOnce();
  });

  it('preserves the distinction between inactive windows, unknown reset, and elapsed time', () => {
    const idle = windowRow('gemini-5h', 100, { resets: 0 });
    expect(resetCountdownText(idle, now)).toContain('미사용');
    expect(shortResetText(idle, now)).toBe('미사용');
    const malformed = { ...idle, scope: { reset_unparsed: true } };
    expect(shortResetText(malformed, now)).toContain('해석 실패');
    expect(resetCountdownText(malformed, now)).toContain('해석 실패');
    const missing = { ...idle, resets: null };
    expect(shortResetText(missing, now)).toContain('미제공');
    expect(resetCountdownText(missing, now)).toContain('미제공');
    const past = { ...idle, resets: now - 1, remaining: 0, seconds_to_reset: 3600 };
    expect(resetCountdownText(past, now)).toContain('재확인 대기');
    expect(shortResetText(past, now)).toContain('재확인 대기');
    expect(secondsToResetOf({ ...missing, seconds_left: 40 }, now)).toBe(40);
    expect(secondsToResetOf({ ...missing, seconds_left: 40, seconds_to_reset: 20 }, now)).toBe(20);
  });

  it.each([
    [10, 20, 'fresh', 'Gemini 10.0%', '3P 20.0%'],
    [100, 25, 'stale', 'Gemini 100.0%', '3P 25.0% (이전 값)'],
    [65, null, 'unavailable', 'Gemini 65.0%', '3P 미확인'],
  ] as const)('separates Gemini and third party availability, case %#', (main, third, status, firstLabel, secondLabel) => {
    const rows = [windowRow('gemini-weekly', 100), windowRow('gemini-5h', main),
      windowRow('3p-weekly', third, { status }), windowRow('gemini-5h-2', 0, { omitted_latest: true }),
      windowRow('another', 0, { scope: { role: 'model' } })];
    const groups = agyFamilies([...rows, windowRow('future', 15)]);
    expect(groups.map(g => g.shortName)).toEqual(['Gemini', '3P', '기타']);
    expect(groups[0].rows.map(r => r.bucket)).toEqual(['gemini-5h', 'gemini-weekly']);
    expect(groups[0].tightest?.remaining).toBe(main);
    render(<OverviewQuotaStrip activeLimitRoutes={new Map([['antigravity', rows]])}
      lowThreshold={15} now={now} onOpenQuota={vi.fn()} />);
    expect(screen.getByText(firstLabel)).toBeVisible();
    expect(screen.getByText(secondLabel)).toBeVisible();
  });

  it('distinguishes live, stale, and exhausted limits without assuming reset from the clock', () => {
    const active = new Map(['codex', 'claude-code', 'devin', 'opencode-go'].map((route, i) =>
      [route, [windowRow('daily', [0, 45, 90, 30][i], { route, checked: null, status: i === 3 ? 'stale' : 'fresh' })]]));
    render(<OverviewQuotaStrip activeLimitRoutes={active} lowThreshold={15} now={now} onOpenQuota={vi.fn()} />);
    expect(screen.getByText('이전 값')).toBeVisible();
    expect(screen.getByText('일간 소진')).toBeVisible();
    expect(screen.getByText('45.0%')).toHaveClass('text-[var(--mid)]');
    expect(screen.getByText('90.0%')).toHaveClass('text-[var(--text)]');
  });

  it('formats separate windows and unknown provider buckets without discarding identifying suffixes', () => {
    const row = windowRow('3p-pro-weekly-2', 15, { account_label: '보조' });
    expect(quotaLabel(row)).toContain('주간 3rd party pro 2');
    expect(bucketName(row)).toBe('3rd party pro 2');
    expect(bucketName({ ...row, bucket: 'seven_day_extra_usage' })).toBe('Extra Usage 주간');
    expect(bucketName({ ...row, bucket: 'new-window', display_name: '실험' })).toBe('실험');
    expect(quotaLabel({ route: 'new', bucket: 'new window' })).toBe('new window');
  });
});

describe('Report totals on screen and in copied Markdown', () => {
  it('keeps both account labels, a nonzero residual, trend and quota notes on older weekly records', () => {
    const reports = makeReports();
    const current = reports.this_week!;
    const previous = reports.reports[0];
    const accounts = [{ account: 'a', label: '개인', tokens: 800 }, { account: 'fixture-b', tokens: 200 }];
    const routes = [{ route: 'experimental', tokens: 1000, cost: 0 }];
    current.totals = undefined;
    current.accounts = accounts;
    current.routes = routes;
    current.prior = { mode: 'week', complete: true, running: true, uncached_input: 9_800_000,
      cached_input: 0, output: 0, cache_creation: 0 };
    Object.assign(previous, {
      totals: undefined, accounts, routes, facts: current.facts, change_pct: 0,
      residual: { tokens: 50, account_tokens: 1000, days: 4 },
      quota_use: [{ route: 'custom', bucket: 'daily', zero_hours: 0, streak: 3, exhausted: 2 }],
    });
    const onCopy = vi.fn();
    const { rerender } = render(<WeeklyReportsSection reports={reports} copiedKey={null} onCopy={onCopy} />);
    expect(screen.getByText(/지난주 같은 시점 대비/)).toBeVisible();
    expect(screen.getAllByText(/개인 800 · fixture-b 200/)).toHaveLength(2);
    expect(screen.getByText(/5%, 4일 기준/)).toBeVisible();
    expect(screen.getByText('8.2M')).toBeVisible();
    fireEvent.click(screen.getAllByRole('button', { name: 'MD 복사' })[0]);
    expect(onCopy).toHaveBeenCalledWith('week-' + previous.start, expect.stringContaining('8,200,000'));
    expect(onCopy.mock.calls[0][1]).toContain('experimental');
    expect(onCopy.mock.calls[0][1]).toContain('3주 연속');
    rerender(<WeeklyReportsSection reports={reports} copiedKey={'week-' + previous.start} onCopy={onCopy} />);
    expect(screen.getByText('복사됨')).toBeVisible();
  });

  it('omits missing sections and keeps explicit zero amounts separate from estimates without a price', () => {
    const report = { start: '2026-04-01', end: '2026-04-07', tokens: 1_000, requests: 1 };
    expect(weeklyToMarkdown(report)).not.toContain('적중률');
    expect(weeklyToMarkdown({ ...report, cost: 0 })).toContain('**$0**');
    expect(weeklyToMarkdown({ ...report, cost: null })).toContain('**—**');
    expect(weeklyToMarkdown({ ...report, cost: 1, totals: { cost: null } })).toContain('**—**');
    expect(weeklyToMarkdown({ start: report.start, end: report.end })).not.toContain('**0');
    const month = makeReports().months[0];
    const one = month.subscriptions![0];
    month.subscriptions = [{ ...one, label: '미산정', ratio: null }, { ...one, label: '', ratio: 0 }];
    month.partial = true;
    const text = monthlyToMarkdown(month);
    expect(text).toContain('진행 중');
    expect(text).toContain('미산정');
    expect(text).toContain('0.00×');
    expect(monthlyToMarkdown({ month: month.month })).not.toContain('구독별 효율');
  });
});
