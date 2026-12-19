import { useMemo, useState } from 'react';
import { ArrowDownUp } from 'lucide-react';
import { DonutChart, RankingBars } from '../../components/charts/DistributionCharts';
import { StackedBarChart } from '../../components/charts/StackedBarChart';
import {
  cacheTTLText,
  compact,
  fmt,
  ORIGIN_LABELS,
  percent,
  priorChange,
  reasoningKnown,
  residualText,
  ROUTE_NAMES,
  total,
  usd,
} from '../../lib/format';
import type { UsageResponse, UsageRow } from '../../lib/types';
import { perMillionOf, type UsageQueryState } from './types';

const COST_TYPE_LABELS: Record<string, string> = {
  uncached_input: '일반 입력',
  cached_input: '캐시 읽기',
  output: '출력',
  cache_creation: '캐시 생성',
};

type SortKey = 'model' | 'requests' | 'uncached_input' | 'cached_input' | 'output' | 'total' | 'est_cost' | 'per_m';

export function UsageTrendTab({
  usage,
  query,
  numText,
  onChangeQuery,
}: {
  usage: UsageResponse;
  query: UsageQueryState;
  numText: (v: number | null | undefined) => string;
  onChangeQuery: (patch: Partial<UsageQueryState>) => void;
}) {
  const [metric, setMetric] = useState<'tokens' | 'cost' | 'requests'>('tokens');
  const [chartType, setChartType] = useState<'bar' | 'line'>('bar');
  const [hiddenLabels, setHiddenLabels] = useState<Set<string>>(new Set());
  const [sortKey, setSortKey] = useState<SortKey>('total');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const toggleLabel = (label: string) => {
    setHiddenLabels((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const sortedRows = useMemo(() => {
    const rows = [...(usage.rows || [])];
    const dir = sortDir === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      if (sortKey === 'model') return a.model.localeCompare(b.model) * dir;
      if (sortKey === 'total') return (total(a) - total(b)) * dir;
      if (sortKey === 'est_cost') return ((a.est_cost ?? -1) - (b.est_cost ?? -1)) * dir;
      if (sortKey === 'per_m') return ((perMillionOf(a) ?? -1) - (perMillionOf(b) ?? -1)) * dir;
      return ((a[sortKey] || 0) - (b[sortKey] || 0)) * dir;
    });
    return rows;
  }, [usage, sortKey, sortDir]);

  const denom = total(usage.totals);
  const recorded = usage.totals.recorded_tokens ?? (denom - (usage.totals.supplemental_tokens ?? 0));
  const unallocated = usage.reconciliation?.unallocated_tokens;
  const overlapping = usage.reconciliation?.overlapping_intervals?.length;
  const compareUnallocated = usage.compare?.unallocated_tokens;
  const costByType = usage.cost?.by_type ? Object.entries(usage.cost.by_type).filter(([, v]) => v > 0) : [];
  const costTypeTotal = costByType.reduce((s, [, v]) => s + v, 0);
  const originEntries = usage.reconciliation?.origin_tokens
    ? Object.entries(usage.reconciliation.origin_tokens).filter(([, v]) => v > 0)
    : [];
  const originTotal = originEntries.reduce((s, [, v]) => s + v, 0);

  return (
    <div className="space-y-5">
      <div id="cards" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <article className="stat card p-4">
          <div className="text-[12px] text-[var(--muted)]">기간 총 토큰</div>
          <div className="mt-1 text-[22px] font-semibold tabular" title={fmt(denom)}>
            {numText(denom)}
          </div>
          <div className="mt-1 text-[11px] text-[var(--muted)]">
            {priorChange(
              usage.prior,
              query.period,
              usage.prior?.current_tokens,
              usage.prior ? total(usage.prior) : null
            ) || `누적 ${compact(total(usage.lifetime))}`}
          </div>
        </article>
        <article className="stat card p-4">
          <div className="text-[12px] text-[var(--muted)]">정가 환산 비용</div>
          <div className="mt-1 text-[22px] font-semibold tabular">{usd(usage.cost.period)}</div>
          <div className="mt-1 text-[11px] text-[var(--muted)]">
            {usage.cost.coverage != null ? `단가 반영률 ${percent(usage.cost.coverage)}` : '단가 미산정'}
          </div>
        </article>
        <article className="stat card p-4">
          <div className="text-[12px] text-[var(--muted)]">캐시 절감 · 적중률</div>
          <div className="mt-1 text-[22px] font-semibold tabular">{usd(usage.cost.cache_savings)}</div>
          <div className="mt-1 text-[11px] text-[var(--muted)]">적중률 {percent(usage.insights?.cache?.rate)}</div>
        </article>
        <article className="stat card p-4">
          <div className="text-[12px] text-[var(--muted)]">요청 수</div>
          <div className="mt-1 text-[22px] font-semibold tabular">{fmt(usage.totals.requests)}</div>
          <div className="mt-1 text-[11px] text-[var(--muted)]">
            요청당 평균 {usage.totals.requests ? numText(Math.round(recorded / usage.totals.requests)) : '—'}
            {recorded !== denom && ' · 상세 기록 기준'}
          </div>
        </article>
      </div>

      <section className="card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-[14px] font-semibold">사용량 추이{query.cumulative ? ' (누적)' : ''}</h2>
            {usage.compare && <span className="badge badge-neutral">비교: {usage.compare.label}</span>}
          </div>
          <div className="flex items-center gap-1.5">
            {(['tokens', 'cost', 'requests'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMetric(m)}
                className={`btn h-7 px-2.5 text-[11px] ${metric === m ? 'btn-primary' : ''}`}
              >
                {m === 'tokens' ? '토큰' : m === 'cost' ? '비용' : '요청'}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setChartType((c) => (c === 'bar' ? 'line' : 'bar'))}
              className="btn h-7 px-2.5 text-[11px]"
            >
              {chartType === 'bar' ? '막대' : '선'}
            </button>
          </div>
        </div>
        {Boolean(unallocated || overlapping || compareUnallocated) && (
          <div className="space-y-1 text-[12px] text-[var(--text-secondary)]">
            {!!unallocated && (
              <p>차트 미배분 {fmt(unallocated)} 토큰 · 기간 총계에는 포함되지만 구간을 확정할 수 없습니다.</p>
            )}
            {!!compareUnallocated && <p>비교 기간 차트 미배분 {fmt(compareUnallocated)} 토큰</p>}
            {!!overlapping && <p>기간 경계에 걸친 보완 기록 {fmt(overlapping)}건은 총계와 차트에서 제외했습니다.</p>}
          </div>
        )}
        <StackedBarChart
          series={usage.series}
          compareSeries={usage.compare?.series || null}
          compareLabel={usage.compare?.label}
          labels={usage.labels}
          group={query.group}
          granularity={usage.granularity}
          metric={metric}
          chartType={chartType}
          hiddenLabels={hiddenLabels}
          onToggleLabel={toggleLabel}
          onSelectTime={
            usage.granularity !== 'hour'
              ? (iso) => {
                  const day = iso.slice(0, 10);
                  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
                    onChangeQuery({ period: 'custom', start: day, end: day, granularity: 'hour' });
                  }
                }
              : undefined
          }
        />
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="card p-4 space-y-3">
          <h2 className="text-[14px] font-semibold">토큰 구성</h2>
          <DonutChart totals={usage.totals} />
        </section>
        <section className="card p-4 space-y-3">
          <h2 className="text-[14px] font-semibold">상위 모델 순위</h2>
          <RankingBars
            items={sortedRows.slice(0, 8).map((r) => ({
              key: `${r.route}:${r.model}`,
              label: `${residualText(r.model)}`,
              value: total(r),
              sub: usd(r.est_cost),
            }))}
            onSelect={(k) => {
              const model = k.split(':').slice(1).join(':');
              if (!model.startsWith('/')) onChangeQuery({ scope: `model:${model}` });
            }}
          />
        </section>
      </div>

      {(costByType.length > 0 || originEntries.length > 0) && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {costByType.length > 0 && (
            <section className="card p-4 space-y-3">
              <h2 className="text-[14px] font-semibold">정가 환산 비용 구성</h2>
              <div className="space-y-2 text-[12px]">
                {costByType.map(([k, v]) => {
                  const share = costTypeTotal > 0 ? (v / costTypeTotal) * 100 : 0;
                  return (
                    <div key={k} className="space-y-1">
                      <div className="flex justify-between gap-2">
                        <span className="text-[var(--text-secondary)]">{COST_TYPE_LABELS[k] || k}</span>
                        <span className="tabular font-medium">
                          {usd(v)} <span className="text-[var(--muted)]">({percent(share)})</span>
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
                        <div
                          className="h-full rounded-full bg-[var(--accent)]"
                          style={{ width: `${Math.max(2, Math.min(100, share))}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {originEntries.length > 0 && (
            <section className="card p-4 space-y-3">
              <h2 className="text-[14px] font-semibold">수집 출처별 토큰 분할</h2>
              <div className="space-y-2 text-[12px]">
                {originEntries.map(([k, v]) => {
                  const share = originTotal > 0 ? (v / originTotal) * 100 : 0;
                  return (
                    <div
                      key={k}
                      className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-1.5 last:border-b-0 last:pb-0"
                    >
                      <span className="text-[var(--text-secondary)]">{ORIGIN_LABELS[k] || k}</span>
                      <span className="tabular font-medium">
                        {numText(v)} <span className="text-[var(--muted)]">({percent(share)})</span>
                      </span>
                    </div>
                  );
                })}
              </div>
              {usage.account_gap && usage.account_gap.total_gap > 0 && (
                <p className="text-[11px] text-[var(--muted)]">
                  {ROUTE_NAMES[usage.account_gap.route] || usage.account_gap.route} 계정 합계와 로컬 기록 차이:{' '}
                  <strong className="text-[var(--text)] tabular">{compact(usage.account_gap.total_gap)}</strong> 토큰 (
                  {usage.account_gap.days.length}일)
                </p>
              )}
            </section>
          )}
        </div>
      )}

      <section className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">모델별 사용량 상세</h2>
          <span className="text-[11px] text-[var(--muted)]">{sortedRows.length}개 항목</span>
        </div>
        <div className="table-wrap">
          <table className="data-table table-sticky">
            <thead>
              <tr>
                <th>
                  <button
                    type="button"
                    onClick={() => handleSort('model')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    서비스 / 모델 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleSort('requests')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    요청
                  </button>
                </th>
                <th className="num">일반 입력</th>
                <th className="num">캐시 읽기</th>
                <th className="num">출력</th>
                <th className="num">캐시 생성</th>
                <th className="num">추론</th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleSort('total')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    합계 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">비중</th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleSort('est_cost')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    비용 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleSort('per_m')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    1M당 비용
                  </button>
                </th>
              </tr>
            </thead>
            <tbody id="rows">
              {sortedRows.map((row: UsageRow) => {
                const rowTotal = total(row);
                const unclass = rowTotal > 0 && row.unclassified_tokens === rowTotal;
                const ttlNote = cacheTTLText(row);
                const perM = perMillionOf(row);
                return (
                  <tr key={`${row.provider}:${row.route}:${row.model}`}>
                    <td>
                      <div className="font-medium text-[var(--text)]">{residualText(row.model)}</div>
                      <div className="text-[11px] text-[var(--muted)]">
                        {ROUTE_NAMES[row.route] || row.route}
                        {row.advisor_calls ? ` · Advisor ${fmt(row.advisor_calls)}회` : ''}
                      </div>
                    </td>
                    <td className="num">{fmt(row.requests)}</td>
                    <td className="num" title={unclass ? undefined : fmt(row.uncached_input)}>
                      {unclass ? '미제공' : numText(row.uncached_input)}
                    </td>
                    <td className="num" title={unclass ? undefined : fmt(row.cached_input)}>
                      {unclass ? '미제공' : numText(row.cached_input)}
                    </td>
                    <td className="num" title={unclass ? undefined : fmt(row.output)}>
                      {unclass ? '미제공' : numText(row.output)}
                    </td>
                    <td className="num" title={unclass ? undefined : fmt(row.cache_creation)}>
                      <div>{unclass ? '미제공' : numText(row.cache_creation)}</div>
                      {ttlNote && <div className="text-[10px] text-[var(--muted)]">{ttlNote}</div>}
                    </td>
                    <td className="num">{reasoningKnown(row) ? numText(row.reasoning) : '미제공'}</td>
                    <td className="num font-semibold" title={fmt(rowTotal)}>
                      {numText(rowTotal)}
                    </td>
                    <td className="num text-[var(--muted)]">{denom ? percent((rowTotal / denom) * 100) : '—'}</td>
                    <td className="num">{usd(row.est_cost)}</td>
                    <td className="num text-[var(--muted)]">{perM != null ? usd(perM) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
