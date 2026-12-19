import { ArrowUpRight } from 'lucide-react';
import { QuotaRing } from '../../components/charts/QuotaRing';
import {
  agyBucket,
  agyFamilies,
  blockedByText,
  bucketName,
  familyOf,
  hhmmKst,
  levelOf,
  quotaObservation,
  quotaValue,
  serviceFull,
  shortResetText,
  STATUSES,
  usable,
} from '../../lib/format';
import type { LimitRow } from '../../lib/types';

export function OverviewQuotaStrip({
  activeLimitRoutes,
  lowThreshold,
  now,
  onOpenQuota,
}: {
  activeLimitRoutes: Map<string, LimitRow[]>;
  lowThreshold: number;
  now: number;
  onOpenQuota: () => void;
}) {
  if (activeLimitRoutes.size === 0) return null;

  return (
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
          const blocked = blockedByText(tightest, now);
          const exhausted = tightest.remaining != null && tightest.remaining <= 0;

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
                        {blocked ?? (exhausted ? `${winName} 소진` : winName)}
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
  );
}
