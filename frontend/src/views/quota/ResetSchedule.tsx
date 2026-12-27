import { AlertTriangle, Clock } from 'lucide-react';
import {
  amountText,
  availability,
  claudeAccountHomeText,
  formatDateTimeKst,
  isArchivedRow,
  levelOf,
  percent,
  quotaLabel,
  quotaValue,
  serviceFull,
  soon,
  usable,
} from '../../lib/format';
import type { ClaudeAccount, LimitRow, SourceRow } from '../../lib/types';
import type { ExpiringResourceAlert } from '../../lib/format';
import { RouteCard } from './RouteCard';

export function ExpiringBanner({
  alerts,
}: {
  alerts: ExpiringResourceAlert[];
}) {
  if (!alerts.length) return null;
  return (
    <div
      role="status"
      className="card border-[var(--low)]/50 bg-[var(--low-soft)] p-3.5 flex flex-wrap items-start gap-2.5 text-[13px]"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--low)]" />
      <div className="space-y-1">
        <div className="font-semibold text-[var(--low)]">24시간 이내 만료 예정 자원 {alerts.length}건</div>
        <ul className="space-y-0.5 text-[12px] text-[var(--text)]">
          {alerts.map((a) => (
            <li key={a.resource.id} className="tabular">
              <strong>
                {serviceFull(a.resource.route)} · {a.resource.label}
              </strong>
              {a.grantAmount != null
                ? ` (${amountText(a.grantAmount, a.resource.unit)}${a.resource.unit === 'count' ? '회' : ` ${a.resource.unit}`})`
                : ''}
              {' — '}
              {formatDateTimeKst(a.expires)} 만료 ({soon(a.secondsLeft)} 남음)
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function ResetSchedule({
  upcomingResets,
  low,
}: {
  upcomingResets: { row: LimitRow; sec: number | null }[];
  low: number;
}) {
  if (!upcomingResets.length) return null;
  return (
    <section className="card p-4 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold inline-flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 text-[var(--accent)]" />
          다음 한도 초기화 일정
        </h2>
        <span className="text-[11px] text-[var(--muted)]">가장 빠른 초기화 순 (KST)</span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {upcomingResets.map(({ row, sec }) => {
          const current = row.status === 'fresh' && row.remaining != null;
          const lvl = current ? levelOf(usable(row), low) : 'neutral';
          return (
            <div
              key={`reset-${row.route}-${row.bucket}`}
              className="card-subtle px-3 py-2 flex items-center justify-between gap-2 text-[12px]"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-[var(--text)]">{quotaLabel(row)}</div>
                <div className="text-[11px] text-[var(--muted)] tabular">
                  {row.resets ? formatDateTimeKst(row.resets) : ''} · {soon(sec)} 후
                </div>
              </div>
              <span
                className={`badge shrink-0 tabular ${
                  lvl === 'neutral' ? 'badge-neutral' : lvl === 'low' ? 'badge-low' : lvl === 'mid' ? 'badge-mid' : 'badge-ok'
                }`}
              >
                {row.remaining == null ? '미확인' : current ? quotaValue(row) : `이전 값 ${percent(row.remaining)}`}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function MultiAccountGroup({
  title,
  routes,
  byRoute,
  accounts,
  healthyLabels,
  low,
  now,
  sources,
  noticeFor,
}: {
  title: string;
  routes: string[];
  byRoute: Map<string, LimitRow[]>;
  accounts: Map<string, ClaudeAccount>;
  healthyLabels: { route: string; label: string; rem: number }[];
  low: number;
  now: number;
  sources?: SourceRow[];
  noticeFor: (route: string) => string | null;
}) {
  return (
    <section className="card p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[14px] font-semibold">
            {title} ({routes.length}개 계정)
          </h2>
          <p className="text-[11px] text-[var(--muted)]">
            다중 계정의 한도와 사용 가능한 계정을 함께 비교합니다.
          </p>
        </div>
        {healthyLabels.length > 0 && (
          <span className="badge badge-ok">
            여유 계정: {healthyLabels.map((h) => `${h.label} (${percent(h.rem)})`).join(', ')}
          </span>
        )}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {routes.map((route) => {
          const rows = byRoute.get(route) || [];
          const acct = accounts.get(route);
          const homeText = claudeAccountHomeText(acct);
          const avail = availability(rows.filter((x) => !isArchivedRow(x)));
          const others = healthyLabels.filter((h) => h.route !== route);
          const note =
            avail && usable(avail) <= low && others.length > 0
              ? `다른 계정(${others.map((o) => `${o.label} ${percent(o.rem)}`).join(', ')})에 여유 한도가 있습니다.`
              : undefined;
          return (
            <RouteCard
              key={route}
              route={route}
              rows={rows}
              low={low}
              now={now}
              sources={sources}
              subtitle={homeText ? `인증 위치: ${homeText}` : undefined}
              extraNote={note}
              providerNotice={noticeFor(route)}
            />
          );
        })}
      </div>
    </section>
  );
}
