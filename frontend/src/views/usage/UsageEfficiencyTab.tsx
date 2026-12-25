import { useEffect, useState } from 'react';
import { WeekHourHeatmap } from '../../components/charts/HeatmapCharts';
import { CacheTrendChart } from '../../components/charts/TrendCharts';
import { compact, fmt, percent, serviceFull, settlementPrice, usd } from '../../lib/format';
import type { ReportsResponse, UsageResponse } from '../../lib/types';
import type { UsageQueryState } from './types';
import { UsageSimulatorCard } from './UsageSimulatorCard';

export function UsageEfficiencyTab({
  usage,
  reports,
  query,
  initialSubMonth,
}: {
  usage: UsageResponse;
  reports: ReportsResponse | null;
  query: UsageQueryState;
  initialSubMonth?: string | undefined;
}) {
  const [subMonth, setSubMonth] = useState<string>(initialSubMonth || 'current');

  useEffect(() => {
    if (initialSubMonth) setSubMonth(initialSubMonth);
  }, [initialSubMonth]);

  const effectiveChoice = subMonth === 'current' && !reports?.current_month ? 'period' : subMonth;
  const selectedMonth =
    effectiveChoice === 'current'
      ? reports?.current_month
      : (reports?.months || []).find((m) => m.month === effectiveChoice);

  return (
    <div className="space-y-5">
      <UsageSimulatorCard usage={usage} query={query} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">캐시 적중률 추이</h2>
            <span className="text-[12px] font-semibold tabular text-[var(--accent)]">
              평균 {percent(usage.insights?.cache?.rate)}
            </span>
          </div>
          <CacheTrendChart series={usage.insights?.cache?.series || []} />
        </section>

        <section className="card p-4 space-y-3">
          <h2 className="text-[14px] font-semibold">전기 대비 증감 기여 모델</h2>
          {(usage.insights?.comparison?.contributions || []).length === 0 ? (
            <p className="text-[12px] text-[var(--muted)]">
              {usage.insights?.comparison?.reason || '비교할 전기 기록이 충분하지 않습니다.'}
            </p>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>모델</th>
                    <th className="num">전기</th>
                    <th className="num">당기</th>
                    <th className="num">증감</th>
                  </tr>
                </thead>
                <tbody>
                  {(usage.insights?.comparison?.contributions || []).slice(0, 8).map((c, idx) => (
                    <tr key={`${c.route}-${c.model}-${idx}`}>
                      <td className="font-medium">{c.model}</td>
                      <td className="num text-[var(--muted)]">{compact(c.previous)}</td>
                      <td className="num">{compact(c.current)}</td>
                      <td className={`num font-medium ${c.delta > 0 ? 'text-[var(--low)]' : 'text-[var(--ok)]'}`}>
                        {c.delta > 0 ? '+' : ''}
                        {compact(c.delta)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {query.period !== '1h' && (
        <section className="card p-4 space-y-3">
          <h2 className="text-[14px] font-semibold">요일 · 시간대별 사용 패턴 (KST)</h2>
          <WeekHourHeatmap cells={usage.heatmap || []} />
        </section>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="card p-4 space-y-3">
          <h2 className="text-[14px] font-semibold">추론 강도별 토큰 · 비용</h2>
          {(usage.efforts || []).length === 0 ? (
            <p className="text-[12px] text-[var(--muted)]">기록된 추론 강도 데이터가 없습니다.</p>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>모델</th>
                    <th>강도</th>
                    <th className="num">요청</th>
                    <th className="num">토큰</th>
                    <th className="num">비용</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.efforts.slice(0, 12).map((e, idx) => (
                    <tr key={idx}>
                      <td className="font-medium">{e.model}</td>
                      <td>
                        <span className="badge badge-neutral">{e.effort || '미기록'}</span>
                      </td>
                      <td className="num">{fmt(e.requests)}</td>
                      <td className="num">{compact(e.tokens)}</td>
                      <td className="num">{usd(e.cost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold">구독료 대비 정가 환산 가치</h2>
            <select
              aria-label="구독 효율 기준 월 선택"
              value={subMonth}
              onChange={(e) => setSubMonth(e.target.value)}
              className="select h-7 text-[12px]"
            >
              {reports?.current_month && (
                <option value="current">
                  이번 달 ({reports.current_month.month} · {reports.current_month.days_elapsed}/
                  {reports.current_month.days_in_month}일)
                </option>
              )}
              <option value="period">선택 기간 (월 환산)</option>
              {(reports?.months || []).map((m) => (
                <option key={m.month} value={m.month}>
                  {m.month}
                  {m.partial ? ' (부분 집계)' : ' (정산 완료)'}
                </option>
              ))}
            </select>
          </div>

          {effectiveChoice === 'period' ? (
            (usage.subscriptions || []).length === 0 ? (
              <p className="text-[12px] text-[var(--muted)]">설정된 구독료가 없습니다.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>서비스</th>
                      <th className="num">월 구독료</th>
                      <th className="num">월 환산 가치</th>
                      <th className="num">배수</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.subscriptions.map((s) => {
                      const ratio =
                        s.monthly_equiv != null && s.effective_usd ? s.monthly_equiv / s.effective_usd : null;
                      return (
                        <tr key={s.route}>
                          <td className="font-medium">{serviceFull(s.route)}</td>
                          <td className="num">{usd(s.effective_usd ?? s.monthly_usd)}</td>
                          <td className="num">{usd(s.monthly_equiv)}</td>
                          <td className="num">
                            {ratio != null ? (
                              <span className={`badge ${ratio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                                {ratio.toFixed(2)}×
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : !selectedMonth || (selectedMonth.subscriptions || []).length === 0 ? (
            <p className="text-[12px] text-[var(--muted)]">해당 월의 구독 정산 기록이 없습니다.</p>
          ) : (
            (() => {
              const subs = selectedMonth.subscriptions || [];
              const totalPrice = settlementPrice(subs);
              const pricedSubs = subs.filter((s) => s.value != null);
              const totalValue = pricedSubs.length
                ? pricedSubs.reduce((acc, s) => acc + (s.value || 0), 0)
                : null;
              const totalRatio =
                totalValue != null && totalPrice != null && totalPrice > 0 ? totalValue / totalPrice : null;
              return (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-[12px] tabular">
                    <span className="text-[var(--text-secondary)]">
                      {effectiveChoice === 'current' ? '이번 달 누적 정가' : `${selectedMonth.month} 정가 환산`}{' '}
                      <strong className="text-[var(--text)]">{usd(totalValue)}</strong> / 구독료{' '}
                      <strong className="text-[var(--text)]">{usd(totalPrice)}</strong>
                    </span>
                    {totalRatio != null && (
                      <span className={`badge ${totalRatio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                        합계 {totalRatio.toFixed(2)}×
                      </span>
                    )}
                  </div>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>서비스</th>
                          <th className="num">월 구독료</th>
                          <th className="num">정가 환산</th>
                          <th className="num">배수</th>
                        </tr>
                      </thead>
                      <tbody>
                        {subs.map((s) => (
                          <tr key={s.route}>
                            <td>
                              <div className="font-medium">{s.label || serviceFull(s.route)}</div>
                              {s.price_segments && s.price_segments.length > 1 && (
                                <div className="text-[10px] text-[var(--muted)]">
                                  요금 변경 반영 ({s.price_segments.length}구간)
                                </div>
                              )}
                            </td>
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
                </div>
              );
            })()
          )}
        </section>
      </div>
    </div>
  );
}
