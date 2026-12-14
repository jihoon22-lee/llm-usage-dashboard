import { QuotaHistoryCharts } from '../../components/charts/QuotaHistoryCharts';
import {
  blockedByText,
  bucketName,
  compact,
  evenUse,
  fmt,
  formatDateTimeKst,
  levelOf,
  percent,
  quotaValue,
  resetCountdownText,
  STATUSES,
  usable,
  when,
} from '../../lib/format';
import type { LimitRow } from '../../lib/types';

export function LimitRowItem({
  row,
  low,
  now,
  labelOverride,
  hideSharedChecked,
  hideUniformStaleBadge,
}: {
  row: LimitRow;
  low: number;
  now: number;
  labelOverride?: string;
  hideSharedChecked?: boolean;
  hideUniformStaleBadge?: boolean;
}) {
  const val = usable(row);
  const isStale = row.status === 'stale';
  const lvl = row.remaining == null ? 'neutral' : levelOf(val, low);
  const badgeCls = isStale
    ? 'badge-mid'
    : lvl === 'low'
      ? 'badge-low'
      : lvl === 'mid'
        ? 'badge-mid'
        : lvl === 'ok'
          ? 'badge-ok'
          : 'badge-neutral';
  const recentTrends =
    row.status === 'fresh' && !row.scope?.identity_unverified
      ? (row.trends || []).filter((t) => t.available && (t.observed_minutes || 0) >= 15)
      : [];
  const blockedText = blockedByText(row, now);
  const pace = evenUse(row.baseline);
  const showStatusBadge = !(hideUniformStaleBadge && isStale) && row.status !== 'fresh';

  return (
    <div className={`space-y-1.5 border-t border-[var(--border)] pt-2.5 first:border-t-0 first:pt-0 ${isStale ? 'opacity-80' : ''}`}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-medium text-[var(--text)]">{labelOverride || bucketName(row)}</span>
            {showStatusBadge && (
              <span className={`badge ${badgeCls}`}>{STATUSES[row.status] || row.status}</span>
            )}
            {row.retired && <span className="badge badge-neutral">종료 창</span>}
            {row.previous_account && <span className="badge badge-neutral">이전 계정</span>}
            {row.omitted_latest && <span className="badge badge-neutral">최신 응답 생략</span>}
          </div>
          <p className="text-[11px] text-[var(--muted)] mt-0.5" title={row.reset_kst || undefined}>
            {resetCountdownText(row, now)}
            {row.resets && row.resets > 0 ? ` (${formatDateTimeKst(row.resets)})` : ''}
            {!hideSharedChecked && row.checked ? ` · 확인 ${when(row.checked)}` : ''}
          </p>
          {blockedText && (
            <p className="text-[11px] font-medium text-[var(--low)] mt-0.5">{blockedText}</p>
          )}
          {row.note && (
            <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">{row.note}</p>
          )}
        </div>
        <div className="text-right shrink-0">
          <span
            className={`text-[16px] font-semibold tabular ${
              row.blocked_by ? 'text-[var(--low)]' : isStale ? 'text-[var(--text-secondary)]' : ''
            }`}
          >
            {quotaValue(row)}
          </span>
        </div>
      </div>

      <div className="relative">
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
          <div
            className={`h-full rounded-full transition-all ${
              isStale
                ? 'bg-[var(--muted)]/55'
                : lvl === 'low'
                  ? 'bg-[var(--low)]'
                  : lvl === 'mid'
                    ? 'bg-[var(--mid)]'
                    : 'bg-[var(--ok)]'
            }`}
            style={{ width: `${row.remaining == null ? 0 : Math.max(0, Math.min(100, val))}%` }}
          />
        </div>
        {pace && (
          <span
            aria-hidden="true"
            data-even-use-marker
            className="pointer-events-none absolute -top-0.5 h-2.5 w-0.5 -translate-x-1/2 rounded-full bg-[var(--text)] opacity-70"
            style={{ left: `${pace.marker}%` }}
          />
        )}
      </div>

      {pace && (
        <p className="text-[11px] text-[var(--text-secondary)] tabular" title={pace.title} data-even-use>
          {pace.text}
        </p>
      )}

      {row.window && (row.window.tokens || row.window.requests) ? (
        <p className="text-[11px] text-[var(--muted)] tabular">
          현재 창 사용량: {compact(row.window.tokens)} 토큰 · {fmt(row.window.requests)}회
          {row.window.complete === false ? ' (일부 구간)' : ''}
        </p>
      ) : null}

      {recentTrends.length > 0 && (
        <p className="text-[11px] text-[var(--text-secondary)] tabular">
          {recentTrends
            .map(
              (t) =>
                `최근 ${t.window_minutes === 60 ? '1시간' : '30분'} −${Number(t.decrease_pp || 0).toFixed(1)}%p (${percent(t.start_remaining)} → ${percent(t.end_remaining)})`
            )
            .join(' · ')}
        </p>
      )}

      {(row.history?.length || 0) > 0 && (
        <details className="text-[12px] text-[var(--text-secondary)]">
          <summary className="cursor-pointer select-none text-[11px] font-medium text-[var(--muted)] hover:text-[var(--text)]">
            한도 변화 이력 (24시간 선 그래프 · 12시간 감소량)
          </summary>
          <QuotaHistoryCharts history={row.history || []} decreases={row.decreases || []} />
        </details>
      )}
    </div>
  );
}
