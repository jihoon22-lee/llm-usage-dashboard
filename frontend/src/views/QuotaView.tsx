import { useEffect, useState } from 'react';
import { AlertTriangle, Clock, ExternalLink, Pencil, Plus, Ticket, Trash2 } from 'lucide-react';
import { QuotaHistoryCharts, QuotaRing } from '../components/Charts';
import { ManualResourceModal } from '../components/Drawers';
import { api } from '../lib/api';
import {
  agyBucket,
  agyFamilies,
  amountText,
  antigravityStaleHint,
  availability,
  quotaObservation,
  isArchivedRow,
  blockedByText,
  BUCKET_NAMES,
  bucketName,
  claudeAccountHomeText,
  compact,
  evenUse,
  expiringResources,
  familyOf,
  fmt,
  formatDateTimeKst,
  getAntigravityAccounts,
  getClaudeAccounts,
  levelOf,
  modelQuota,
  multiAntigravity,
  multiClaude,
  partitionResources,
  percent,
  quotaLabel,
  quotaValue,
  resetCountdownText,
  RESOURCE_SCOPE_LABELS,
  RESOURCE_STATUS_LABELS,
  resourceSoonestExpiry,
  secondsToResetOf,
  serviceFull,
  soon,
  STATUSES,
  unitLabel,
  usable,
  when,
} from '../lib/format';
import { providerFor, providerNotice as providerNoticeText } from '../lib/providerStatus';
import type {
  LimitRow,
  LimitsResponse,
  ProviderStatusPayload,
  ResourceGrant,
  ResourceRow,
  SourceRow,
} from '../lib/types';

function LimitRowItem({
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

      {/* Progress Bar (CSSOM width, CSP-safe; muted tone when stale) */}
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

function RouteCard({
  route,
  rows,
  low,
  now,
  sources,
  subtitle,
  extraNote,
  providerNotice,
}: {
  route: string;
  rows: LimitRow[];
  low: number;
  now: number;
  sources?: SourceRow[];
  subtitle?: string;
  extraNote?: string;
  /** The provider's own status page reports a problem for this service. */
  providerNotice?: string | null;
}) {
  const activeRows = rows.filter((r) => !isArchivedRow(r));
  const archivedRows = rows.filter((r) => isArchivedRow(r));
  const tightest = quotaObservation(activeRows);
  const common = activeRows.filter((r) => !modelQuota(r));
  const perModel = activeRows.filter((r) => modelQuota(r));

  const isAgy = familyOf(route) === 'antigravity';
  const agyFamilyGroups = isAgy ? agyFamilies(common) : null;
  const primaryRows = agyFamilyGroups ? agyFamilyGroups.flatMap((g) => g.rows) : common;

  // Consolidate identical checked timestamp & uniform stale state to the card header
  const checkedTimes = primaryRows.map((r) => r.checked).filter((t): t is number => Boolean(t));
  const sharedChecked =
    checkedTimes.length > 0 && Math.max(...checkedTimes) - Math.min(...checkedTimes) < 60
      ? Math.max(...checkedTimes)
      : null;
  const allPrimaryStale = primaryRows.length > 0 && primaryRows.every((r) => r.status === 'stale');

  const agyHint =
    isAgy && common.some((r) => r.status === 'stale')
      ? antigravityStaleHint(sources, Math.max(0, ...common.map((r) => r.checked || 0)) || null)
      : null;

  const tightestWindowLabel = tightest
    ? isAgy && agyBucket(tightest.bucket)
      ? `${agyBucket(tightest.bucket)!.family} ${agyBucket(tightest.bucket)!.window}`
      : bucketName(tightest)
    : '';

  return (
    <article className="limit-card card p-4 space-y-3" data-route={route}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <QuotaRing row={tightest} low={low} size={42} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="truncate text-[14px] font-semibold text-[var(--text)]">{serviceFull(route)}</h3>
              {allPrimaryStale && <span className="badge badge-mid">오래된 값</span>}
              {providerNotice && <span className="badge badge-mid provider-notice">{providerNotice}</span>}
            </div>
            <p className="truncate text-[11px] text-[var(--muted)]">
              {subtitle || (activeRows.length > 0 ? `${activeRows.length}개 활성 한도 창` : '수집된 활성 한도 창 없음')}
              {sharedChecked ? ` · 확인 ${when(sharedChecked)}` : ''}
            </p>
          </div>
        </div>
        {agyFamilyGroups && agyFamilyGroups.length > 1 ? (
          <div className="text-right shrink-0">
            <div className="text-[11px] text-[var(--muted)]">
              모델군별 잔여
            </div>
            <div className={`text-[13px] font-semibold tabular ${allPrimaryStale ? 'text-[var(--text-secondary)]' : ''}`}>
              {agyFamilyGroups
                .slice(0, 2)
                .map((g) => `${g.shortName} ${g.tightest ? quotaValue(g.tightest) + (g.tightest.status === 'stale' ? ' (이전 값)' : '') : '미확인'}`)
                .join(' · ')}
            </div>
          </div>
        ) : (
          tightest && (
            <div className="text-right shrink-0">
              <div className="text-[11px] text-[var(--muted)]">
                {tightest.status === 'stale' ? '이전 가용' : '현재 가용'} · {tightestWindowLabel}
              </div>
              <div
                className={`text-[16px] font-semibold tabular ${
                  tightest.status === 'stale' ? 'text-[var(--text-secondary)]' : ''
                }`}
              >
                {quotaValue(tightest)}
              </div>
            </div>
          )
        )}
      </div>

      {extraNote && (
        <div className="rounded-lg border border-[var(--accent)]/30 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11px] text-[var(--text)]">
          {extraNote}
        </div>
      )}

      {agyHint && (
        <div className="rounded-lg border border-[var(--mid)]/35 bg-[var(--mid-soft)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
          {agyHint}
        </div>
      )}

      {primaryRows.length === 0 && perModel.length === 0 ? (
        <p className="text-[12px] text-[var(--muted)]">아직 수신된 원본 한도 값이 없습니다.</p>
      ) : agyFamilyGroups ? (
        <div className="space-y-3">
          {agyFamilyGroups.map((fam) => (
            <div key={fam.family} className="card-subtle p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-[var(--text)]">{fam.family}</span>
                {fam.tightest && (
                  <span className="text-[11px] font-medium tabular text-[var(--text-secondary)]">
                    최소 {quotaValue(fam.tightest)}
                  </span>
                )}
              </div>
              <div className="space-y-2.5">
                {fam.rows.map((row) => {
                  const info = agyBucket(row.bucket);
                  const rowLabel = info
                    ? `${info.window}${info.suffix ? ` · ${info.suffix}` : ''}`
                    : bucketName(row);
                  return (
                    <LimitRowItem
                      key={`${row.route}:${row.bucket}`}
                      row={row}
                      low={low}
                      now={now}
                      labelOverride={rowLabel}
                      hideSharedChecked={sharedChecked != null}
                      hideUniformStaleBadge={allPrimaryStale}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          {primaryRows.map((row) => (
            <LimitRowItem
              key={`${row.route}:${row.bucket}`}
              row={row}
              low={low}
              now={now}
              hideSharedChecked={sharedChecked != null}
              hideUniformStaleBadge={allPrimaryStale}
            />
          ))}
        </div>
      )}

      {perModel.length > 0 && (
        <details className="border-t border-[var(--border)] pt-2.5">
          <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--text-secondary)]">
            모델별 세부 한도 ({perModel.length})
          </summary>
          <div className="mt-3 space-y-3">
            {perModel.map((row) => (
              <LimitRowItem key={`${row.route}:${row.bucket}`} row={row} low={low} now={now} />
            ))}
          </div>
        </details>
      )}

      {archivedRows.length > 0 && (
        <details className="border-t border-[var(--border)] pt-2.5">
          <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--muted)]">
            이전 · 생략된 한도 창 ({archivedRows.length})
          </summary>
          <div className="mt-3 space-y-3 opacity-85">
            {archivedRows.map((row) => (
              <LimitRowItem key={`${row.route}:${row.bucket}`} row={row} low={low} now={now} />
            ))}
          </div>
        </details>
      )}
    </article>
  );
}

function grantTargetLabel(grant: ResourceGrant): string {
  if (grant.targets && grant.targets.length > 0) {
    return grant.targets.map((t) => BUCKET_NAMES[t] || t).join(' · ');
  }
  if (grant.scope && RESOURCE_SCOPE_LABELS[grant.scope]) return RESOURCE_SCOPE_LABELS[grant.scope];
  return grant.scope || '전체 한도';
}

function ResourceCard({
  res,
  now,
  deletingId,
  onEdit,
  onDelete,
}: {
  res: ResourceRow;
  now: number;
  deletingId: string | null;
  onEdit: (res: ResourceRow) => void;
  onDelete: (res: ResourceRow) => void;
}) {
  const expiryInfo = resourceSoonestExpiry(res, now);
  const soonestLeft = expiryInfo.expires != null ? expiryInfo.expires - now : null;
  const expiringSoon = soonestLeft != null && soonestLeft > 0 && soonestLeft <= 86400;
  const expiringWeek = soonestLeft != null && soonestLeft > 86400 && soonestLeft <= 7 * 86400;
  const isExpired = res.status === 'expired' || (soonestLeft != null && soonestLeft <= 0);
  const statusLabel = RESOURCE_STATUS_LABELS[res.status || ''] || (res.origin === 'manual' ? '수동 기록' : '자동 확인');
  const statusCls =
    res.status === 'error' || res.status === 'conflict' || isExpired
      ? 'badge-low'
      : res.status === 'stale' || res.status === 'previous_account'
        ? 'badge-mid'
        : res.origin === 'manual'
          ? 'badge-accent'
          : 'badge-neutral';

  const cond = res.usage_conditions;
  const sortedGrants = [...(res.grants || [])].sort((a, b) => {
    const ae = a.expires != null && a.expires > now ? a.expires : Number.MAX_SAFE_INTEGER;
    const be = b.expires != null && b.expires > now ? b.expires : Number.MAX_SAFE_INTEGER;
    return ae - be;
  });

  return (
    <div
      className={`card-subtle p-3.5 flex flex-col justify-between gap-2.5 ${
        expiringSoon ? 'border-[var(--low)]/50 bg-[var(--low-soft)]/40' : expiringWeek ? 'border-[var(--mid)]/50' : ''
      }`}
    >
      <div className="space-y-2">
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] text-[var(--muted)]">{serviceFull(res.route)}</div>
            <div className="flex items-center gap-1.5">
              {res.kind === 'reset' && <Ticket className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
              <span className="truncate text-[13px] font-semibold">{res.label}</span>
            </div>
          </div>
          <span className={`badge shrink-0 ${statusCls}`}>{statusLabel}</span>
        </div>

        {/* Amount + Unit + Burn Rate */}
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[20px] font-semibold tabular">
              {amountText(res.amount, res.unit)}
            </span>
            {unitLabel(res.unit) && (
              <span className="text-[12px] text-[var(--muted)]">{unitLabel(res.unit)}</span>
            )}
            {res.unit === 'minor' && (res.amount ?? 0) > 0 && (
              <span className="text-[11px] text-[var(--muted)]">통화 미확인</span>
            )}
            {res.reported_total != null && res.amount != null && res.reported_total > res.amount && (
              <span className="text-[11px] text-[var(--muted)] tabular">
                (전체 {amountText(res.reported_total, res.unit)})
              </span>
            )}
          </div>
          {res.rate_per_hour != null && res.rate_per_hour > 0 && (
            <span className="text-[11px] text-[var(--text-secondary)] tabular">
              시간당 {amountText(res.rate_per_hour, res.unit)} 소진
            </span>
          )}
        </div>

        {/* Soonest Expiry Highlight */}
        {expiryInfo.expires != null ? (
          <div
            className={`flex flex-wrap items-center justify-between gap-1.5 rounded-md px-2 py-1 text-[11px] tabular ${
              isExpired
                ? 'bg-[var(--low-soft)] text-[var(--low)]'
                : expiringSoon
                  ? 'bg-[var(--low-soft)] text-[var(--low)] font-semibold'
                  : expiringWeek
                    ? 'bg-[var(--mid-soft)] text-[var(--mid)] font-medium'
                    : 'bg-[var(--surface)] border border-[var(--border)] text-[var(--text-secondary)]'
            }`}
          >
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3 w-3 shrink-0" />
              {expiryInfo.isPartial ? '가장 빠른 만료' : '만료'} {formatDateTimeKst(expiryInfo.expires)}
            </span>
            <span className="font-semibold">
              {isExpired ? '만료됨' : `${soon(soonestLeft)} 남음`}
            </span>
          </div>
        ) : (
          <div className="text-[11px] text-[var(--muted)]">
            {res.scope && RESOURCE_SCOPE_LABELS[res.scope] ? RESOURCE_SCOPE_LABELS[res.scope] : '만료 기한 미제공'}
            {res.model ? ` · ${res.model}` : ''}
          </div>
        )}

        {/* Individual Reset Grants Breakdown (P0 fix!) */}
        {sortedGrants.length > 0 && (
          <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              보유 초기화권 상세 ({sortedGrants.length}건)
            </div>
            <ul className="space-y-1">
              {sortedGrants.map((g, idx) => {
                const gLeft = g.expires != null ? g.expires - now : null;
                const gExpired = gLeft != null && gLeft <= 0;
                const gSoon = gLeft != null && gLeft > 0 && gLeft <= 86400;
                const gFutureStart = g.starts != null && g.starts > now;
                return (
                  <li
                    key={g.id || idx}
                    className={`rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-[11px] ${
                      gExpired ? 'opacity-60' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--text)]">
                        {g.amount}회 · {grantTargetLabel(g)}
                      </span>
                      <span
                        className={`tabular font-medium ${
                          gExpired
                            ? 'text-[var(--muted)] line-through'
                            : gSoon
                              ? 'text-[var(--low)]'
                              : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        {g.expires != null
                          ? gExpired
                            ? '만료'
                            : `${formatDateTimeKst(g.expires)} (${soon(gLeft)})`
                          : '만료일 미제공'}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--muted)]">
                      {gFutureStart && <span>시작 {formatDateTimeKst(g.starts)}</span>}
                      {g.paused && <span className="text-[var(--mid)]">일시 중지</span>}
                      {g.usable === true && <span className="text-[var(--ok)]">지금 사용 가능</span>}
                      {g.usable === false && g.requires_limit && <span>한도 도달 시 사용 가능</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* Cooldown / Usage Conditions / Warnings */}
        {res.cooldown_until != null && res.cooldown_until > now && (
          <p className="text-[11px] text-[var(--mid)] tabular">
            재사용 대기: {formatDateTimeKst(res.cooldown_until)}까지 ({soon(res.cooldown_until - now)})
          </p>
        )}

        {cond && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)] border-t border-[var(--border)] pt-2">
            {cond.enabled === false && <span className="badge badge-mid">추가 사용 꺼짐</span>}
            {cond.enabled === true && <span className="badge badge-ok">추가 사용 켜짐</span>}
            {cond.spend_unlimited ? (
              <span>지출 한도 무제한</span>
            ) : cond.spend_remaining != null ? (
              <span className="tabular">
                남은 지출 한도 {amountText(cond.spend_remaining, res.unit)} {res.unit}
              </span>
            ) : null}
          </div>
        )}

        {res.conflicts_with_auto && (
          <p className="text-[11px] text-[var(--mid)]">자동 수집 값과 수동 기록이 다릅니다.</p>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2 text-[11px] text-[var(--muted)]">
        <span className="truncate">
          {res.checked ? `확인 ${when(res.checked)}` : '확인 시각 없음'}
        </span>
        <div className="flex items-center gap-1 shrink-0">
          {res.check_url && (
            <a
              href={res.check_url}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-ghost h-6 px-1.5 text-[11px]"
              title="공식 페이지에서 확인"
            >
              확인
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
          {res.origin === 'manual' && (
            <>
              <button
                type="button"
                onClick={() => onEdit(res)}
                className="btn btn-ghost h-6 w-6 p-0"
                aria-label="수정"
              >
                <Pencil className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={deletingId === res.id}
                onClick={() => onDelete(res)}
                className="btn btn-ghost h-6 w-6 p-0 text-[var(--low)]"
                aria-label="삭제"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function QuotaView({
  limits,
  providerStatus,
  onReload,
}: {
  limits: LimitsResponse | null;
  providerStatus?: ProviderStatusPayload | null;
  onReload: () => void;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ResourceRow | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Live 1-minute tick so countdowns update smoothly between server polls
  const [tickNow, setTickNow] = useState(() => Date.now() / 1000);

  useEffect(() => {
    const id = setInterval(() => setTickNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  if (!limits) {
    return (
      <section id="view-quota" data-view="quota" className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card h-44 animate-pulse bg-[var(--surface-2)]" />
        ))}
      </section>
    );
  }

  const low = limits.low_percent ?? 15;
  const hideSeconds = (limits.quota_hide_days ?? 7) * 86400;
  // Prefer server clock when recently fetched, advancing with client wall-clock ticks
  const now = limits.now != null ? Math.max(limits.now, tickNow) : tickNow;

  const noticeFor = (route: string) => providerNoticeText(providerFor(providerStatus, route)?.state);

  const byRoute = new Map<string, LimitRow[]>();
  for (const row of limits.limits || []) {
    const arr = byRoute.get(row.route) || [];
    arr.push(row);
    byRoute.set(row.route, arr);
  }

  const isDormant = (rows: LimitRow[]) => {
    if (!rows.length) return true;
    if (rows.every((r) => r.status === 'ended')) return true;
    const newest = Math.max(0, ...rows.map((r) => r.checked || 0));
    return newest > 0 && now - newest > hideSeconds;
  };

  const activeRoutes = [...byRoute.keys()].filter((r) => !isDormant(byRoute.get(r) || []));
  const dormantRoutes = [...byRoute.keys()].filter((r) => isDormant(byRoute.get(r) || []));
  const resourceItems: ResourceRow[] = Array.isArray(limits.resources)
    ? limits.resources
    : limits.resources?.items || [];

  const expiringAlerts = expiringResources(resourceItems, now, 86400);
  const { primary: primaryResources, reference: referenceResources } = partitionResources(resourceItems, now);

  // Next reset schedule across all active common windows
  const upcomingResets = activeRoutes
    .flatMap((route) => (byRoute.get(route) || []).filter((r) => !isArchivedRow(r) && !modelQuota(r)))
    .map((row) => ({ row, sec: secondsToResetOf(row, now) }))
    .filter((x) => x.sec != null && x.sec > 0 && x.row.status !== 'ended')
    .sort((a, b) => (a.sec ?? Infinity) - (b.sec ?? Infinity))
    .slice(0, 6);

  // Multi-account grouping & cross-account availability hint (Claude + Antigravity)
  const claudeRoutes = activeRoutes.filter((r) => familyOf(r) === 'claude-code');
  const agyRoutes = activeRoutes.filter((r) => familyOf(r) === 'antigravity');
  const claudeAccounts = new Map(getClaudeAccounts().map((a) => [a.route, a]));
  const agyAccounts = new Map(getAntigravityAccounts().map((a) => [a.route, a]));
  const isMultiClaudeGroup = multiClaude() && claudeRoutes.length > 1;
  const isMultiAgyGroup = multiAntigravity() && agyRoutes.length > 1;
  const groupedSet = new Set([
    ...(isMultiClaudeGroup ? claudeRoutes : []),
    ...(isMultiAgyGroup ? agyRoutes : []),
  ]);
  const ungroupedRoutes = activeRoutes.filter((r) => !groupedSet.has(r));
  const healthyLabelsFor = (routes: string[], map: Map<string, { label: string }>) =>
    routes
      .map((r) => ({ route: r, avail: availability((byRoute.get(r) || []).filter((x) => !isArchivedRow(x))) }))
      .filter((x) => x.avail && usable(x.avail) > low)
      .map((x) => ({ route: x.route, label: map.get(x.route)?.label || serviceFull(x.route), rem: usable(x.avail!) }));
  const healthyClaudeLabels = isMultiClaudeGroup ? healthyLabelsFor(claudeRoutes, claudeAccounts) : [];
  const healthyAgyLabels = isMultiAgyGroup ? healthyLabelsFor(agyRoutes, agyAccounts) : [];

  const handleDeleteResource = async (res: ResourceRow) => {
    setDeletingId(res.id);
    try {
      await api(
        `/api/resources/manual/${encodeURIComponent(res.id)}`,
        { revision: res.revision ?? 1 },
        { method: 'DELETE' }
      );
      onReload();
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section id="view-quota" data-view="quota" className="space-y-6">
      {/* 24h Expiring Resource Alert Banner */}
      {expiringAlerts.length > 0 && (
        <div
          role="status"
          className="card border-[var(--low)]/50 bg-[var(--low-soft)] p-3.5 flex flex-wrap items-start gap-2.5 text-[13px]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--low)]" />
          <div className="space-y-1">
            <div className="font-semibold text-[var(--low)]">
              24시간 이내 만료 예정 자원 {expiringAlerts.length}건
            </div>
            <ul className="space-y-0.5 text-[12px] text-[var(--text)]">
              {expiringAlerts.map((a) => (
                <li key={a.resource.id} className="tabular">
                  <strong>{serviceFull(a.resource.route)} · {a.resource.label}</strong>
                  {a.grantAmount != null ? ` (${amountText(a.grantAmount, a.resource.unit)}${a.resource.unit === 'count' ? '회' : ` ${a.resource.unit}`})` : ''}
                  {' — '}
                  {formatDateTimeKst(a.expires)} 만료 ({soon(a.secondsLeft)} 남음)
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Next Reset Schedule Timeline */}
      {upcomingResets.length > 0 && (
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
              const val = usable(row);
              const lvl = row.remaining == null ? 'neutral' : levelOf(val, low);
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
                      lvl === 'low' ? 'badge-low' : lvl === 'mid' ? 'badge-mid' : 'badge-ok'
                    }`}
                  >
                    {quotaValue(row)}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Active Quota Cards */}
      <div id="limits" className="space-y-4">
        {isMultiClaudeGroup && (
          <section className="card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-[14px] font-semibold">Anthropic / Claude Code ({claudeRoutes.length}개 계정)</h2>
                <p className="text-[11px] text-[var(--muted)]">
                  다중 계정의 한도와 사용 가능한 계정을 함께 비교합니다.
                </p>
              </div>
              {healthyClaudeLabels.length > 0 && (
                <span className="badge badge-ok">
                  여유 계정: {healthyClaudeLabels.map((h) => `${h.label} (${percent(h.rem)})`).join(', ')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {claudeRoutes.map((route) => {
                const rows = byRoute.get(route) || [];
                const acct = claudeAccounts.get(route);
                const homeText = claudeAccountHomeText(acct);
                const avail = availability(rows.filter((x) => !isArchivedRow(x)));
                const others = healthyClaudeLabels.filter((h) => h.route !== route);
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
                    subtitle={homeText ? `인증 위치: ${homeText}` : undefined}
                    extraNote={note}
                    providerNotice={noticeFor(route)}
                  />
                );
              })}
            </div>
          </section>
        )}

        {isMultiAgyGroup && (
          <section className="card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-[14px] font-semibold">Google / Antigravity ({agyRoutes.length}개 계정)</h2>
                <p className="text-[11px] text-[var(--muted)]">
                  다중 계정의 한도와 사용 가능한 계정을 함께 비교합니다.
                </p>
              </div>
              {healthyAgyLabels.length > 0 && (
                <span className="badge badge-ok">
                  여유 계정: {healthyAgyLabels.map((h) => `${h.label} (${percent(h.rem)})`).join(', ')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {agyRoutes.map((route) => {
                const rows = byRoute.get(route) || [];
                const acct = agyAccounts.get(route);
                const homeText = claudeAccountHomeText(acct);
                const avail = availability(rows.filter((x) => !isArchivedRow(x)));
                const others = healthyAgyLabels.filter((h) => h.route !== route);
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
                    sources={limits.sources}
                    subtitle={homeText ? `인증 위치: ${homeText}` : undefined}
                    extraNote={note}
                    providerNotice={noticeFor(route)}
                  />
                );
              })}
            </div>
          </section>
        )}

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {ungroupedRoutes.map((route) => (
            <RouteCard
              key={route}
              route={route}
              rows={byRoute.get(route) || []}
              low={low}
              now={now}
              sources={limits.sources}
              providerNotice={noticeFor(route)}
            />
          ))}

          {dormantRoutes.length > 0 && (
            <details className="quota-dormant card p-4 lg:col-span-2">
              <summary className="cursor-pointer select-none text-[13px] font-medium text-[var(--text-secondary)]">
                관측 중단 · 종료된 구독 ({dormantRoutes.length})
              </summary>
              <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
                {dormantRoutes.map((route) => (
                  <RouteCard
                    key={route}
                    route={route}
                    rows={byRoute.get(route) || []}
                    low={low}
                    now={now}
                    sources={limits.sources}
                  />
                ))}
              </div>
            </details>
          )}
        </div>
      </div>

      {/* Credits, Reset Grants & Manual Resources */}
      <section className="card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[14px] font-semibold">추가 크레딧 · 초기화권 · 수동 자원</h2>
            <p className="text-[12px] text-[var(--muted)]">
              자동 수집된 크레딧·초기화권(개별 만료일 포함)과 수동 자원을 가장 빠른 만료일 순으로 추적합니다.
            </p>
          </div>
          <button
            id="btn-add-resource"
            type="button"
            onClick={() => {
              setEditing(null);
              setModalOpen(true);
            }}
            className="btn btn-primary h-8 text-[12px]"
          >
            <Plus className="h-3.5 w-3.5" />
            자원 추가
          </button>
        </div>

        {primaryResources.length === 0 ? (
          <p className="text-[12px] text-[var(--muted)]">현재 활성 상태인 추가 크레딧·초기화권이 없습니다.</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {primaryResources.map((res) => (
              <ResourceCard
                key={res.id}
                res={res}
                now={now}
                deletingId={deletingId}
                onEdit={(r) => {
                  setEditing(r);
                  setModalOpen(true);
                }}
                onDelete={(r) => void handleDeleteResource(r)}
              />
            ))}
          </div>
        )}

        {referenceResources.length > 0 && (
          <details className="border-t border-[var(--border)] pt-3">
            <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--muted)] hover:text-[var(--text)]">
              참고 · 만료 · 0잔액 · 지출 한도 자원 ({referenceResources.length})
            </summary>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 opacity-85">
              {referenceResources.map((res) => (
                <ResourceCard
                  key={res.id}
                  res={res}
                  now={now}
                  deletingId={deletingId}
                  onEdit={(r) => {
                    setEditing(r);
                    setModalOpen(true);
                  }}
                  onDelete={(r) => void handleDeleteResource(r)}
                />
              ))}
            </div>
          </details>
        )}
      </section>

      <ManualResourceModal
        open={modalOpen}
        editing={editing}
        onClose={() => setModalOpen(false)}
        onSaved={onReload}
      />
    </section>
  );
}
