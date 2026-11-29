import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { CalendarHeatmap } from '../components/Charts';
import { compact, fmt, pctChange, percent, ROUTE_NAMES, serviceFull, usd } from '../lib/format';
import type { MonthlyReport, ReportsResponse, WeeklyReport } from '../lib/types';

function weeklyToMarkdown(r: WeeklyReport): string {
  const tok = r.totals?.tokens ?? r.tokens;
  const req = r.totals?.requests ?? r.requests;
  const cost = r.totals?.cost ?? r.cost;
  const lines = [
    `# 주간 LLM 사용 리포트 (${r.start} ~ ${r.end})`,
    '',
    `- 총 토큰: **${fmt(tok)}** (${compact(tok)})`,
    `- 총 요청: **${fmt(req)}회**`,
    `- 정가 환산 비용: **${usd(cost)}**`,
    ...(r.totals?.cache_share != null ? [`- 캐시 적중률: **${percent(r.totals.cache_share)}**`] : []),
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
  if (r.models?.length) {
    lines.push('## 상위 모델', '| 모델 | 토큰 | 비용 |', '|---|---:|---:|');
    for (const m of r.models.slice(0, 8)) {
      lines.push(`| ${m.model} | ${compact(m.tokens)} | ${usd(m.cost)} |`);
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
  return lines.join('\n');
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
        {reports.this_week && (
          <article className="card p-4 space-y-3 border-[var(--accent)]/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="badge badge-accent">진행 중</span>
                <h3 className="text-[14px] font-semibold">
                  {reports.this_week.start} ~ {reports.this_week.end}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => void copyMd('this-week', weeklyToMarkdown(reports.this_week!))}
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
                  {compact(reports.this_week.totals?.tokens ?? reports.this_week.tokens)}
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">요청 수</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular">
                  {fmt(reports.this_week.totals?.requests ?? reports.this_week.requests)}
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">정가 환산</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular">
                  {usd(reports.this_week.totals?.cost ?? reports.this_week.cost)}
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">캐시 적중률</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular">{percent(reports.this_week.totals?.cache_share)}</div>
              </div>
            </div>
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
                    <h3 className="text-[14px] font-semibold">
                      {rep.start} ~ {rep.end}
                    </h3>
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
                  </div>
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
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Monthly Settlements */}
      <section className="space-y-3">
        <h2 className="text-[15px] font-semibold">월간 정산</h2>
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
                </article>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}
