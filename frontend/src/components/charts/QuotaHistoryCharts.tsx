import { percent, when } from '../../lib/format';
import type { LimitDecreaseRow, LimitHistoryPoint } from '../../lib/types';

export function QuotaHistoryCharts({
  history,
  decreases,
}: {
  history: LimitHistoryPoint[];
  decreases: LimitDecreaseRow[];
}) {
  const points = (history || []).filter((p) => p.remaining != null);
  const validDec = (decreases || []).filter((d) => d.decrease_pp != null);
  const maxDec = Math.max(1, ...validDec.map((d) => d.decrease_pp || 0));

  let lineSvg = <p className="text-[12px] text-[var(--muted)]">표시할 한도 관측이 없습니다.</p>;
  if (points.length > 0) {
    const first = points[0];
    const last = points[points.length - 1];
    const single = first.checked === last.checked;
    const span = single ? 1 : last.checked - first.checked;
    const low = Math.max(0, Math.floor(Math.min(...points.map((p) => p.remaining!)) - 5));
    const high = Math.min(100, Math.ceil(Math.max(...points.map((p) => p.remaining!)) + 5));
    const x = (p: LimitHistoryPoint) => (single ? 510 : 38 + ((p.checked - first.checked) / span) * 472);
    const y = (p: LimitHistoryPoint) => 104 - ((p.remaining! - low) / Math.max(1, high - low)) * 88;
    let d = '';
    points.forEach((p, i) => {
      d += `${i && !p.break_before ? 'L' : 'M'}${x(p).toFixed(1)},${y(p).toFixed(1)} `;
    });
    lineSvg = (
      <svg viewBox="0 0 560 132" className="w-full h-auto" role="img" aria-label={`잔여 한도 선 그래프 (${low}~${high}%)`}>
        <text x="0" y="18" className="chart-axis">
          {high}%
        </text>
        <text x="0" y="108" className="chart-axis">
          {low}%
        </text>
        <line x1="38" x2="510" y1="104" y2="104" className="chart-grid" />
        <path d={d} className="chart-line" />
        <circle cx={x(last)} cy={y(last)} r="3.5" fill="var(--accent)" />
        <text x="518" y={Math.max(18, y(last) + 4)} className="fill-[var(--text)] text-[11px] font-semibold tabular">
          {percent(last.remaining)}
        </text>
        {!single && (
          <text x="38" y="126" className="chart-axis">
            {when(first.checked)}
          </text>
        )}
        <text x="510" y="126" textAnchor="end" className="chart-axis">
          {when(last.checked)}
        </text>
      </svg>
    );
  }

  return (
    <div className="space-y-3 pt-2">
      {lineSvg}
      {validDec.length > 0 && (
        <svg viewBox="0 0 560 94" className="w-full h-auto" role="img" aria-label="최근 12시간 시간별 감소량">
          <text x="0" y="14" className="chart-axis">
            {maxDec.toFixed(1)}%p
          </text>
          <line x1="42" x2="520" y1="68" y2="68" className="chart-grid" />
          {decreases.map((r, i) => {
            const w = 478 / Math.max(1, decreases.length);
            const cx = 42 + (i + 0.5) * w;
            const h = r.decrease_pp != null ? Math.max(2, (r.decrease_pp / maxDec) * 50) : 0;
            const hr = new Date(r.time * 1000).toLocaleTimeString('ko-KR', {
              timeZone: 'Asia/Seoul',
              hour: '2-digit',
              hour12: false,
            });
            return (
              <g key={r.time}>
                {r.decrease_pp != null ? (
                  <rect x={cx - w * 0.3} y={68 - h} width={w * 0.6} height={h} rx={2} fill="var(--accent)">
                    <title>
                      {hr} · −{r.decrease_pp.toFixed(1)}%p ({r.observed_minutes.toFixed(0)}분 관측)
                    </title>
                  </rect>
                ) : (
                  <text x={cx} y="64" textAnchor="middle" className="chart-axis">
                    —
                  </text>
                )}
                {(i % 3 === 0 || i === decreases.length - 1) && (
                  <text x={cx} y="86" textAnchor="middle" className="chart-axis">
                    {hr}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}
