import { Check, Copy } from 'lucide-react';
import { MonthlyEfficiencyChart } from '../../components/charts/TrendCharts';
import { compact, serviceFull, settlementPrice, usd } from '../../lib/format';
import type { ReportsResponse } from '../../lib/types';
import { monthlyToMarkdown } from './markdown';
import { QuotaUseTable } from './QuotaUseTable';

export function MonthlySettlementsSection({
  reports,
  copiedKey,
  onCopy,
}: {
  reports: ReportsResponse;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  const effItems = [
    ...(reports.current_month
      ? [
          {
            month: reports.current_month.month,
            price: reports.current_month.price,
            value: reports.current_month.value,
            ratio: reports.current_month.ratio,
            partial: true,
          },
        ]
      : []),
    ...reports.months.map((m) => {
      const subs = m.subscriptions || [];
      const price = settlementPrice(subs);
      const priced = subs.filter((s) => s.value != null);
      const value = priced.length ? priced.reduce((acc, s) => acc + (s.value || 0), 0) : null;
      return {
        month: m.month,
        price,
        value,
        ratio: price && value != null ? value / price : null,
        partial: Boolean(m.partial),
      };
    }),
  ];

  return (
    <section className="space-y-3">
      <h2 className="text-[15px] font-semibold">월간 정산</h2>

      {effItems.some((i) => i.price || i.value) && (
        <div className="card p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-[13px] font-semibold">월별 구독료 대비 정가 환산 가치</h3>
            <span className="text-[11px] text-[var(--muted)]">이번 달 및 최근 정산 월</span>
          </div>
          <MonthlyEfficiencyChart items={effItems} />
        </div>
      )}

      {reports.months.length === 0 ? (
        <div className="card p-4 text-[13px] text-[var(--muted)]">아직 생성된 월 정산이 없습니다.</div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {reports.months.map((m) => {
            const key = `month-${m.month}`;
            return (
              <article key={m.month} className="card p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-[14px] font-semibold">{m.month}</h3>
                    {m.partial && <span className="badge badge-neutral">부분 집계</span>}
                  </div>
                  <button
                    type="button"
                    onClick={() => onCopy(key, monthlyToMarkdown(m))}
                    className="btn h-7 px-2 text-[11px]"
                  >
                    {copiedKey === key ? <Check className="h-3 w-3 text-[var(--ok)]" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === key ? '복사됨' : 'MD 복사'}
                  </button>
                </div>
                <div className="flex gap-4 text-[12px] text-[var(--text-secondary)] tabular">
                  <span>토큰 <strong className="text-[var(--text)]">{compact(m.totals?.tokens)}</strong></span>
                  <span>정가 <strong className="text-[var(--text)]">{usd(m.totals?.cost)}</strong></span>
                </div>
                {m.subscriptions && m.subscriptions.length > 0 && (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>구독</th>
                          <th className="num">구독료</th>
                          <th className="num">정가 환산</th>
                          <th className="num">배수</th>
                        </tr>
                      </thead>
                      <tbody>
                        {m.subscriptions.map((s) => (
                          <tr key={s.route}>
                            <td className="font-medium">{s.label || serviceFull(s.route)}</td>
                            <td className="num">{usd(s.monthly_usd)}</td>
                            <td className="num">{usd(s.value)}</td>
                            <td className="num">
                              {s.ratio != null ? (
                                <span className={`badge ${s.ratio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                                  {s.ratio.toFixed(2)}×
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {m.projects && m.projects.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-[var(--muted)]">상위 프로젝트:</span>
                    {m.projects.slice(0, 4).map((p) => (
                      <span key={p.project} className="badge badge-neutral tabular">
                        {p.project} · {compact(p.tokens)}
                      </span>
                    ))}
                  </div>
                )}
                {m.quota_use && m.quota_use.length > 0 && <QuotaUseTable rows={m.quota_use} fromTs={m.quota_from} />}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
