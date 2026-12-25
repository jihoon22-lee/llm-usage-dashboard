import { QuotaRing } from '../../components/charts/QuotaRing';
import {
  agyBucket,
  agyFamilies,
  antigravityStaleHint,
  bucketName,
  familyOf,
  isArchivedRow,
  modelQuota,
  quotaObservation,
  quotaValue,
  serviceFull,
  when,
} from '../../lib/format';
import type { LimitRow, SourceRow } from '../../lib/types';
import { LimitRowItem } from './LimitRowItem';

export function RouteCard({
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
  sources?: SourceRow[] | undefined;
  subtitle?: string | undefined;
  extraNote?: string | undefined;
  providerNotice?: string | null | undefined;
}) {
  const activeRows = rows.filter((r) => !isArchivedRow(r));
  const archivedRows = rows.filter((r) => isArchivedRow(r));
  const tightest = quotaObservation(activeRows);
  const common = activeRows.filter((r) => !modelQuota(r));
  const perModel = activeRows.filter((r) => modelQuota(r));

  const isAgy = familyOf(route) === 'antigravity';
  const agyFamilyGroups = isAgy ? agyFamilies(common) : null;
  const primaryRows = agyFamilyGroups ? agyFamilyGroups.flatMap((g) => g.rows) : common;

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
            <div className="text-[11px] text-[var(--muted)]">모델군별 잔여</div>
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
