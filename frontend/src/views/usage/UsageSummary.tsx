import { useId, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Info } from 'lucide-react';
import { compact, fmt, formatDateTimeKst, percent, priorChange, total, usd } from '../../lib/format';
import type { DashboardUsage } from '../../lib/types';
import type { UsageQueryState } from './types';

function cacheRate(usage: DashboardUsage) {
  const { evidence } = usage;
  if (!evidence) return usage.insights?.cache.rate;
  return evidence.cache_denominator > 0 ? 100 * evidence.cached_input / evidence.cache_denominator : null;
}

const titles = {
  total: '기간 총 토큰',
  cost: '정가 환산 비용',
  cache: '캐시 절감 · 적중률',
  requests: '요청 수',
};
type Topic = keyof typeof titles;
type Actions = { onOpenPricingSettings?: (() => void) | undefined; onOpenDiagnostics?: (() => void) | undefined };

const checkLabels: Record<string, string> = {
  ok: '확인 가능한 원본과 일치',
  partial: '일부만 확인',
  error: '오류',
  stale: '오래된 결과',
  unavailable: '결과 미확인',
};

function Numbers({ title, rows, amount, part, label }: {
  title: string;
  rows: [string, number][];
  amount: number;
  part: number;
  label: string;
}) {
  const share = amount > 0 && part >= 0 && part <= amount ? 100 * part / amount : null;
  return (
    <section className="min-w-0 space-y-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-1">
        <h4 className="font-semibold">{title}</h4>
        <span className="text-[11px] tabular text-[var(--text-secondary)]">{label} {percent(share)}</span>
      </div>
      <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
        {share != null && <div className="h-full rounded-full bg-[var(--accent)]" style={{ width: `${share}%` }} />}
      </div>
      <dl className="space-y-1.5">
        {rows.map(([label, amount]) => (
          <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3">
            <dt className="text-[var(--text-secondary)]">{label}</dt>
            <dd className="tabular font-medium">{fmt(amount)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Basis({ usage, topic, cumulative }: { usage: DashboardUsage; topic: Topic; cumulative: boolean }) {
  const { evidence, totals, cost, reconciliation: rec } = usage;
  // Older offline copies predate evidence. Keep their unknowns distinct from measured zeros.
  if (!evidence || totals.unpriced == null) {
    return <p>이 응답에는 상세 계산 근거가 없습니다. 연결 후 사용량을 다시 조회하세요.</p>;
  }
  const recorded = evidence.recorded_tokens;
  const amount = total(totals);
  const added = totals.supplemental_tokens ?? 0;
  const account = rec?.residual_tokens ?? 0;
  const unallocated = rec?.unallocated_tokens ?? 0;
  const crossing = rec?.overlapping_intervals?.length ?? 0;
  const conflicts = rec?.conflicts ?? [];
  const decreases = conflicts.filter(c => c.reason === 'counter_decreased').length;
  const excess = conflicts.filter(c => c.reason === 'records_exceed_aggregate').length;
  const points = cumulative ? usage.series.slice(-1) : usage.series;
  const plotted = points.reduce((sum, p) => sum + Object.values(p.values).reduce((n, row) => n + total(row), 0), 0);
  const priced = amount - totals.unpriced;
  const gaps = evidence.unpriced_records;
  const missing = gaps.hidden + gaps.missing_rate + gaps.unknown_model + gaps.no_public_price;
  const summary = {
    total: `상세 기록 ${fmt(recorded)} + 제공사 보완 ${fmt(added)} = ${fmt(recorded + added)} 토큰`,
    requests: totals.requests
      ? `상세 기록 ${fmt(recorded)} 토큰 ÷ 고유 요청 ${fmt(totals.requests)}건 ≈ 요청당 ${fmt(Math.round(recorded / totals.requests))} 토큰`
      : '기록된 요청이 없어 요청당 평균을 계산할 수 없습니다.',
    cost: cost.period == null
      ? '단가를 적용할 수 있는 상세 기록이 없어 비용을 산정하지 않았습니다.'
      : `단가를 적용한 ${fmt(priced)} 토큰의 정가 환산액은 ${usd(cost.period)}입니다. 실제 결제액과 다를 수 있습니다.`,
    cache: evidence.cache_denominator
      ? `캐시 읽기 ${fmt(evidence.cached_input)} ÷ 전체 입력 ${fmt(evidence.cache_denominator)} = ${percent(cacheRate(usage))}`
      : '입력 기록이 없어 캐시 적중률을 계산할 수 없습니다.',
  };
  const ledgerMatches = recorded + added === amount;
  const costMatches = missing + added === totals.unpriced;
  const chartMatches = plotted + unallocated === amount;
  return (
    <>
      <div className="space-y-1">
        <p className="tabular text-[13px] font-medium [text-wrap:pretty]">{summary[topic]}</p>
        {topic === 'cache' && (
          <p className="text-[var(--text-secondary)]">
            전체 입력은 상세 기록의 일반 입력, 캐시 읽기와 캐시 생성의 합입니다. 절감액은 일반 입력 단가와 캐시 읽기 단가의 차이로 계산합니다.
          </p>
        )}
        {topic === 'requests' && <p>제공사 보완량은 평균에서 제외합니다. Advisor 호출은 부모 요청에 포함합니다.</p>}
      </div>
      <div className="grid gap-5 md:grid-cols-3">
        <Numbers title="기간 총계 · 토큰" label="상세 기록" part={recorded} amount={amount} rows={[
          ['상세 요청 기록', recorded],
          ['Codex 계정 보완', account],
          [rec?.sources?.includes('claude-cloud') ? 'Claude 클라우드 보완' : '기타 보완', added - account],
          ['기간 총 토큰', amount],
        ]} />
        <Numbers title="차트 배분 · 토큰" label="배분율" part={plotted} amount={amount} rows={[
          [cumulative ? '마지막 누계' : '전체 구간 합계', plotted],
          ['차트 미배분', unallocated],
          ['기간 총 토큰', amount],
        ]} />
        <Numbers title="비용 산정 · 토큰" label="단가 반영률" part={priced} amount={amount} rows={[
          ['단가 적용', priced],
          ['상세 기록 미산정', missing],
          ['제공사 보완 미산정', added],
          ['미산정 합계', totals.unpriced],
        ]} />
      </div>
      {missing > 0 && (
        <p className="tabular text-[var(--text-secondary)]">
          상세 기록 미산정 사유 · 단가 미등록 {fmt(gaps.missing_rate)} · 단가 숨김 {fmt(gaps.hidden)} · 모델 미확인 {fmt(gaps.unknown_model)} · 공개 단가 없음 {fmt(gaps.no_public_price)} 토큰
        </p>
      )}
      {cost.cache_estimated_tokens > 0 && (
        <p>캐시 생성 {fmt(cost.cache_estimated_tokens)} 토큰은 보관 시간 또는 해당 단가가 없어 대체 단가로 계산했습니다.</p>
      )}
      <div className="space-y-1 border-t border-[var(--border)] pt-3 text-[var(--text-secondary)]">
        <p>
          차트 합계는 숨긴 계열까지 포함합니다.
          {unallocated > 0 && ' 날짜나 시간을 확정할 수 없는 보완량은 기간 총계에만 포함합니다.'}
          {added > 0 && ' 제공사 보완량은 정가 환산에서 제외합니다.'}
        </p>
        {crossing > 0 && <p>기간 경계를 넘는 보완 기록 {fmt(crossing)}건은 차트와 총계에서 제외합니다.</p>}
        {conflicts.length > 0 && (
          <p className="text-[var(--mid)]">
            원본 집계 충돌 {fmt(conflicts.length)}건 · 상세 기록 초과 {fmt(excess)}건 · 누계 감소 {fmt(decreases)}건. 충돌 구간은 상세 기록만 반영했습니다.
          </p>
        )}
        {!ledgerMatches && <p role="alert">상세 기록과 보완량의 합이 기간 총계와 다릅니다.</p>}
        {!costMatches && <p role="alert">미산정 사유별 토큰 합이 미산정 합계와 다릅니다.</p>}
        {!chartMatches && <p role="alert">차트와 미배분량을 합쳐도 총계와 {fmt(Math.abs(amount - plotted - unallocated))} 토큰 차이가 납니다.</p>}
      </div>
    </>
  );
}

export function UsageSummary({ usage, query, numText, onOpenPricingSettings, onOpenDiagnostics }: Actions & {
  usage: DashboardUsage;
  query: UsageQueryState;
  numText: (v: number | null | undefined) => string;
}) {
  const [topic, setTopic] = useState<Topic | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const denom = total(usage.totals);
  const recorded = usage.evidence?.recorded_tokens ?? usage.totals.recorded_tokens ?? (denom - (usage.totals.supplemental_tokens ?? 0));
  const check = usage.sources.find(source => source.name === '원본 대조');
  const outcome = check?.checked ? checkLabels[check.status] : undefined;
  const stats: [Topic, string, string][] = [
    ['total', numText(denom), priorChange(usage.prior, query.period, usage.prior?.current_tokens, usage.prior ? total(usage.prior) : null)
      || `누적 ${compact(total(usage.lifetime))}`],
    ['cost', usd(usage.cost.period), usage.cost.coverage != null ? `단가 반영률 ${percent(usage.cost.coverage)}` : '단가 미산정'],
    ['cache', usd(usage.cost.cache_savings), `적중률 ${percent(cacheRate(usage))}`],
    ['requests', fmt(usage.totals.requests),
      `요청당 평균 ${usage.totals.requests ? numText(Math.round(recorded / usage.totals.requests)) : '—'}${recorded !== denom ? ' · 상세 기록 기준' : ''}`],
  ];

  return (
    <div className="space-y-2.5" onKeyDown={event => {
      if (event.key === 'Escape' && topic) {
        setTopic(null);
        trigger.current?.focus();
      }
    }}>
      <div id="cards" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map(([key, value, subtitle]) => (
          <button key={key} type="button" aria-expanded={topic === key} aria-controls={id}
            aria-label={`${titles[key]} ${value} · 계산 근거`}
            onClick={event => {
              trigger.current = event.currentTarget;
              setTopic(topic === key ? null : key);
            }}
            className={`stat card flex min-w-0 cursor-pointer flex-col items-stretch p-3 text-left transition-colors sm:p-4 hover:border-[var(--accent)] ${topic === key ? 'border-[var(--accent)]' : ''}`}
          >
            <span className="flex items-center justify-between gap-1 break-keep text-[11px] text-[var(--muted)] min-[350px]:text-[12px]">
              {titles[key]}<Info aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            </span>
            <span className="mt-1 block text-[20px] font-semibold tabular [overflow-wrap:anywhere] sm:text-[22px]" title={key === 'total' ? fmt(denom) : undefined}>
              {value}
            </span>
            <span className="mt-1 block break-keep text-[11px] text-[var(--muted)] [overflow-wrap:anywhere]">{subtitle}</span>
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button className="btn btn-ghost h-8 px-2 text-[12px]" type="button" aria-expanded={!!topic} aria-controls={id}
          onClick={event => {
            trigger.current = event.currentTarget;
            setTopic(topic ? null : 'total');
          }}
        >
          {topic ? <ChevronUp aria-hidden="true" size={15} /> : <ChevronDown aria-hidden="true" size={15} />}
          {topic ? '데이터 근거 접기' : '데이터 근거 확인'}
        </button>
        <span className="text-[11px] text-[var(--text-secondary)]">전체 원본 대조 · {outcome ?? '결과 미확인'}</span>
      </div>
      <section id={id} hidden={!topic} aria-label="데이터 근거" className="card space-y-4 p-4 text-[12px] leading-relaxed">
        {topic && (
          <>
            <h3 className="text-[14px] font-semibold">{titles[topic]} 계산 근거</h3>
            <Basis usage={usage} topic={topic} cumulative={query.cumulative} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="tabular text-[var(--text-secondary)]">
                마지막 전체 이력 대조 · {check?.checked ? formatDateTimeKst(check.checked) + ' KST' : '시각 미확인'} · {outcome ?? '결과 미확인'}
              </p>
              <div className="flex flex-wrap gap-2">
                {onOpenDiagnostics && <button type="button" className="btn text-[12px]" onClick={onOpenDiagnostics}>진단 열기</button>}
                {onOpenPricingSettings && <button type="button" className="btn text-[12px]" onClick={onOpenPricingSettings}>모델 단가 보기</button>}
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
