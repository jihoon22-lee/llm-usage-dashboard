import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DonutChart, RankingBars } from '../components/charts/DistributionCharts';
import { CalendarHeatmap, WeekHourHeatmap } from '../components/charts/HeatmapCharts';
import { QuotaHistoryCharts } from '../components/charts/QuotaHistoryCharts';
import { MiniSparkline, QuotaRing } from '../components/charts/QuotaRing';
import { RecentServicesChart } from '../components/charts/RecentServicesChart';
import { StackedBarChart } from '../components/charts/StackedBarChart';
import { CacheTrendChart, MonthlyEfficiencyChart, WeeklyTrendChart } from '../components/charts/TrendCharts';
import { makeLimits, makeOverview, makeUsage } from './fixtures';

describe('QuotaRing & MiniSparkline', () => {
  it('renders SVG ring strokes for normal, stale, and null LimitRow states', () => {
    const row = makeLimits().limits[0];
    const { container, rerender } = render(<QuotaRing row={row} low={20} />);
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.querySelectorAll('circle').length).toBe(2);

    rerender(<QuotaRing row={{ ...row, remaining: 0, status: 'stale' }} low={20} />);
    expect(container.querySelector('svg.quota-ring-stale')).not.toBeNull();

    rerender(<QuotaRing row={null} />);
    expect(container.querySelectorAll('circle')).toHaveLength(1);
  });

  it('renders MiniSparkline SVG and returns null for empty points', () => {
    const { container, rerender } = render(<MiniSparkline points={[10, 30, 20, 50]} label="추이" />);
    expect(container.querySelector('svg')).not.toBeNull();

    rerender(<MiniSparkline points={[]} label="빈 추이" />);
    expect(container.querySelector('svg')).toBeNull();
  });
});

describe('StackedBarChart', () => {
  it('renders bar mode with compare overlay, handles hover, legend toggle, and click', () => {
    const usage = makeUsage();
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const { container } = render(
      <StackedBarChart
        series={usage.series}
        compareSeries={usage.compare?.series}
        compareLabel={usage.compare?.label}
        labels={usage.labels}
        group="provider"
        granularity="day"
        metric="tokens"
        chartType="bar"
        hiddenLabels={new Set()}
        onToggleLabel={onToggle}
        onSelectTime={onSelect}
      />
    );
    expect(container.querySelector('svg')).not.toBeNull();
    const groups = container.querySelectorAll('svg g.cursor-pointer');
    expect(groups.length).toBeGreaterThan(0);
    fireEvent.mouseEnter(groups[0]);
    fireEvent.click(groups[0]);
    expect(onSelect).toHaveBeenCalledWith(usage.series[0].time);
    fireEvent.mouseLeave(container.querySelector('svg')!);

    const legendBtn = screen.getByRole('button', { name: /anthropic/i });
    fireEvent.click(legendBtn);
    expect(onToggle).toHaveBeenCalledWith('anthropic');
  });

  it('renders line mode with cost and requests metrics and empty state', () => {
    const usage = makeUsage();
    const { container, rerender } = render(
      <StackedBarChart
        series={usage.series}
        labels={usage.labels}
        group="provider"
        granularity="hour"
        metric="cost"
        chartType="line"
        hiddenLabels={new Set(['openai'])}
      />
    );
    expect(container.querySelectorAll('path').length).toBeGreaterThan(0);

    rerender(
      <StackedBarChart
        series={usage.series}
        labels={usage.labels}
        group="provider"
        granularity="week"
        metric="requests"
        chartType="bar"
        hiddenLabels={new Set()}
      />
    );
    expect(container.querySelector('svg')).not.toBeNull();
  });
});

describe('DistributionCharts (DonutChart & RankingBars)', () => {
  it('renders DonutChart with breakdown and empty message', () => {
    const usage = makeUsage();
    const { rerender } = render(<DonutChart totals={usage.totals} />);
    expect(screen.getByText('일반 입력')).toBeInTheDocument();
    expect(screen.getByText('캐시 읽기')).toBeInTheDocument();

    rerender(<DonutChart totals={{ uncached_input: 0, cached_input: 0, output: 0, cache_creation: 0 }} />);
    expect(screen.getByText(/표시할 토큰이 없습니다/)).toBeInTheDocument();
  });

  it('renders RankingBars with selectable buttons and empty state', () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <RankingBars
        items={[
          { key: 'm1', label: 'claude-opus-4-6', value: 20_000_000, sub: '$180.00' },
          { key: 'm2', label: 'gpt-5.4', value: 15_000_000 },
        ]}
        onSelect={onSelect}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'claude-opus-4-6' }));
    expect(onSelect).toHaveBeenCalledWith('m1');

    rerender(<RankingBars items={[]} />);
    expect(screen.getByText(/기록된 항목이 없습니다/)).toBeInTheDocument();
  });
});

describe('HeatmapCharts & QuotaHistoryCharts & RecentServicesChart', () => {
  it('renders CalendarHeatmap and WeekHourHeatmap including empty states', () => {
    const usage = makeUsage();
    const { container, rerender } = render(<CalendarHeatmap days={usage.calendar || []} />);
    expect(container.querySelector('svg[aria-label="최근 26주 활동 달력"]')).not.toBeNull();

    rerender(<CalendarHeatmap days={[]} />);
    expect(screen.getByText(/표시할 일별 기록이 없습니다/)).toBeInTheDocument();

    const { container: whContainer } = render(<WeekHourHeatmap cells={usage.heatmap} />);
    expect(whContainer.querySelector('svg')).not.toBeNull();
  });

  it('renders QuotaHistoryCharts with line and hourly decreases and empty fallback', () => {
    const limit = makeLimits().limits[0];
    const { container, rerender } = render(
      <QuotaHistoryCharts history={limit.history || []} decreases={limit.decreases || []} />
    );
    expect(container.querySelectorAll('svg').length).toBe(2);

    rerender(<QuotaHistoryCharts history={[]} decreases={[]} />);
    expect(screen.getByText(/표시할 한도 관측이 없습니다/)).toBeInTheDocument();
  });

  it('renders RecentServicesChart with hover and route selection', () => {
    const ov = makeOverview();
    const onSelectRoute = vi.fn();
    const { container, rerender } = render(
      <RecentServicesChart days={ov.recent.days} services={ov.recent.services} onSelectRoute={onSelectRoute} />
    );
    const groups = container.querySelectorAll('svg g.cursor-pointer');
    fireEvent.mouseEnter(groups[0]);
    fireEvent.mouseLeave(container.querySelector('svg')!);
    fireEvent.click(screen.getByRole('button', { name: /Claude Code/ }));
    expect(onSelectRoute).toHaveBeenCalledWith('claude-code');

    rerender(<RecentServicesChart days={[]} services={[]} />);
    expect(screen.getByText(/최근 30일 서비스별 기록이 없습니다/)).toBeInTheDocument();
  });
});

describe('TrendCharts (CacheTrendChart, WeeklyTrendChart, MonthlyEfficiencyChart)', () => {
  it('renders CacheTrendChart with hover and handles sparse input', () => {
    const series = [
      { time: '2026-04-08', label: '04-08', rate: 71.0 },
      { time: '2026-04-09', label: '04-09', rate: 75.5 },
      { time: '2026-04-10', label: '04-10', rate: null },
    ];
    const { container, rerender } = render(<CacheTrendChart series={series} />);
    const hitAreas = container.querySelectorAll('svg g.cursor-pointer');
    fireEvent.mouseEnter(hitAreas[0]);
    expect(screen.getByText(/캐시 적중률 71\.0%/)).toBeInTheDocument();
    fireEvent.mouseLeave(container.querySelector('svg')!);

    rerender(<CacheTrendChart series={[{ time: '2026-04-08', label: '04-08', rate: 70 }]} />);
    expect(screen.getByText(/충분한 기록이 없습니다/)).toBeInTheDocument();
  });

  it('renders WeeklyTrendChart and MonthlyEfficiencyChart with hover interactions', () => {
    const { container: wCont } = render(
      <WeeklyTrendChart
        items={[
          { label: 'W15', tokens: 9_800_000, cost: 64.2, current: true },
          { label: 'W14', tokens: 8_200_000, cost: 55.0 },
        ]}
      />
    );
    const wGroups = wCont.querySelectorAll('svg g.cursor-pointer');
    fireEvent.mouseEnter(wGroups[0]);
    expect(wCont.textContent).toContain('W14');

    const { container: mCont } = render(
      <MonthlyEfficiencyChart
        items={[
          { month: '2026-04', price: 220, value: 264, ratio: 1.2, partial: true },
          { month: '2026-03', price: 220, value: 660, ratio: 3.0, partial: false },
        ]}
      />
    );
    expect(mCont.textContent).toContain('2026-03');
    expect(mCont.textContent).toContain('3.00×');
  });
});
