import { useState } from 'react';
import { AlertCircle, Check, Copy } from 'lucide-react';
import { CalendarHeatmap, MonthlyEfficiencyChart, WeeklyTrendChart } from '../components/Charts';
import {
  compact,
  fmt,
  formatHours,
  pctChange,
  percent,
  priorChange,
  quotaLabel,
  ROUTE_NAMES,
  serviceFull,
  total,
  usd,
  when,
} from '../lib/format';
import type { MonthlyReport, ReportQuotaUseRow, ReportsResponse, WeeklyReport } from '../lib/types';
import { factText } from './OverviewView';

function weeklyToMarkdown(r: WeeklyReport): string {
  const tok = r.totals?.tokens ?? r.tokens;
  const req = r.totals?.requests ?? r.requests;
  const cost = r.totals?.cost ?? r.cost;
  const cacheShare = r.totals?.cache_share ?? r.cache_share;
  const lines = [
    `# 주간 LLM 사용 리포트 (${r.start} ~ ${r.end})`,
    '',
    `- 총 토큰: **${fmt(tok)}** (${compact(tok)})`,
    `- 총 요청: **${fmt(req)}회**`,
    `- 정가 환산 비용: **${usd(cost)}**`,
    ...(cacheShare != null ? [`- 캐시 적중률: **${percent(cacheShare)}**`] : []),
    '',
  ];
  if (r.routes?.length) {
    lines.push('## 서비스별 사용량', '| 서비스 | 토큰 | 전주 대비 | 비용 |', '|---|---:|---:|---:|');
    for (const row of r.routes) {
      lines.push(
        `| ${ROUTE_NAMES[row.route] || row.route} | ${compact(row.tokens)} | ${pctChange(row.change_pct)} | ${usd(row.cost)} |`
      );
    }
    lines.push('');
  }
  if (r.projects?.length) {
    lines.push('## 상위 프로젝트', '| 프로젝트 | 토큰 | 비용 |', '|---|---:|---:|');
    for (const p of r.projects.slice(0, 5)) {
      lines.push(`| ${p.project} | ${compact(p.tokens)} | ${usd(p.cost)} |`);
    }
    lines.push('');
  }
  if (r.quota_use?.length) {
    lines.push('## 한도 활용', '| 한도 창 | 0% 유지 | 소진 | 초기화 직전 잔여 |', '|---|---:|---:|---:|');
    for (const q of r.quota_use) {
      lines.push(
        `| ${quotaLabel(q)} | ${formatHours(q.zero_hours)} | ${q.exhausted ?? 0}회${q.streak && q.streak >= 2 ? ` (${q.streak}주 연속)` : ''} | ${percent(q.before_reset)} |`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

function monthlyToMarkdown(m: MonthlyReport): string {
  const lines = [
    `# 월간 LLM 정산 리포트 (${m.month}${m.partial ? ' · 진행 중' : ''})`,
    '',
    `- 총 토큰: **${fmt(m.totals?.tokens)}** (${compact(m.totals?.tokens)})`,
    `- 정가 환산 비용: **${usd(m.totals?.cost)}**`,
    '',
  ];
  if (m.subscriptions?.length) {
    lines.push('## 구독별 효율', '| 서비스 | 월 구독료 | 정가 환산 | 배수 |', '|---|---:|---:|---:|');
    for (const s of m.subscriptions) {
      lines.push(
        `| ${s.label || serviceFull(s.route)} | ${usd(s.monthly_usd)} | ${usd(s.value)} | ${s.ratio != null ? `${s.ratio.toFixed(2)}×` : '—'} |`
      );
    }
    lines.push('');
  }
  if (m.quota_use?.length) {
    lines.push('## 월간 한도 활용', '| 한도 창 | 0% 유지 | 소진 | 초기화 직전 잔여 |', '|---|---:|---:|---:|');
    for (const q of m.quota_use) {
      lines.push(
        `| ${quotaLabel(q)} | ${formatHours(q.zero_hours)} | ${q.exhausted ?? 0}회 | ${percent(q.before_reset)} |`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

function QuotaUseTable({ rows, fromTs }: { rows: ReportQuotaUseRow[]; fromTs?: number | null }) {
  if (!rows.length) return null;
  return (
    <details className="border-t border-[var(--border)] pt-2.5">
      <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--text-secondary)]">
        한도 활용 · 소진 내역 ({rows.length}개 창{fromTs ? ` · ${when(fromTs)} 이후` : ''})
      </summary>
      <div className="mt-2 table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>한도 창</th>
              <th className="num">관측</th>
              <th className="num">0% 유지</th>
              <th className="num">소진</th>
              <th className="num">초기화 직전</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((q) => (
              <tr key={`${q.route}:${q.bucket}`}>
                <td className="font-medium">{quotaLabel(q)}</td>
                <td className="num text-[var(--muted)]">{formatHours(q.observed_hours)}</td>
                <td className="num">{q.zero_hours ? <span className="text-[var(--low)]">{formatHours(q.zero_hours)}</span> : '0분'}</td>
                <td className="num">
                  {q.exhausted ? (
                    <span className="badge badge-low">
                      {q.exhausted}회{q.streak && q.streak >= 2 ? ` · ${q.streak}주 연속` : ''}
                    </span>
                  ) : (
                    '0회'
                  )}
                </td>
                <td className="num text-[var(--muted)]">{percent(q.before_reset)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function ReportsView({
  reports,
  calendar,
}: {
  reports: ReportsResponse | null;
  calendar: { day: string; tokens: number; requests: number; cost: number | null }[];
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyMd = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      // Fallback ignored if clipboard denied in headless context
    }
  };

  if (!reports) {
    return (
      <section id="view-reports" data-view="reports" className="space-y-4">
        <div className="card h-40 animate-pulse bg-[var(--surface-2)]" />
        <div className="card h-56 animate-pulse bg-[var(--surface-2)]" />
      </section>
    );
  }

  const tw = reports.this_week;
  const twPriorText = tw?.prior
    ? priorChange(tw.prior, '7d', tw.prior.current_tokens ?? tw.tokens, tw.prior.tokens ?? total(tw.prior), '지난주')
    : '';

  return (
    <section id="view-reports" data-view="reports" className="space-y-6">
      {/* 26-week Activity Calendar */}
      <section className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">최근 26주 활동 달력</h2>
          <span className="text-[11px] text-[var(--muted)]">일별 토큰 사용량 (KST)</span>
        </div>
        <CalendarHeatmap days={calendar} />
      </section>

      {/* Current Week + Weekly Reports */}
      <section className="space-y-3">
        <h2 className="text-[15px] font-semibold">주간 리포트</h2>

        {/* Weekly Trend Chart (B-8) */}
        {(() => {
          const trendItems = [
            ...(tw
              ? [
                  {
                    label: `${tw.start.slice(5)}~`,
                    tokens: tw.totals?.tokens ?? tw.tokens ?? 0,
                    cost: tw.totals?.cost ?? tw.cost ?? null,
                    current: true,
                  },
                ]
              : []),
            ...reports.reports.slice(0, 8).map((r) => ({
              label: r.start.slice(5),
              tokens: r.totals?.tokens ?? r.tokens ?? 0,
              cost: r.totals?.cost ?? r.cost ?? null,
            })),
          ];
          return trendItems.length >= 2 ? (
            <div className="card p-4 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-[13px] font-semibold">최근 주간 토큰 추이</h3>
                <span className="text-[11px] text-[var(--muted)]">최근 {trendItems.length}주</span>
              </div>
              <WeeklyTrendChart items={trendItems} />
            </div>
          ) : null;
        })()}
        {tw && (
          <article className="card p-4 space-y-3 border-[var(--accent)]/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="badge badge-accent">진행 중</span>
                <h3 className="text-[14px] font-semibold">
                  {tw.start} ~ {tw.end}
                </h3>
                {twPriorText && <span className="text-[12px] text-[var(--text-secondary)]">{twPriorText}</span>}
              </div>
              <button
                type="button"
                onClick={() => void copyMd('this-week', weeklyToMarkdown(tw))}
                className="btn h-7 px-2.5 text-[11px]"
              >
                {copiedKey === 'this-week' ? <Check className="h-3.5 w-3.5 text-[var(--ok)]" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedKey === 'this-week' ? '복사됨' : 'Markdown 복사'}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">총 토큰</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular">
                  {compact(tw.totals?.tokens ?? tw.tokens)}
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">요청 수</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular">
                  {fmt(tw.totals?.requests ?? tw.requests)}
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">정가 환산</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular">
                  {usd(tw.totals?.cost ?? tw.cost)}
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">캐시 적중률</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular">
                  {percent(tw.totals?.cache_share ?? tw.cache_share)}
                </div>
              </div>
            </div>

            {tw.routes && tw.routes.length > 0 && (
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                {tw.routes.map((rt) => (
                  <span key={rt.route} className="badge badge-neutral tabular">
                    {ROUTE_NAMES[rt.route] || rt.route} {compact(rt.tokens)}
                  </span>
                ))}
              </div>
            )}

            {tw.accounts && tw.accounts.length > 1 && (
              <div className="text-[11px] text-[var(--text-secondary)]">
                Claude 계정별:{' '}
                {tw.accounts.map((a) => `${a.label || a.account} ${compact(a.tokens)}`).join(' · ')}
              </div>
            )}

            {tw.quota_use && tw.quota_use.length > 0 && (
              <QuotaUseTable rows={tw.quota_use} fromTs={tw.quota_from} />
            )}
          </article>
        )}

        {reports.reports.length === 0 ? (
          <div className="card p-4 text-[13px] text-[var(--muted)]">아직 저장된 주간 리포트가 없습니다.</div>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {reports.reports.map((rep) => {
              const key = `week-${rep.start}`;
              return (
                <article key={rep.start} className="card p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3 className="text-[14px] font-semibold">
                        {rep.start} ~ {rep.end}
                      </h3>
                      {rep.change_pct != null && (
                        <span className="badge badge-neutral tabular">전주 {pctChange(rep.change_pct)}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyMd(key, weeklyToMarkdown(rep))}
                      className="btn h-7 px-2 text-[11px]"
                    >
                      {copiedKey === key ? <Check className="h-3 w-3 text-[var(--ok)]" /> : <Copy className="h-3 w-3" />}
                      {copiedKey === key ? '복사됨' : 'MD 복사'}
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-4 text-[12px] text-[var(--text-secondary)] tabular">
                    <span>토큰 <strong className="text-[var(--text)]">{compact(rep.totals?.tokens)}</strong></span>
                    <span>요청 <strong className="text-[var(--text)]">{fmt(rep.totals?.requests)}</strong></span>
                    <span>정가 <strong className="text-[var(--text)]">{usd(rep.totals?.cost)}</strong></span>
                    {rep.totals?.cache_share != null && (
                      <span>캐시 <strong className="text-[var(--text)]">{percent(rep.totals.cache_share)}</strong></span>
                    )}
                  </div>

                  {rep.facts && rep.facts.length > 0 && (
                    <ul className="space-y-1 text-[12px] text-[var(--text-secondary)]">
                      {rep.facts.slice(0, 3).map((f, idx) => (
                        <li key={idx} className="flex items-start gap-1.5">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                          <span>{factText(f)}</span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {rep.routes && rep.routes.length > 0 && (
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>서비스</th>
                            <th className="num">토큰</th>
                            <th className="num">증감</th>
                            <th className="num">비용</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rep.routes.slice(0, 6).map((rt) => (
                            <tr key={rt.route}>
                              <td className="font-medium">{ROUTE_NAMES[rt.route] || rt.route}</td>
                              <td className="num">{compact(rt.tokens)}</td>
                              <td className="num text-[var(--muted)]">{pctChange(rt.change_pct)}</td>
                              <td className="num">{usd(rt.cost)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {rep.projects && rep.projects.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <span className="text-[var(--muted)]">상위 프로젝트:</span>
                      {rep.projects.slice(0, 4).map((p) => (
                        <span key={p.project} className="badge badge-neutral tabular">
                          {p.project} · {compact(p.tokens)}
                        </span>
                      ))}
                    </div>
                  )}

                  {rep.accounts && rep.accounts.length > 1 && (
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Claude 계정별:{' '}
                      {rep.accounts.map((a) => `${a.label || a.account} ${compact(a.tokens)}`).join(' · ')}
                    </div>
                  )}

                  {rep.residual && rep.residual.tokens > 0 && rep.residual.account_tokens > 0 && (
                    <div className="text-[11px] text-[var(--muted)] tabular">
                      Codex 계정 합계 차이: {compact(rep.residual.tokens)} 토큰 (계정 합계의{' '}
                      {((rep.residual.tokens / rep.residual.account_tokens) * 100).toFixed(0)}%, {rep.residual.days}일 기준)
                    </div>
                  )}

                  {rep.quota_use && rep.quota_use.length > 0 && (
                    <QuotaUseTable rows={rep.quota_use} fromTs={rep.quota_from} />
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Monthly Settlements */}
      <section className="space-y-3">
        <h2 className="text-[15px] font-semibold">월간 정산</h2>

        {/* Monthly Subscription Efficiency Chart (B-8) */}
        {(() => {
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
              const subs = (m.subscriptions || []).filter((s) => s.monthly_usd > 0);
              const price = subs.reduce((acc, s) => acc + s.monthly_usd, 0) || null;
              const priced = subs.filter((s) => s.value != null);
              const value = priced.length ? priced.reduce((acc, s) => acc + (s.value || 0), 0) : null;
              return {
                month: m.month,
                price,
                value,
                ratio: price && value != null ? value / price : null,
                partial: m.partial,
              };
            }),
          ];
          return effItems.some((i) => i.price || i.value) ? (
            <div className="card p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-[13px] font-semibold">월별 구독료 대비 정가 환산 가치</h3>
                <span className="text-[11px] text-[var(--muted)]">이번 달 및 최근 정산 월</span>
              </div>
              <MonthlyEfficiencyChart items={effItems} />
            </div>
          ) : null;
        })()}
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
                      onClick={() => void copyMd(key, monthlyToMarkdown(m))}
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
                  {m.quota_use && m.quota_use.length > 0 && (
                    <QuotaUseTable rows={m.quota_use} fromTs={m.quota_from} />
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}
