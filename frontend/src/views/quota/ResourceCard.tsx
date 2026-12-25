import { Clock, ExternalLink, Pencil, Ticket, Trash2 } from 'lucide-react';
import {
  amountText,
  BUCKET_NAMES,
  formatDateTimeKst,
  RESOURCE_SCOPE_LABELS,
  RESOURCE_STATUS_LABELS,
  resourceSoonestExpiry,
  serviceFull,
  soon,
  unitLabel,
  when,
} from '../../lib/format';
import type { ResourceGrant, ResourceRow } from '../../lib/types';

function grantTargetLabel(grant: ResourceGrant): string {
  if (grant.targets && grant.targets.length > 0) {
    return grant.targets.map((t) => BUCKET_NAMES[t] || t).join(' · ');
  }
  const mappedScope = grant.scope ? RESOURCE_SCOPE_LABELS[grant.scope] : undefined;
  if (mappedScope) return mappedScope;
  return grant.scope || '전체 한도';
}

export function ResourceCard({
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
  const ended = res.status === 'ended';
  const expiringSoon = !ended && soonestLeft != null && soonestLeft > 0 && soonestLeft <= 86400;
  const expiringWeek = !ended && soonestLeft != null && soonestLeft > 86400 && soonestLeft <= 7 * 86400;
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

  const cond = ended ? undefined : res.usage_conditions;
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

        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[20px] font-semibold tabular">{amountText(res.amount, res.unit)}</span>
            {unitLabel(res.unit) && <span className="text-[12px] text-[var(--muted)]">{unitLabel(res.unit)}</span>}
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
            <span className="font-semibold">{isExpired ? '만료됨' : `${soon(soonestLeft)} 남음`}</span>
          </div>
        ) : (
          <div className="text-[11px] text-[var(--muted)]">
            {res.scope && RESOURCE_SCOPE_LABELS[res.scope] ? RESOURCE_SCOPE_LABELS[res.scope] : '만료 기한 미제공'}
            {res.model ? ` · ${res.model}` : ''}
          </div>
        )}

        {sortedGrants.length > 0 && (
          <div className="space-y-1.5 border-t border-[var(--border)] pt-2">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              보유 초기화권 상세 ({sortedGrants.length}건)
            </div>
            <ul className="space-y-1">
              {sortedGrants.map((g, idx) => {
                const gLeft = g.expires != null ? g.expires - now : null;
                const gExpired = gLeft != null && gLeft <= 0;
                const gSoon = !ended && gLeft != null && gLeft > 0 && gLeft <= 86400;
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
                      {!ended && g.usable === true && <span className="text-[var(--ok)]">지금 사용 가능</span>}
                      {!ended && g.usable === false && g.requires_limit && <span>한도 도달 시 사용 가능</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {!ended && res.cooldown_until != null && res.cooldown_until > now && (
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

      <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2 text-[11px] text-[var(--muted)]">
        <span className="truncate">{res.checked ? `확인 ${when(res.checked)}` : '확인 시각 없음'}</span>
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
