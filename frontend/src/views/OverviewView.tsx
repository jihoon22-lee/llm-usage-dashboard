import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { RecordStatus, uncertainEmpty } from '../components/RecordStatus';
import { favoriteFirst } from '../lib/preferences';
import { OverviewPreferences, useOverviewLayout, type Item } from './overview/OverviewPreferences';
import { AlertTriangle } from 'lucide-react';
import { MiniSparkline } from '../components/charts/QuotaRing';
import { RecentServicesChart } from '../components/charts/RecentServicesChart';
import {
  amountText,
  compact,
  expiringResources,
  fmt,
  formatDateTimeKst,
  isArchivedRow,
  modelQuota,
  percent,
  priorChange,
  serviceFull,
  soon,
  usd,
} from '../lib/format';
import type { LimitsResponse, OverviewResponse, ResourceRow } from '../lib/types';
import { OverviewMonthFacts } from './overview/OverviewMonthFacts';
import { OverviewQuotaStrip } from './overview/OverviewQuotaStrip';
import { OverviewTopLists } from './overview/OverviewTopLists';

export { factText } from './overview/factText';

export function OverviewView({
  overview,
  failed,
  limits,
  onOpenQuota,
  onOpenUsageScope,
  onOpenProject,
  onOpenEfficiency,
  onOpenDay,
  onPeriod,
  onDiagnostics,
}: {
  overview: OverviewResponse | null;
  failed?: boolean;
  limits: LimitsResponse | null;
  onOpenQuota: () => void;
  onOpenUsageScope: (scope: string) => void;
  onOpenProject: (name: string) => void;
  onOpenEfficiency: (monthKey?: string) => void;
  onOpenDay: (isoDay: string) => void;
  onPeriod?: (period: string) => void;
  onDiagnostics?: () => void;
}) {
  const layout = useOverviewLayout();
  const [tickNow, setTickNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const id = setInterval(() => setTickNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  const now = limits?.now != null ? Math.max(limits.now, tickNow) : tickNow;
  const lowThreshold = limits?.low_percent ?? 15;
  const activeLimitRoutes = new Map<string, LimitsResponse['limits']>();
  for (const row of limits?.limits || []) {
    if (row.status === 'ended' || isArchivedRow(row) || modelQuota(row)) continue;
    const list = activeLimitRoutes.get(row.route) || [];
    list.push(row);
    activeLimitRoutes.set(row.route, list);
  }

  const routes = favoriteFirst([...activeLimitRoutes.keys()], layout.favorites);
  const sorted = new Map(routes.map((route) => [route, activeLimitRoutes.get(route)!]));
  if (!overview) {
    return (
      <section id="view-overview" data-view="overview" className="space-y-4">
        {!failed && (
          <div role="status" className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <span className="sr-only">개요 통계를 불러오는 중입니다.</span>
            {[0, 1, 2].map((i) => (
              <div key={i} className="card h-32 animate-pulse bg-[var(--surface-2)]" />
            ))}
          </div>
        )}
        <OverviewQuotaStrip
          activeLimitRoutes={sorted}
          lowThreshold={lowThreshold}
          now={now}
          onOpenQuota={onOpenQuota}
        />
      </section>
    );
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
      sub: priorChange(
        overview.today.prior,
        'today',
        overview.today.prior?.current_tokens,
        overview.today.prior?.tokens
      ),
    },
    {
      title: '이번 주',
      period: 'week',
      data: overview.week,
      sub: priorChange(
        overview.week.prior,
        '7d',
        overview.week.prior?.current_tokens,
        overview.week.prior?.tokens,
        '지난주'
      ),
    },
    {
      title: '최근 30일',
      period: '30d',
      data: {
        tokens: overview.recent.tokens,
        requests: null,
        cost_coverage: overview.recent.cost_coverage,
        unpriced_tokens: overview.recent.unpriced_tokens,
        cost: overview.recent.cost,
        points: overview.recent.days.map((_, idx) =>
          overview.recent.services.reduce((s, svc) => s + (svc.values[idx] || 0), 0)
        ),
      },
      sub: `활동일 ${overview.recent.active_days}일 / 30일`,
    },
  ] as const;
  const cards = kpis
    .filter((k) => layout.visible(k.period))
    .sort((a, b) => layout.layout.order.indexOf(a.period) - layout.layout.order.indexOf(b.period));
  const unconfirmed = uncertainEmpty(overview.records, overview.recent.tokens);

  const sections: Partial<Record<Item, ReactNode>> = {
    limits: (
      <OverviewQuotaStrip activeLimitRoutes={sorted} lowThreshold={lowThreshold} now={now} onOpenQuota={onOpenQuota} />
    ),
    services: overview.recent.services.length > 0 && (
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
    ),
    top: !unconfirmed && (
      <OverviewTopLists
        models={overview.models}
        projects={overview.projects}
        onOpenUsageScope={onOpenUsageScope}
        onOpenProject={onOpenProject}
      />
    ),
    facts: !unconfirmed && (
      <OverviewMonthFacts
        overview={overview}
        onOpenQuota={onOpenQuota}
        onOpenUsageScope={onOpenUsageScope}
        onOpenEfficiency={onOpenEfficiency}
        onOpenDay={onOpenDay}
      />
    ),
  };

  return (
    <section id="view-overview" data-view="overview" className="space-y-6">
      <div className="space-y-1">
        <RecordStatus health={overview.records} empty={overview.recent.tokens === 0} onOpen={onDiagnostics} />
        <OverviewPreferences settings={layout} routes={routes} />
      </div>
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

      {cards.length > 0 && (
        <div
          className={`grid grid-cols-1 gap-4 ${cards.length === 3 ? 'md:grid-cols-3' : cards.length === 2 ? 'md:grid-cols-2' : ''}`}
        >
          {cards.map((kpi) => {
            const missing = uncertainEmpty(overview.records, kpi.data.tokens);
            return (
              <article key={kpi.title} className="card p-4 flex flex-col justify-between gap-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-[12px] font-medium text-[var(--muted)]">{kpi.title}</p>
                    <p
                      className="mt-1 text-[24px] font-semibold tracking-tight tabular text-[var(--text)]"
                      title={missing ? undefined : fmt(kpi.data.tokens)}
                    >
                      {missing ? '확인 전' : compact(kpi.data.tokens)}
                    </p>
                  </div>
                  <div className="text-right">
                    <span className="text-[13px] font-medium tabular text-[var(--text-secondary)]">
                      {missing ? '—' : usd(kpi.data.cost)}
                    </span>
                    {!missing && kpi.data.cost_coverage != null && (
                      <p className="text-[11px] text-[var(--muted)]">단가 반영 {percent(kpi.data.cost_coverage)}</p>
                    )}
                    {!!kpi.data.unpriced_tokens && (
                      <p className="text-[11px] text-[var(--mid)]">미산정 {compact(kpi.data.unpriced_tokens)} 토큰</p>
                    )}
                    {kpi.data.requests != null && kpi.data.requests > 0 && (
                      <p className="text-[11px] tabular text-[var(--muted)]">{fmt(kpi.data.requests)}회</p>
                    )}
                  </div>
                </div>
                {!missing && <MiniSparkline points={kpi.data.points} label={`${kpi.title} 추이`} />}
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <p className="text-[11px] text-[var(--muted)]">
                    {missing ? '수집 상태를 확인하세요' : kpi.sub || '기록 집계 기준'}
                  </p>
                  {onPeriod && (
                    <button
                      type="button"
                      className="btn btn-ghost min-h-8 px-1.5 text-[12px]"
                      aria-label={kpi.title + ' 사용량 상세'}
                      onClick={() => onPeriod(kpi.period)}
                    >
                      상세 보기
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {layout.groups[1]?.filter(layout.visible).map((id) => (
        <Fragment key={id}>{sections[id]}</Fragment>
      ))}
    </section>
  );
}
