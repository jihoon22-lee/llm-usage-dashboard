import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { defaultUsageQuery } from '../hooks/useUrlState';
import { fmt } from '../lib/format';
import { UsageProjectsTab } from '../views/usage/UsageProjectsTab';
import { UsageTrendTab } from '../views/usage/UsageTrendTab';
import { makeUsage } from './fixtures';

function sortTable(table: HTMLElement, column: string, first: string) {
  fireEvent.click(within(table).getByRole('button', { name: column }));
  expect(within(table).getAllByRole('row')[1]).toHaveTextContent(first);
}

describe('Usage projects and sessions', () => {
  function renderProjects() {
    const usage = makeUsage();
    const project = usage.projects[0];
    const session = usage.sessions[0];
    usage.projects = [
      { ...project, project: 'alpha', sessions: 2, requests: 12, total_tokens: 80, cost: 0 },
      { ...project, project: 'beta', sessions: 0, requests: 0, total_tokens: 50, cost: null },
      { ...project, project: 'gamma', sessions: 1, requests: 9, total_tokens: 100, cost: 2 },
    ];
    usage.sessions = [
      { ...session, session: 's1', project: 'alpha', requests: 12, total_tokens: 80, cost: 0, last_ts: 100 },
      { ...session, session: 's2', project: null, kind: null, route: 'custom', requests: 0, total_tokens: 50, cost: null, last_ts: 0 },
      { ...session, session: 's3', project: 'gamma', kind: 'worker', requests: 9, total_tokens: 100, cost: 2, last_ts: 90 },
    ];
    usage.sessions_total = 3;
    const onOpenProject = vi.fn();
    const onOpenSession = vi.fn();
    render(<UsageProjectsTab usage={usage} numText={fmt} onOpenProject={onOpenProject} onOpenSession={onOpenSession} />);
    const [projects, sessions] = screen.getAllByRole('table');
    return { projects, sessions, onOpenProject, onOpenSession, usage };
  }

  it('sorts each grid independently and separates free usage from unknown amounts', () => {
    const { projects, sessions, usage } = renderProjects();
    for (const [name, first] of [
      ['토큰', 'beta'], ['토큰', 'gamma'], ['요청', 'alpha'], ['세션', 'alpha'],
      ['프로젝트', 'gamma'], ['프로젝트', 'alpha'], ['비용', 'gamma'], ['비용', 'beta'],
    ]) sortTable(projects, name, first);
    expect(within(projects).getAllByRole('row')[2]).toHaveTextContent('alpha');
    for (const [name, first] of [
      ['토큰', 's2'], ['토큰', 's3'], ['요청', 's1'], ['최근 시각', 's1'],
      ['비용', 's3'], ['비용', 's2'],
    ]) sortTable(sessions, name, first);
    expect(within(sessions).getAllByRole('row')[2]).toHaveTextContent('s1');
    expect(usage.sessions.map(row => row.session)).toEqual(['s1', 's2', 's3']);
    expect(usage.projects.map(row => row.project)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('searches full IDs, projects, and known or unlisted services without losing the correct drilldown', () => {
    const { projects, sessions, onOpenProject, onOpenSession } = renderProjects();
    fireEvent.change(screen.getByLabelText('프로젝트 검색'), { target: { value: ' BeTa ' } });
    expect(within(projects).getAllByRole('row')).toHaveLength(2);
    fireEvent.click(within(projects).getByRole('button', { name: 'beta' }));
    expect(onOpenProject).toHaveBeenCalledWith('beta');
    for (const [value, expected] of [['CUSTOM', 's2'], ['  ALPHA ', 's1'], ['s3', 's3']]) {
      fireEvent.change(screen.getByLabelText('세션 검색'), { target: { value } });
      expect(within(sessions).getAllByRole('row')).toHaveLength(2);
      fireEvent.click(within(sessions).getByRole('button', { name: expected }));
      expect(onOpenSession).toHaveBeenLastCalledWith(expected);
    }
    fireEvent.change(screen.getByLabelText('세션 검색'), { target: { value: 'claude' } });
    expect(within(sessions).getAllByRole('row')).toHaveLength(3);
    expect(within(sessions).queryByText('미분류')).toBeNull();
    expect(within(sessions).getByText('worker')).toBeVisible();
  });
});

describe('Model trend details', () => {
  it('keeps unclassified parts unknown, sorts free and missing prices, and preserves model names with colons', () => {
    const usage = makeUsage();
    const first = usage.rows[0];
    usage.rows = [
      { ...first, model: 'alpha:local', requests: 2, total_tokens: 100, est_cost: 0, advisor_calls: 0 },
      { ...first, model: '/unknown', route: 'custom', requests: 0, total_tokens: 90, unclassified_tokens: 90, est_cost: null },
      { ...first, model: 'beta', requests: 10, total_tokens: 150, est_cost: 1.8 },
    ];
    usage.totals.recorded_tokens = 250;
    usage.evidence.recorded_tokens = 250;
    usage.reconciliation = { overlapping_intervals: [{ tokens: 75 }], origin_tokens: { custom_origin: 250 } };
    usage.compare!.unallocated_tokens = 25;
    usage.cost.by_type = { custom_fee: 1.8 };
    const onChangeQuery = vi.fn();
    render(<UsageTrendTab usage={usage} query={{ ...defaultUsageQuery(), cumulative: true }}
      numText={fmt} onChangeQuery={onChangeQuery} />);
    const table = screen.getByRole('table');
    expect(within(table).getAllByText('미제공')).toHaveLength(4);
    expect(screen.getByText(/상세 기록 기준/)).toBeVisible();
    expect(screen.getByText(/경계에 걸친 보완 기록 1건/)).toBeVisible();
    expect(screen.getByText('비교 기간 차트 미배분 25 토큰')).toBeVisible();
    expect(screen.getByText('custom_origin')).toBeVisible();
    expect(screen.getByText('custom_fee')).toBeVisible();
    for (const [key, first] of [
      ['요청', 'beta'], ['요청', '/unknown'], ['요청', 'beta'], ['서비스 / 모델', 'beta'],
      ['비용', 'beta'], ['비용', '/unknown'], ['1M당 비용', 'beta'], ['1M당 비용', '/unknown'],
    ]) sortTable(table, key, first);
    fireEvent.click(screen.getByRole('button', { name: '/unknown' }));
    expect(onChangeQuery).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'alpha:local' }));
    expect(onChangeQuery).toHaveBeenCalledWith({ scope: 'model:alpha:local' });
  });

  it('drills into a day, allows toggling the legend back and stops at the hourly view', () => {
    const usage = makeUsage();
    usage.prior = null;
    usage.compare = null;
    usage.cost.by_type = null;
    usage.cost.coverage = null;
    usage.reconciliation = undefined;
    usage.totals.requests = 0;
    const onChangeQuery = vi.fn();
    const props = { usage, query: { ...defaultUsageQuery(), group: 'model' }, numText: fmt, onChangeQuery };
    const { container, rerender } = render(<UsageTrendTab {...props} />);
    expect(screen.getByText(/요청당 평균 —/)).toBeVisible();
    expect(screen.getByText('단가 미산정')).toBeVisible();
    const legend = screen.getByRole('button', { name: 'anthropic' });
    fireEvent.click(legend);
    expect(legend).toHaveClass('line-through');
    fireEvent.click(legend);
    expect(legend).not.toHaveClass('line-through');
    const point = () => container.querySelectorAll('svg g.cursor-pointer')[0];
    fireEvent.click(point());
    expect(onChangeQuery).toHaveBeenCalledWith({ period: 'custom', start: '2026-04-08', end: '2026-04-08', granularity: 'hour' });
    rerender(<UsageTrendTab {...props} usage={{ ...usage, granularity: 'hour' }} />);
    fireEvent.click(point());
    expect(onChangeQuery).toHaveBeenCalledOnce();
  });
});
