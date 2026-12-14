import { AlertCircle, ArrowUpRight } from 'lucide-react';
import { serviceFull, usd } from '../../lib/format';
import type { OverviewFact, OverviewResponse } from '../../lib/types';
import { factText } from './factText';

export function OverviewMonthFacts({
  overview,
  onOpenQuota,
  onOpenUsageScope,
  onOpenEfficiency,
  onOpenDay,
}: {
  overview: OverviewResponse;
  onOpenQuota: () => void;
  onOpenUsageScope: (scope: string) => void;
  onOpenEfficiency: (monthKey?: string) => void;
  onOpenDay: (isoDay: string) => void;
}) {
  const displayMonth = overview.current_month || overview.month;
  const isCurrent = Boolean(overview.current_month);

  const onFactClick = (fact: OverviewFact): (() => void) | null => {
    if (fact.kind === 'cost_share' && fact.model) return () => onOpenUsageScope(`model:${fact.model}`);
    if (fact.kind === 'service_change' && fact.route) return () => onOpenUsageScope(`route:${fact.route}`);
    if (fact.kind === 'exhausted' || fact.kind === 'zero_hours') return () => onOpenQuota();
    if (fact.kind === 'value_below_price') return () => onOpenEfficiency(fact.month || 'current');
    if (fact.kind === 'idle_subscription') return () => onOpenEfficiency('current');
    if (fact.kind === 'peak_day' && fact.day) return () => onOpenDay(fact.day!);
    if (fact.kind === 'peak_hours') return () => onOpenEfficiency();
    return null;
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {displayMonth && (
        <section className="card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-[14px] font-semibold">
                {displayMonth.month} 구독 효율{isCurrent ? ' (이번 달)' : ' 정산'}
              </h2>
              {isCurrent && displayMonth.days_elapsed != null && displayMonth.days_in_month != null && (
                <span className="badge badge-neutral tabular">
                  {displayMonth.days_elapsed}/{displayMonth.days_in_month}일 경과
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {displayMonth.ratio != null && (
                <span className={`badge ${displayMonth.ratio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                  구독료 대비 {displayMonth.ratio.toFixed(2)}배
                </span>
              )}
              <button
                type="button"
                onClick={() => onOpenEfficiency(isCurrent ? 'current' : displayMonth.month)}
                className="inline-flex items-center gap-0.5 text-[12px] font-medium text-[var(--accent)] hover:underline cursor-pointer bg-transparent border-0 p-0"
              >
                월별 비교
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-baseline gap-4 text-[13px] text-[var(--text-secondary)]">
            <span>
              {isCurrent ? '이번 달 누적 정가' : '정가 환산'}{' '}
              <strong className="text-[var(--text)] tabular">{usd(displayMonth.value)}</strong>
            </span>
            <span>
              구독료 합계 <strong className="text-[var(--text)] tabular">{usd(displayMonth.price)}</strong>
            </span>
          </div>
          <div className="space-y-2">
            {displayMonth.subscriptions.map((s) => (
              <div
                key={s.route}
                className="flex items-center justify-between text-[12px] border-t border-[var(--border)] pt-2"
              >
                <span className="font-medium">{s.label || serviceFull(s.route)}</span>
                <span className="tabular text-[var(--text-secondary)]">
                  {usd(s.value)} / {usd(s.monthly_usd)} {s.ratio != null ? `(${s.ratio.toFixed(2)}×)` : ''}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className={`card p-4 space-y-3 ${displayMonth ? '' : 'lg:col-span-2'}`}>
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">관측된 주요 사실</h2>
          <span className="text-[11px] text-[var(--muted)]">항목 클릭 시 상세 이동</span>
        </div>
        {overview.facts.length === 0 ? (
          <p className="text-[12px] text-[var(--muted)]">특이 사항이 관측되지 않았습니다.</p>
        ) : (
          <ul className="space-y-1.5">
            {overview.facts.map((fact, idx) => {
              const handler = onFactClick(fact);
              return (
                <li key={idx}>
                  {handler ? (
                    <button
                      type="button"
                      onClick={handler}
                      className="w-full flex items-start justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] transition-colors cursor-pointer bg-transparent border-0"
                    >
                      <span className="flex items-start gap-2">
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                        <span>{factText(fact)}</span>
                      </span>
                      <ArrowUpRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
                    </button>
                  ) : (
                    <div className="flex items-start gap-2 px-2 py-1.5 text-[13px] text-[var(--text-secondary)]">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                      <span>{factText(fact)}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
