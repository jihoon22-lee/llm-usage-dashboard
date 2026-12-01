import { useEffect, useState } from 'react';
import { AlertCircle, AlertTriangle, ArrowUpRight } from 'lucide-react';
import { MiniSparkline, QuotaRing, RecentServicesChart } from '../components/Charts';
import {
  agyBucket,
  agyFamilies,
  amountText,
  quotaObservation,
  isArchivedRow,
  modelQuota,
  STATUSES,
  bucketName,
  compact,
  expiringResources,
  familyOf,
  fmt,
  formatDateTimeKst,
  hhmmKst,
  levelOf,
  pctChange,
  percent,
  priorChange,
  quotaLabel,
  quotaValue,
  ROUTE_NAMES,
  serviceFull,
  shortResetText,
  soon,
  usable,
  usd,
  weekName,
} from '../lib/format';
import type { LimitsResponse, OverviewFact, OverviewResponse, ResourceRow } from '../lib/types';

export function factText(f: OverviewFact): string {
  switch (f.kind) {
    case 'exhausted':
      return `${weekName(f.week || '')} ${quotaLabel({ route: f.route || '', bucket: f.bucket || '', display_name: f.display_name, account_label: f.account_label })} ${f.count}회 소진${f.streak && f.streak >= 2 ? ` (연속 ${f.streak}주)` : ''}`;
    case 'zero_hours':
      return `${weekName(f.week || '')} ${quotaLabel({ route: f.route || '', bucket: f.bucket || '', display_name: f.display_name, account_label: f.account_label })} 0% 유지 ${Number(f.hours || 0).toFixed(1)}시간`;
    case 'service_change':
      return `${weekName(f.week || '')} ${ROUTE_NAMES[f.route || ''] || f.route} 사용량 ${pctChange(f.change_pct)} (${compact(f.tokens)})`;
    case 'cost_share':
      return `${f.model}이(가) 최근 30일 정가 환산 비용의 ${percent(f.cost_share)} 차지 (토큰 비중 ${percent(f.token_share)})`;
    case 'idle_subscription':
      return `${serviceFull(f.route || '')} (${usd(f.monthly_usd)}/월) 최근 30일 사용 기록 없음`;
    case 'value_below_price':
      return `${f.month} ${f.label || serviceFull(f.route || '')} 정가 환산 ${usd(f.value)} / 구독료 ${usd(f.monthly_usd)} (${Number(f.ratio || 0).toFixed(2)}배)`;
    case 'peak_day':
      return `최근 30일 최대 사용일 ${f.day} (${compact(f.tokens)}, 일평균의 ${Number(f.ratio || 0).toFixed(1)}배)`;
    case 'peak_hours':
      return `최근 30일 ${String(f.start_hour).padStart(2, '0')}~${String(f.end_hour).padStart(2, '0')}시(KST) 구간에 사용량 ${percent(f.share)} 집중`;
    default:
      return f.kind;
  }
}

export function OverviewView({
  overview,
  limits,
  onOpenQuota,
  onOpenUsageScope,
  onOpenProject,
  onOpenEfficiency,
  onOpenDay,
}: {
  overview: OverviewResponse | null;
  limits: LimitsResponse | null;
  onOpenQuota: () => void;
  onOpenUsageScope: (scope: string) => void;
  onOpenProject: (name: string) => void;
  onOpenEfficiency: (monthKey?: string) => void;
  onOpenDay: (isoDay: string) => void;
}) {
  const [tickNow, setTickNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const id = setInterval(() => setTickNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  if (!overview) {
    return (
      <section id="view-overview" data-view="overview" className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="card h-32 animate-pulse bg-[var(--surface-2)]" />
          ))}
        </div>
      </section>
    );
  }

  const now = limits?.now != null ? Math.max(limits.now, tickNow) : tickNow;
  const lowThreshold = limits?.low_percent ?? 15;
  const activeLimitRoutes = new Map<string, LimitsResponse['limits']>();
  for (const row of limits?.limits || []) {
    if (row.status === 'ended' || isArchivedRow(row) || modelQuota(row)) continue;
    const list = activeLimitRoutes.get(row.route) || [];
    list.push(row);
    activeLimitRoutes.set(row.route, list);
  }

  const resourceItems: ResourceRow[] = limits
    ? Array.isArray(limits.resources)
      ? limits.resources
      : limits.resources?.items || []
    : [];
  const expiringAlerts = expiringResources(resourceItems, now, 86400);

  const kpis = [
    {
      title: '오늘',
      period: 'today',
      data: overview.today,
      sub: priorChange(overview.today.prior, 'today', overview.today.prior?.current_tokens, overview.today.prior?.tokens),
    },
    {
      title: '이번 주',
      period: 'week',
      data: overview.week,
      sub: priorChange(overview.week.prior, '7d', overview.week.prior?.current_tokens, overview.week.prior?.tokens, '지난주'),
    },
    {
      title: '최근 30일',
      period: '30d',
      data: {
        tokens: overview.recent.tokens,
        requests: 0,
        cost: overview.recent.cost,
        points: overview.recent.days.map((_, idx) =>
          overview.recent.services.reduce((s, svc) => s + (svc.values[idx] || 0), 0)
        ),
      },
      sub: `활동일 ${overview.recent.active_days}일 / 30일`,
    },
  ];

  return (
    <section id="view-overview" data-view="overview" className="space-y-6">
      {/* 24h Expiring Resource Alert */}
      {expiringAlerts.length > 0 && (
        <div
          role="status"
          className="card border-[var(--low)]/50 bg-[var(--low-soft)] p-3.5 flex flex-wrap items-center justify-between gap-3 text-[13px]"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--low)]" />
            <div className="text-[12px] text-[var(--text)]">
              <strong className="text-[var(--low)]">24시간 이내 만료 자원 {expiringAlerts.length}건:</strong>{' '}
              {expiringAlerts
                .map(
                  (a) =>
                    `${serviceFull(a.resource.route)} ${a.resource.label}${a.grantAmount != null ? ` (${amountText(a.grantAmount, a.resource.unit)}${a.resource.unit === 'count' ? '회' : ` ${a.resource.unit}`})` : ''} · ${formatDateTimeKst(a.expires)} (${soon(a.secondsLeft)} 남음)`
                )
                .join(' / ')}
            </div>
          </div>
          <button type="button" onClick={onOpenQuota} className="btn h-7 px-2.5 text-[11px] shrink-0">
            한도·자원 보기
          </button>
        </div>
      )}

      {/* Period KPI Row */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {kpis.map((kpi) => (
          <article key={kpi.title} className="card p-4 flex flex-col justify-between gap-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-[12px] font-medium text-[var(--muted)]">{kpi.title}</p>
                <p className="mt-1 text-[24px] font-semibold tracking-tight tabular text-[var(--text)]" title={fmt(kpi.data.tokens)}>
                  {compact(kpi.data.tokens)}
                </p>
              </div>
              <div className="text-right">
                <span className="text-[13px] font-medium tabular text-[var(--text-secondary)]">
                  {usd(kpi.data.cost)}
                </span>
                {kpi.data.requests > 0 && (
                  <p className="text-[11px] tabular text-[var(--muted)]">{fmt(kpi.data.requests)}회</p>
                )}
              </div>
            </div>
            <MiniSparkline points={kpi.data.points} label={`${kpi.title} 추이`} />
            <p className="text-[11px] text-[var(--muted)]">{kpi.sub || '기록 집계 기준'}</p>
          </article>
        ))}
      </div>

      {/* Live Quota Summary Strip */}
      {activeLimitRoutes.size > 0 && (
        <section className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">실시간 구독 한도 요약</h2>
            <button
              type="button"
              onClick={onOpenQuota}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent)] hover:underline cursor-pointer bg-transparent border-0 p-0"
            >
              한도 상세 보기
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[...activeLimitRoutes.entries()].map(([route, rows]) => {
              const tightest = quotaObservation(rows);
              if (!tightest) {
                const status = rows.some((r) => r.status === 'error') ? STATUSES.error : '현재 한도 미확인';
                return (
                  <button key={route} type="button" onClick={onOpenQuota} className="card-subtle p-3 text-left">
                    <span className="block text-[12px] font-semibold">{serviceFull(route)}</span>
                    <span className="text-[11px] text-[var(--muted)]">{status}</span>
                  </button>
                );
              }
              const isStale = tightest.status === 'stale';
              const val = usable(tightest);
              const lvl = levelOf(val, lowThreshold);
              const families = familyOf(route) === 'antigravity' ? agyFamilies(rows) : [];
              const multiFamily = families.length > 1;
              const agyInfo = familyOf(route) === 'antigravity' ? agyBucket(tightest.bucket) : null;
              const winName = agyInfo ? `${agyInfo.family} ${agyInfo.window}` : bucketName(tightest);
              const exhausted = val <= 0 && tightest.remaining != null;

              return (
                <button
                  key={route}
                  type="button"
                  onClick={onOpenQuota}
                  className="card-subtle p-3 flex items-center gap-3 text-left hover:border-[var(--border-strong)] transition-colors cursor-pointer"
                >
                  <QuotaRing row={tightest} low={lowThreshold} size={38} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-[12px] font-semibold text-[var(--text)]">{serviceFull(route)}</span>
                      {isStale && (
                        <span className="badge badge-mid shrink-0 text-[10px]">
                          {tightest.checked ? `${hhmmKst(tightest.checked)} 기준` : '이전 값'}
                        </span>
                      )}
                    </div>

                    {multiFamily ? (
                      <div className="mt-1 space-y-0.5 text-[11px] tabular">
                        {families.slice(0, 2).map((fam) => {
                          const fRow = fam.tightest;
                          if (!fRow) return <div key={fam.family}>{fam.shortName} 미확인</div>;
                          const fVal = usable(fRow);
                          const fLvl = levelOf(fVal, lowThreshold);
                          const fStale = fRow.status === 'stale';
                          const fAgy = agyBucket(fRow.bucket);
                          return (
                            <div key={fam.family} className="flex items-baseline justify-between gap-1.5">
                              <span className="truncate text-[var(--text-secondary)]">
                                <strong
                                  className={`font-semibold ${
                                    fStale
                                      ? 'text-[var(--text-secondary)]'
                                      : fLvl === 'low'
                                        ? 'text-[var(--low)]'
                                        : fLvl === 'mid'
                                          ? 'text-[var(--mid)]'
                                          : 'text-[var(--text)]'
                                  }`}
                                >
                                  {fam.shortName} {quotaValue(fRow)}{fStale ? ' (이전 값)' : ''}
                                </strong>
                                {fAgy && fVal < 100 ? ` (${fAgy.window})` : ''}
                              </span>
                              <span className="shrink-0 text-[10px] text-[var(--muted)]">
                                {shortResetText(fRow, now).replace(' 후 초기화', '')}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <>
                        <div className="flex items-baseline gap-2 mt-0.5">
                          <span
                            className={`text-[15px] font-semibold tabular ${
                              isStale
                                ? 'text-[var(--text-secondary)]'
                                : lvl === 'low'
                                  ? 'text-[var(--low)]'
                                  : lvl === 'mid'
                                    ? 'text-[var(--mid)]'
                                    : 'text-[var(--text)]'
                            }`}
                          >
                            {quotaValue(tightest)}
                          </span>
                          <span className="truncate text-[11px] text-[var(--muted)]">
                            {winName}{exhausted ? ' 소진' : ''}
                          </span>
                        </div>
                        <div className="truncate text-[11px] text-[var(--muted)] tabular">
                          {shortResetText(tightest, now)}
                        </div>
                      </>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 30-day Service Stacked Bar Chart (P1) */}
      {overview.recent.services.length > 0 && (
        <section className="card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[14px] font-semibold">최근 30일 서비스별 일간 사용량</h2>
              <p className="text-[11px] text-[var(--muted)]">
                서비스 칩을 클릭하면 해당 서비스의 상세 분석으로 이동합니다.
              </p>
            </div>
            <span className="text-[11px] text-[var(--muted)] tabular">
              {overview.recent.start.slice(0, 10)} ~ {overview.recent.days[overview.recent.days.length - 1] || ''}
            </span>
          </div>
          <RecentServicesChart
            days={overview.recent.days}
            services={overview.recent.services}
            onSelectRoute={(route) => onOpenUsageScope(`route:${route}`)}
          />
        </section>
      )}

      {/* Top Models & Top Projects */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">최근 30일 주요 모델</h2>
            <span className="text-[11px] text-[var(--muted)]">클릭 시 필터 적용</span>
          </div>
          {overview.models.length === 0 ? (
            <p className="text-[12px] text-[var(--muted)]">최근 30일 사용 기록이 없습니다.</p>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>모델</th>
                    <th className="num">토큰</th>
                    <th className="num">비중</th>
                    <th className="num">정가 환산</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.models.map((m) => (
                    <tr key={m.name}>
                      <td>
                        <button
                          type="button"
                          onClick={() => onOpenUsageScope(`model:${m.name}`)}
                          className="font-medium text-[var(--text)] hover:text-[var(--accent)] cursor-pointer bg-transparent border-0 p-0 text-left"
                        >
                          {m.name}
                        </button>
                      </td>
                      <td className="num">{compact(m.tokens)}</td>
                      <td className="num text-[var(--muted)]">{percent(m.share)}</td>
                      <td className="num">{usd(m.cost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">최근 30일 주요 프로젝트</h2>
            <span className="text-[11px] text-[var(--muted)]">클릭 시 프로젝트 상세</span>
          </div>
          {overview.projects.length === 0 ? (
            <p className="text-[12px] text-[var(--muted)]">기록된 프로젝트가 없습니다.</p>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>프로젝트</th>
                    <th className="num">토큰</th>
                    <th className="num">비중</th>
                    <th className="num">정가 환산</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.projects.map((p) => (
                    <tr key={p.name}>
                      <td>
                        <button
                          type="button"
                          onClick={() => onOpenProject(p.name)}
                          className="font-medium text-[var(--text)] hover:text-[var(--accent)] cursor-pointer bg-transparent border-0 p-0 text-left"
                        >
                          {p.name}
                        </button>
                      </td>
                      <td className="num">{compact(p.tokens)}</td>
                      <td className="num text-[var(--muted)]">{percent(p.share)}</td>
                      <td className="num">{usd(p.cost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Month Value (Current Month first) + Observed Facts (clickable drilldown) */}
      {(() => {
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
      })()}
    </section>
  );
}
