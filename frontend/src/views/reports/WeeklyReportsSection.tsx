import { AlertCircle, Check, Copy } from 'lucide-react';
import { WeeklyTrendChart } from '../../components/charts/TrendCharts';
import { compact, fmt, pctChange, percent, priorChange, ROUTE_NAMES, total, usd } from '../../lib/format';
import type { ReportsResponse } from '../../lib/types';
import { factText } from '../overview/factText';
import { weeklyToMarkdown } from './markdown';
import { weeklyTotals } from './weeklyTotals';
import { QuotaUseTable } from './QuotaUseTable';

export function WeeklyReportsSection({
  reports,
  copiedKey,
  onCopy,
}: {
  reports: ReportsResponse;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  const tw = reports.this_week;
  const current = tw && weeklyTotals(tw);
  const twPriorText = tw?.prior
    ? priorChange(tw.prior, '7d', tw.prior.current_tokens ?? current?.tokens, tw.prior.tokens ?? total(tw.prior), '지난주')
    : '';

  const trendItems = [tw, ...reports.reports.slice(0, 8)].flatMap((report, index) => {
    if (!report) return [];
    const { tokens, cost } = weeklyTotals(report);
    if (tokens == null) return [];
    const label = report.start.slice(5) + (index === 0 ? '~' : '');
    return [{ label, tokens, cost: cost ?? null, current: index === 0 }];
  });

  return (
    <section className="space-y-3">
      <h2 className="text-[15px] font-semibold">주간 리포트</h2>

      {trendItems.length >= 2 && (
        <div className="card p-4 space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-[13px] font-semibold">최근 주간 토큰 추이</h3>
            <span className="text-[11px] text-[var(--muted)]">최근 {trendItems.length}주</span>
          </div>
          <WeeklyTrendChart items={trendItems} />
        </div>
      )}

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
              onClick={() => onCopy('this-week', weeklyToMarkdown(tw))}
              className="btn h-7 px-2.5 text-[11px]"
            >
              {copiedKey === 'this-week' ? <Check className="h-3.5 w-3.5 text-[var(--ok)]" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedKey === 'this-week' ? '복사됨' : 'Markdown 복사'}
            </button>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="card-subtle p-3">
              <div className="text-[11px] text-[var(--muted)]">총 토큰</div>
              <div className="mt-0.5 text-[16px] font-semibold tabular">{current?.tokens == null ? '—' : compact(current.tokens)}</div>
            </div>
            <div className="card-subtle p-3">
              <div className="text-[11px] text-[var(--muted)]">요청 수</div>
              <div className="mt-0.5 text-[16px] font-semibold tabular">{current?.requests == null ? '—' : fmt(current.requests)}</div>
            </div>
            <div className="card-subtle p-3">
              <div className="text-[11px] text-[var(--muted)]">정가 환산</div>
              <div className="mt-0.5 text-[16px] font-semibold tabular">{usd(current?.cost)}</div>
            </div>
            <div className="card-subtle p-3">
              <div className="text-[11px] text-[var(--muted)]">캐시 적중률</div>
              <div className="mt-0.5 text-[16px] font-semibold tabular">
                {percent(current?.cache_share)}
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

          {tw.quota_use && tw.quota_use.length > 0 && <QuotaUseTable rows={tw.quota_use} fromTs={tw.quota_from} />}
        </article>
      )}

      {reports.reports.length === 0 ? (
        <div className="card p-4 text-[13px] text-[var(--muted)]">아직 저장된 주간 리포트가 없습니다.</div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {reports.reports.map((rep) => {
            const key = `week-${rep.start}`;
            const totals = weeklyTotals(rep);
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
                    onClick={() => onCopy(key, weeklyToMarkdown(rep))}
                    className="btn h-7 px-2 text-[11px]"
                  >
                    {copiedKey === key ? <Check className="h-3 w-3 text-[var(--ok)]" /> : <Copy className="h-3 w-3" />}
                    {copiedKey === key ? '복사됨' : 'MD 복사'}
                  </button>
                </div>

                <div className="flex flex-wrap gap-4 text-[12px] text-[var(--text-secondary)] tabular">
                  <span>토큰 <strong className="text-[var(--text)]">{totals.tokens == null ? '—' : compact(totals.tokens)}</strong></span>
                  <span>요청 <strong className="text-[var(--text)]">{totals.requests == null ? '—' : fmt(totals.requests)}</strong></span>
                  <span>정가 <strong className="text-[var(--text)]">{usd(totals.cost)}</strong></span>
                  {totals.cache_share != null && (
                    <span>캐시 <strong className="text-[var(--text)]">{percent(totals.cache_share)}</strong></span>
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
  );
}
