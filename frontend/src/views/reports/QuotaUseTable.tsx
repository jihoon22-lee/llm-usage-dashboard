import { beforeReset, formatHours, quotaLabel, when } from '../../lib/format';
import type { ReportQuotaUseRow } from '../../lib/types';

export function QuotaUseTable({
  rows,
  fromTs,
  durationHours,
}: {
  rows: ReportQuotaUseRow[];
  fromTs?: number | null | undefined;
  durationHours?: number;
}) {
  if (!rows.length) return null;
  return (
    <details className="border-t border-[var(--border)] pt-2.5">
      <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--text-secondary)]">
        한도 활용 · 소진 내역 ({rows.length}개 창{fromTs ? ` · ${when(fromTs)} 이후` : ''})
      </summary>
      <div className="mt-2 table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>한도 창</th>
              <th className="num">관측</th>
              {durationHours != null && <th className="num">미관측</th>}
              <th className="num">0% 유지</th>
              <th className="num">소진</th>
              <th className="num">초기화 직전 평균</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((q) => (
              <tr key={`${q.route}:${q.bucket}`}>
                <td className="font-medium">{quotaLabel(q)}</td>
                <td className="num text-[var(--muted)]">{formatHours(q.observed_hours)}</td>
                {durationHours != null && (
                  <td className="num">
                    {q.observed_hours == null ? '—' : formatHours(Math.max(0, durationHours - q.observed_hours))}
                  </td>
                )}
                <td className="num">
                  {!q.observed_hours || q.zero_hours == null ? (
                    '—'
                  ) : q.zero_hours ? (
                    <span className="text-[var(--low)]">{formatHours(q.zero_hours)}</span>
                  ) : (
                    '0분'
                  )}
                </td>
                <td className="num">
                  {q.exhausted ? (
                    <span className="badge badge-low">
                      {q.exhausted}회{q.streak && q.streak >= 2 ? ` · ${q.streak}주 연속` : ''}
                    </span>
                  ) : q.exhausted == null ? (
                    '—'
                  ) : (
                    '0회'
                  )}
                </td>
                <td className="num text-[var(--muted)]">{beforeReset(q.before_reset)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
