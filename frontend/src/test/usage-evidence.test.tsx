import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { fmt } from '../lib/format';
import { defaultUsageQuery } from '../hooks/useUrlState';
import { UsageSummary } from '../views/usage/UsageSummary';
import { makeUsage, NOW_SEC } from './fixtures';

function sample() {
  const usage = makeUsage();
  usage.sources.push({ name: '원본 대조', status: 'partial', checked: NOW_SEC, detail: 'PRIVATE-SOURCE-DETAIL' });
  usage.evidence = {
    recorded_tokens: 100, cached_input: 25, cache_denominator: 50,
    unpriced_records: { hidden: 10, unknown_model: 8, missing_rate: 6, no_public_price: 4 },
  };
  usage.totals = {
    uncached_input: 15, cached_input: 35, output: 50, cache_creation: 10,
    requests: 4, total_tokens: 150, supplemental_tokens: 50, recorded_tokens: 100, unpriced: 78,
  };
  usage.cost = { ...usage.cost, coverage: 48, period: 0, cache_savings: 0, cache_estimated_tokens: 5 };
  usage.insights.cache.rate = 50;
  usage.reconciliation = {
    supplemental_tokens: 50, residual_tokens: 40, unallocated_tokens: 30,
    unallocated_intervals: [{ tokens: 30 }], overlapping_intervals: [{ tokens: 999 }],
    conflicts: [{ reason: 'counter_decreased' }, { reason: 'records_exceed_aggregate' }],
  };
  usage.series = [55, 65].map((n, i) => ({
    time: '2026-04-0' + (i + 1),
    values: { group: { uncached_input: n, cached_input: 0, output: 0, cache_creation: 0 } },
  }));
  return usage;
}

function show(usage = sample(), cumulative = false) {
  const onOpenPricingSettings = vi.fn();
  const onOpenDiagnostics = vi.fn();
  const props = { usage, query: { ...defaultUsageQuery(), cumulative }, numText: fmt, onOpenPricingSettings, onOpenDiagnostics };
  const view = render(<UsageSummary {...props} />);
  const open = (name: string | RegExp) => {
    const button = screen.getByRole('button', { name });
    fireEvent.click(button);
    const panel = screen.getByRole('region', { name: '데이터 근거' });
    expect(button).toHaveAttribute('aria-controls', panel.id);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    return panel;
  };
  return { ...view, ...props, open };
}

describe('Usage evidence', () => {
  it('explains chart and price exclusions once without exposing any original identifiers or private diagnostics', () => {
    const { open, onOpenDiagnostics, onOpenPricingSettings } = show();
    expect(screen.queryByRole('region')).toBeNull();
    const panel = open('데이터 근거 확인');
    expect(panel).toHaveTextContent('상세 기록 100 + 제공사 보완 50 = 150 토큰');
    expect(panel).toHaveTextContent('전체 구간 합계120');
    expect(panel).toHaveTextContent('차트 미배분30');
    expect(panel).toHaveTextContent('단가 적용72');
    expect(panel).toHaveTextContent('미산정 합계78');
    expect(panel).toHaveTextContent('단가 미등록 6 · 단가 숨김 10 · 모델 미확인 8 · 공개 단가 없음 4');
    expect(panel).toHaveTextContent('기간 경계를 넘는 보완 기록 1건');
    expect(panel).toHaveTextContent('원본 집계 충돌 2건 · 상세 기록 초과 1건 · 누계 감소 1건');
    expect(panel).toHaveTextContent('일부만 확인');
    expect(panel).not.toHaveTextContent('PRIVATE-SOURCE-DETAIL');
    expect(panel).not.toHaveTextContent('sess-abcdef');
    expect(within(panel).queryByRole('alert')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: '진단 열기' }));
    fireEvent.click(within(panel).getByRole('button', { name: '모델 단가 보기' }));
    expect(onOpenDiagnostics).toHaveBeenCalledOnce();
    expect(onOpenPricingSettings).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '데이터 근거 접기' }));
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('respects cumulative mode and switches focus between each of the four visible numbers', () => {
    const usage = sample();
    usage.series[1].values.group.total_tokens = 120;
    const { open } = show(usage, true);
    const panel = open(/기간 총 토큰/);
    expect(panel).toHaveTextContent('마지막 누계120');
    expect(within(panel).queryByRole('alert')).toBeNull();
    expect(open(/요청 수/)).toHaveTextContent('상세 기록 100 토큰 ÷ 고유 요청 4건 ≈ 요청당 25 토큰');
    expect(open(/캐시 절감/)).toHaveTextContent('캐시 읽기 25 ÷ 전체 입력 50 = 50.0%');
    expect(open(/정가 환산 비용/)).toHaveTextContent('정가 환산액은 $0');
    fireEvent.keyDown(within(panel).getByRole('button', { name: '진단 열기' }), { key: 'Escape' });
    expect(screen.getByRole('button', { name: /정가 환산 비용/ })).toHaveFocus();
    expect(screen.queryByRole('region')).toBeNull();
  });

  it.each([
    ['stale', '오래된 결과'], ['error', '오류'], ['ok', '확인 가능한 원본과 일치'],
    ['unavailable', '결과 미확인'], ['future-state', '결과 미확인'],
  ])('shows the scope and status of the last ledger check, case %#', (status, label) => {
    const usage = sample();
    usage.sources.at(-1)!.status = status;
    const panel = show(usage).open('데이터 근거 확인');
    expect(panel).toHaveTextContent('마지막 전체 이력 대조');
    expect(panel).toHaveTextContent('KST · ' + label);
  });

  it('never invents a current check or calculated average for an empty period', () => {
    const usage = makeUsage();
    usage.reconciliation = undefined;
    usage.evidence = { recorded_tokens: 0, cached_input: 0, cache_denominator: 0,
      unpriced_records: { hidden: 0, unknown_model: 0, missing_rate: 0, no_public_price: 0 } };
    usage.totals = { uncached_input: 0, cached_input: 0, output: 0, cache_creation: 0, requests: 0, unpriced: 0 };
    usage.cost = { ...usage.cost, coverage: null, period: null, cache_estimated_tokens: 0 };
    usage.series = [];
    const { open } = show(usage);
    expect(open(/캐시 절감/)).toHaveTextContent('입력 기록이 없어');
    expect(open(/요청 수/)).toHaveTextContent('기록된 요청이 없어');
    const panel = open(/정가 환산/);
    expect(panel).toHaveTextContent('비용을 산정하지 않았습니다');
    expect(panel).toHaveTextContent('시각 미확인 · 결과 미확인');
    expect(within(panel).queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /정가 환산/ }));
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('flags inconsistent snapshots instead of hiding the difference and handles older offline copies', () => {
    const usage = sample();
    usage.totals.total_tokens = 151;
    usage.totals.unpriced = 77;
    const view = show(usage);
    const panel = view.open('데이터 근거 확인');
    expect(within(panel).getAllByRole('alert')).toHaveLength(3);
    expect(panel).toHaveTextContent('1 토큰 차이');
    Reflect.deleteProperty(usage, 'evidence');
    view.rerender(<UsageSummary usage={usage} query={view.query} numText={fmt} />);
    expect(panel).toHaveTextContent('상세 계산 근거가 없습니다');
    expect(within(panel).queryByText('미산정 합계')).toBeNull();
  });
});
