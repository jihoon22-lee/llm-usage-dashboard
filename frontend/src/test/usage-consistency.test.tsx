import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewId } from '../components/Header';
import { StackedBarChart } from '../components/charts/StackedBarChart';
import { useDashboardData } from '../hooks/useDashboardData';
import { defaultUsageQuery } from '../hooks/useUrlState';
import { api } from '../lib/api';
import { UsageSimulatorCard } from '../views/usage/UsageSimulatorCard';
import { perMillionOf, usageCsv } from '../views/usage/types';
import { makeLimits, makeOverview, makeProviderStatus, makeReports, makeSimulatorResponse, makeUsage } from './fixtures';

vi.mock('../lib/api', () => ({ api: vi.fn(), readMetaRefreshSeconds: () => 300 }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('Usage queries', () => {
  beforeEach(() => vi.resetAllMocks());

  it('keeps same-filter results during refresh and reports failure without changing observation time', async () => {
    const first = makeUsage();
    const later = deferred<unknown>();
    let reads = 0;
    vi.mocked(api).mockImplementation(async path => {
      if (path.startsWith('/api/limits')) return makeLimits();
      if (path.includes('sections=core')) return reads++ === 0 ? first : later.promise;
      throw new Error('unrequested detail');
    });
    const { result } = renderHook(() => useDashboardData('usage', defaultUsageQuery()));
    await waitFor(() => expect(result.current.state.usage).toBe(first));
    act(() => { void result.current.loadCurrentView(); });
    expect(result.current.state.usage).toBe(first);
    expect(result.current.state.usageLoading).toBe(true);
    await act(async () => later.reject(new Error('offline')));
    expect(result.current.state.usage).toBe(first);
    expect(result.current.state.usageError).toBe('offline');
    expect(result.current.state.failures).toEqual({});
    expect(vi.mocked(api).mock.calls.every(([url]) => !url.includes('/api/reports'))).toBe(true);
  });

  it('renders overview results while limits are pending and can retry just the failed quota', async () => {
    const first = makeOverview();
    const limits = deferred<unknown>();
    let count = 0;
    vi.mocked(api).mockImplementation(async path => {
      if (path.startsWith('/api/limits')) return count++ ? makeLimits() : limits.promise;
      if (path === '/api/overview') return first;
      throw new Error('unexpected');
    });
    const { result } = renderHook(() => useDashboardData('overview', defaultUsageQuery()));
    await waitFor(() => expect(result.current.state.overview).toBe(first));
    expect(result.current.state.limits).toBeNull();
    await act(async () => limits.reject(new Error('한도 오류')));
    expect(result.current.state.failures.limits).toBe('한도 오류');
    await act(async () => result.current.loadCurrentView('limits'));
    expect(result.current.state.failures).toEqual({});
    expect(result.current.state.limits).toBeTruthy();
    expect(vi.mocked(api).mock.calls.filter(([url]) => url === '/api/overview')).toHaveLength(1);
    expect(vi.mocked(api).mock.calls.filter(([url]) => url.startsWith('/api/limits')).map(([url]) => url))
      .toEqual(['/api/limits?summary=1', '/api/limits?summary=1']);
  });

  it('ignores late quota, overview, and report data after leaving those views', async () => {
    const firstLimits = deferred<unknown>();
    const firstOverview = deferred<unknown>();
    const firstStatus = deferred<unknown>();
    const oldReports = deferred<unknown>();
    const oldCalendar = deferred<unknown>();
    const nextLimits = makeLimits();
    const nextOverview = makeOverview();
    let limitsCalls = 0;
    let overviewCalls = 0;
    vi.mocked(api).mockImplementation(async path => {
      if (path === '/api/overview') return overviewCalls++ ? nextOverview : firstOverview.promise;
      if (path.startsWith('/api/limits')) return limitsCalls++ ? nextLimits : firstLimits.promise;
      if (path === '/api/reports') return oldReports.promise;
      if (path === '/api/collection') return firstStatus.promise;
      return oldCalendar.promise;
    });
    const query = defaultUsageQuery();
    const { result, rerender } = renderHook((view: ViewId) =>
      useDashboardData(view, query), { initialProps: 'overview' as ViewId });
    rerender('quota');
    rerender('reports');
    rerender('overview');
    await waitFor(() => expect(result.current.state.overview).toBe(nextOverview));
    await act(async () => {
      firstStatus.resolve({ provider_status: makeProviderStatus() });
      firstLimits.resolve({ ...makeLimits(), collected_at: 1 });
      firstOverview.resolve({ ...makeOverview(), generated: 1 });
      oldReports.resolve(makeReports());
      oldCalendar.resolve({ calendar: makeUsage().calendar });
    });
    expect(result.current.state.limits).toBe(nextLimits);
    expect(result.current.state.overview).toBe(nextOverview);
    expect(result.current.state.providerStatus).toBeNull();
    expect(result.current.state.reports).toBeNull();
    expect(result.current.state.reportCalendar).toBeNull();
    expect(result.current.state.loads).toBe(1);
  });

  it('keeps the quota view usable after status failures and disregards a stale bootstrap interval', async () => {
    const query = defaultUsageQuery();
    let attempt = 0;
    vi.mocked(api).mockImplementation(async path => {
      if (path.startsWith('/api/limits')) return makeLimits();
      if (path === '/api/bootstrap') return { refresh_seconds: 1 };
      if (++attempt === 1) return { provider_status: makeProviderStatus() };
      if (attempt === 2) throw new Error('status unavailable');
      return {};
    });
    const { result } = renderHook(() => useDashboardData('quota', query));
    await waitFor(() => expect(result.current.state.providerStatus).not.toBeNull());
    await act(async () => result.current.loadCurrentView());
    expect(result.current.state.providerStatus).toBeNull();
    await act(async () => {
      result.current.syncRefreshSeconds();
      await result.current.loadCurrentView();
    });
    expect(result.current.state).toMatchObject({ error: '', loads: 3, refreshSeconds: 300, providerStatus: null });
    expect(result.current.state.limits).not.toBeNull();
  });

  it('ignores a late failure after navigation and a POST that finishes after unmount', async () => {
    const previous = deferred<unknown>();
    const refresh = deferred<unknown>();
    vi.mocked(api).mockImplementation(async path => {
      if (path.startsWith('/api/limits')) return makeLimits();
      if (path === '/api/overview' || path === '/api/collection') return previous.promise;
      if (path === '/api/reports') return makeReports();
      if (path.startsWith('/api/usage')) return makeUsage();
      return refresh.promise;
    });
    const query = defaultUsageQuery();
    const { result, rerender, unmount } = renderHook((view: ViewId) =>
      useDashboardData(view, query), { initialProps: 'overview' as ViewId });
    rerender('quota');
    rerender('usage');
    await act(async () => previous.reject(new Error('late')));
    expect(result.current.state.error).toBe('');
    act(() => { void result.current.handleManualRefresh(); });
    const before = vi.mocked(api).mock.calls.length;
    unmount();
    await act(async () => refresh.resolve({ accepted: true, request_id: 10 }));
    expect(vi.mocked(api).mock.calls).toHaveLength(before);
    expect(vi.mocked(api).mock.calls.at(-1)?.[2]?.signal?.aborted).toBe(true);
  });

  it('keeps the new query loading when an aborted request finishes and ignores a late success', async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const third = deferred<unknown>();
    const pending = [first, second, third];
    vi.mocked(api).mockImplementation(async path => {
      if (path.startsWith('/api/limits')) return makeLimits();
      if (path === '/api/reports') return makeReports();
      return pending.shift()!.promise;
    });
    const q = defaultUsageQuery();
    const { result, rerender } = renderHook(query => useDashboardData('usage', query), { initialProps: q });
    rerender({ ...q, group: 'account', scope: 'route:codex' });
    await act(async () => first.reject(new Error('취소한 요청')));
    expect(result.current.state.usageLoading).toBe(true);
    expect(result.current.state.usageError).toBe('');
    rerender({ ...q, cumulative: true, compare: 'previous', period: 'custom' });
    await act(async () => third.resolve({ ...makeUsage(), period: 'custom' }));
    await act(async () => second.resolve(makeUsage()));
    expect(result.current.state.usageLoading).toBe(false);
    expect(result.current.state.usage?.period).toBe('custom');
    expect(vi.mocked(api).mock.calls.filter(([url]) => url.startsWith('/api/usage')).at(-1)?.[0])
      .toContain(`start=${q.start}&end=${q.end}&compare=previous&cumulative=1`);
  });

  it('keeps a usage error independent from missing reports and invalidates stale rows until retry', async () => {
    let attempt = 0;
    vi.mocked(api).mockImplementation(async path => {
      if (path.startsWith('/api/limits')) return makeLimits();
      if (path === '/api/reports') throw new Error('리포트 오류');
      if (++attempt === 2) throw new Error('기간 오류');
      return { ...makeUsage(), period: attempt > 3 ? '30d' : '7d' };
    });
    const q = defaultUsageQuery();
    const { result, rerender } = renderHook(query => useDashboardData('usage', query, 'efficiency'), { initialProps: q });
    await waitFor(() => expect(result.current.state.usage?.period).toBe('7d'));
    rerender({ ...q, period: '30d' });
    expect(result.current.state.usage).toBeNull();
    await waitFor(() => expect(result.current.state.usageError).toBe('기간 오류'));
    expect(result.current.state.failures.reports).toBe('리포트 오류');
    expect(result.current.state.error).toBe('');
    await act(async () => { await result.current.loadCurrentView(); });
    expect(result.current.state.usageError).toContain('조회 조건');
    expect(result.current.state.usage).toBeNull();
    await act(async () => { await result.current.loadCurrentView(); });
    expect(result.current.state.usageError).toBe('');
    expect(result.current.state.usage?.period).toBe('30d');
    expect(vi.mocked(api).mock.calls.some(([path]) => path === '/api/refresh')).toBe(false);
  });

  it('uses the displayed hour end, discards old rules, and distinguishes equal costs from unknown', async () => {
    const usage = { ...makeUsage(), period: '1h', end_exclusive: '2026-04-10T16:45:38+09:00' };
    const query = { ...defaultUsageQuery(), period: '1h' };
    const first = deferred<unknown>();
    const next = makeSimulatorResponse();
    next.simulated_vs_subscription.verdict = 'equal';
    vi.mocked(api).mockReturnValueOnce(first.promise).mockResolvedValue(next);
    render(<UsageSimulatorCard usage={usage} query={query} />);
    expect(vi.mocked(api).mock.calls[0][1]).toMatchObject({ as_of: Date.parse(usage.end_exclusive) / 1000 });
    fireEvent.click(screen.getByRole('button', { name: '대체 규칙 추가' }));
    expect(vi.mocked(api).mock.calls[0][2]?.signal?.aborted).toBe(true);
    await screen.findByText(/비용 동일/);
    await act(async () => first.resolve(makeSimulatorResponse()));
    expect(screen.getByText(/비용 동일/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('원본 모델'), { target: { value: 'test-model' } });
    expect(screen.queryByText(/비용 동일/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '시뮬레이션 실행' }));
    await screen.findByText(/비용 동일/);
  });

  it('calculates per-million rates only over priced tokens and exports confirmed zero separately', () => {
    const partial = { ...makeUsage().rows[0], total_tokens: 2_000_000, unpriced: 1_000_000, est_cost: 10 };
    const free = { ...partial, est_cost: 0, unpriced: 0 };
    const unknown = { ...partial, est_cost: null, model: 'a,"b"', unclassified_tokens: 2_000_000 };
    expect(perMillionOf(partial)).toBe(10);
    expect(perMillionOf(free)).toBe(0);
    expect(perMillionOf(unknown)).toBeNull();
    const lines = usageCsv([partial, free, unknown]).split('\n');
    expect(lines[1]).toContain('"10","10.00","1000000","3000000"');
    expect(lines[2]).toContain('"0","0.00","0","3000000"');
    expect(lines[3]).toContain('"a,""b"""');
    expect(lines[3]).toContain('"","","","","2000000","","","2000000"');
  });

  it('leaves gaps for unpriced costs and shows partial and free amounts on hover', () => {
    const row = { uncached_input: 5, cached_input: 0, output: 0, cache_creation: 0 };
    const series = [0, 5, 3].map((unpriced, i) => ({
      time: '2026-04-0' + (i + 1),
      values: { x: { ...row, cost: i === 2 ? 2 : 0, unpriced } },
    }));
    const { container } = render(<StackedBarChart
      series={series} compareSeries={series.map(point => ({ ...point, compared_time: point.time }))}
      labels={['x']} group="model" metric="cost" chartType="line" hiddenLabels={new Set()}
    />);
    const groups = container.querySelectorAll('svg g.cursor-pointer');
    for (const line of container.querySelectorAll('svg path')) {
      expect(line.getAttribute('d')?.match(/M/g)).toHaveLength(2);
    }
    fireEvent.mouseEnter(groups[0]);
    expect(screen.getByText(/합계 \$0/)).toBeInTheDocument();
    fireEvent.mouseEnter(groups[1]);
    expect(screen.getByText('합계 미산정 (5 토큰)')).toBeInTheDocument();
    expect(screen.getByText('비교 미산정 (5 토큰)')).toBeInTheDocument();
    fireEvent.mouseEnter(groups[2]);
    expect(screen.getByText(/합계 .*미산정 3 토큰/)).toBeInTheDocument();
  });
});
