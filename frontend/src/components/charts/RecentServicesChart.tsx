import { useState } from 'react';
import { compact, groupSlots, niceStep, seriesDisplayLabel } from '../../lib/format';
import { getSeriesColors } from '../../lib/theme';

export function RecentServicesChart({
  days,
  services,
  onSelectRoute,
}: {
  days: string[];
  services: { route: string; tokens: number; values: number[] }[];
  onSelectRoute?: (route: string) => void;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  if (!days.length || !services.length) {
    return <p className="text-[12px] text-[var(--muted)]">최근 30일 서비스별 기록이 없습니다.</p>;
  }
  const palette = getSeriesColors();
  const routes = services.map((s) => s.route);
  const slots = groupSlots('route', routes);
  const colorOf = (route: string, idx: number) => palette[(slots[route] ?? idx) % palette.length];
  const dayTotals = days.map((_, i) => services.reduce((sum, s) => sum + (s.values[i] || 0), 0));
  const rawMax = Math.max(1, ...dayTotals);
  const step = niceStep(rawMax);
  const yMax = Math.ceil(rawMax / step) * step;

  const W = 760;
  const H = 180;
  const padL = 52;
  const padR = 12;
  const padT = 12;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const yOf = (v: number) => padT + plotH - (v / Math.max(yMax, 1e-9)) * plotH;
  const colW = plotW / days.length;
  const barW = Math.max(3, Math.min(20, colW * 0.72));
  const ticks = [0, step, step * 2, step * 3, step * 4].filter((v) => v <= yMax + 1e-6);
  const stride = Math.max(1, Math.ceil(days.length / 6));

  return (
    <div className="space-y-2.5">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto"
        role="img"
        aria-label="최근 30일 서비스별 일간 토큰 사용량"
        onMouseLeave={() => setHovered(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={padL} x2={W - padR} y1={yOf(t)} y2={yOf(t)} className="chart-grid" />
            <text x={padL - 8} y={yOf(t) + 4} textAnchor="end" className="chart-axis">
              {compact(t)}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const x = padL + i * colW + (colW - barW) / 2;
          let acc = 0;
          const segs = services
            .map((svc, si) => {
              const v = svc.values[i] || 0;
              if (v <= 0) return null;
              const lo = acc;
              acc += v;
              const top = yOf(acc);
              const height = Math.max(1, yOf(lo) - top);
              return { route: svc.route, color: colorOf(svc.route, si), top, height };
            })
            .filter(Boolean) as { route: string; color: string; top: number; height: number }[];
          return (
            <g key={d} onMouseEnter={() => setHovered(i)} className="cursor-pointer">
              <rect x={padL + i * colW} y={padT} width={colW} height={plotH} fill="transparent" />
              {segs.map((s, k) => (
                <rect
                  key={s.route}
                  x={x}
                  y={s.top}
                  width={barW}
                  height={s.height}
                  rx={k === segs.length - 1 ? 2 : 0}
                  fill={s.color}
                  opacity={hovered == null || hovered === i ? 1 : 0.45}
                />
              ))}
              {(i % stride === 0 || i === days.length - 1) && (
                <text x={x + barW / 2} y={H - 8} textAnchor="middle" className="chart-axis">
                  {d.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {hovered != null && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-[12px] tabular">
          <span className="font-medium text-[var(--text)]">{days[hovered]}</span>
          <span className="text-[var(--text-secondary)]">합계 {compact(dayTotals[hovered])}</span>
          {services.map((svc, si) => {
            const v = svc.values[hovered] || 0;
            if (!v) return null;
            return (
              <span key={svc.route} className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorOf(svc.route, si) }} />
                {seriesDisplayLabel(svc.route, 'route')} {compact(v)}
              </span>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {services.map((svc, si) => (
          <button
            key={svc.route}
            type="button"
            onClick={() => onSelectRoute?.(svc.route)}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
          >
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorOf(svc.route, si) }} />
            <span>{seriesDisplayLabel(svc.route, 'route')}</span>
            <span className="tabular text-[var(--muted)]">{compact(svc.tokens)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
