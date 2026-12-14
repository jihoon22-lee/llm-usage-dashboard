import { useState } from 'react';
import { compact, fmt, groupSlots, niceStep, seriesDisplayLabel, total, usd } from '../../lib/format';
import { getSeriesColors } from '../../lib/theme';
import type { TokenMetrics, UsageSeriesPoint } from '../../lib/types';

export interface StackedBarChartProps {
  series: UsageSeriesPoint[];
  compareSeries?: { time: string; compared_time: string; values: Record<string, TokenMetrics> }[] | null;
  compareLabel?: string;
  labels: string[];
  group: string;
  granularity?: string;
  metric: 'tokens' | 'cost' | 'requests';
  chartType: 'bar' | 'line';
  hiddenLabels: Set<string>;
  onToggleLabel?: (label: string) => void;
  onSelectTime?: (isoTime: string) => void;
}

export function StackedBarChart({
  series,
  compareSeries,
  compareLabel,
  labels,
  group,
  granularity = 'day',
  metric,
  chartType,
  hiddenLabels,
  onToggleLabel,
  onSelectTime,
}: StackedBarChartProps) {
  const [hovered, setHovered] = useState<number | null>(null);
  const palette = getSeriesColors();
  const slots = groupSlots(group, labels);
  const colorOf = (label: string, idx: number) => palette[(slots[label] ?? idx) % palette.length];
  const visibleLabels = labels.filter((l) => !hiddenLabels.has(l));

  const valOf = (entry: TokenMetrics | undefined) => {
    if (!entry) return 0;
    if (metric === 'cost') return entry.cost || 0;
    if (metric === 'requests') return entry.requests || 0;
    return total(entry);
  };

  const totals = series.map((pt) => visibleLabels.reduce((s, l) => s + valOf(pt.values[l]), 0));
  const compareTotals = compareSeries
    ? series.map((_, i) => {
        const cpt = compareSeries[i];
        return cpt ? visibleLabels.reduce((s, l) => s + valOf(cpt.values[l]), 0) : 0;
      })
    : null;
  const rawMax = Math.max(1, ...totals, ...(compareTotals || [0]));
  const step = niceStep(rawMax);
  const yMax = Math.ceil(rawMax / step) * step;

  const W = 760;
  const H = 240;
  const padL = 56;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const yOf = (v: number) => padT + plotH - (v / Math.max(yMax, 1e-9)) * plotH;
  const colW = series.length ? plotW / series.length : plotW;
  const barW = Math.max(3, Math.min(34, colW * 0.68));
  const ticks = [0, step, step * 2, step * 3, step * 4].filter((v) => v <= yMax + 1e-6);

  const fmtAxis = (v: number) => (metric === 'cost' ? usd(v) : compact(v));
  const fmtX = (iso: string) => (granularity === 'hour' && iso.includes('T') ? iso.slice(11, 16) : iso.slice(5, 10));
  const labelStride = Math.max(1, Math.ceil(series.length / 8));

  const hoveredPoint = hovered != null ? series[hovered] : null;
  const hoveredCompareVal = hovered != null && compareTotals ? compareTotals[hovered] : null;

  return (
    <div className="space-y-3">
      <div className="relative">
        <div id="chart" className="w-full overflow-hidden">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="w-full h-auto"
            role="img"
            aria-label="기간별 사용량 차트"
            onMouseLeave={() => setHovered(null)}
          >
            {ticks.map((t) => (
              <g key={t}>
                <line x1={padL} x2={W - padR} y1={yOf(t)} y2={yOf(t)} className="chart-grid" />
                <text x={padL - 8} y={yOf(t) + 4} textAnchor="end" className="chart-axis">
                  {fmtAxis(t)}
                </text>
              </g>
            ))}

            {chartType === 'bar'
              ? series.map((pt, i) => {
                  const x = padL + i * colW + (colW - barW) / 2;
                  let acc = 0;
                  const segs = visibleLabels
                    .map((label, li) => {
                      const v = valOf(pt.values[label]);
                      if (v <= 0) return null;
                      const lo = acc;
                      acc += v;
                      const top = yOf(acc);
                      const height = Math.max(1, yOf(lo) - top);
                      return { label, color: colorOf(label, li), top, height };
                    })
                    .filter(Boolean) as { label: string; color: string; top: number; height: number }[];
                  return (
                    <g
                      key={pt.time}
                      onMouseEnter={() => setHovered(i)}
                      onClick={() => onSelectTime?.(pt.time)}
                      className="cursor-pointer"
                    >
                      <rect x={padL + i * colW} y={padT} width={colW} height={plotH} fill="transparent" />
                      {segs.map((s, k) => {
                        const gap = k < segs.length - 1 ? Math.min(1.5, s.height / 2) : 0;
                        return (
                          <rect
                            key={s.label}
                            x={x}
                            y={s.top + gap}
                            width={barW}
                            height={Math.max(1, s.height - gap)}
                            rx={k === segs.length - 1 ? 2 : 0}
                            fill={s.color}
                            opacity={hovered == null || hovered === i ? 1 : 0.45}
                          />
                        );
                      })}
                      {(i % labelStride === 0 || i === series.length - 1) && (
                        <text x={x + barW / 2} y={H - 10} textAnchor="middle" className="chart-axis">
                          {fmtX(pt.time)}
                        </text>
                      )}
                    </g>
                  );
                })
              : (
                <>
                  {hovered != null && (
                    <line
                      x1={padL + (hovered + 0.5) * colW}
                      x2={padL + (hovered + 0.5) * colW}
                      y1={padT}
                      y2={padT + plotH}
                      stroke="var(--border-strong)"
                      strokeWidth={1}
                      strokeDasharray="3 3"
                    />
                  )}
                  {visibleLabels.map((label, li) => {
                    const coords = series.map((pt, i) => {
                      const x = padL + (i + 0.5) * colW;
                      const y = yOf(valOf(pt.values[label]));
                      return `${x.toFixed(1)},${y.toFixed(1)}`;
                    });
                    if (!coords.length) return null;
                    return (
                      <g key={label}>
                        <path
                          d={'M' + coords.join(' L')}
                          fill="none"
                          stroke={colorOf(label, li)}
                          strokeWidth={2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        {hovered != null && (
                          <circle
                            cx={padL + (hovered + 0.5) * colW}
                            cy={yOf(valOf(series[hovered]?.values[label]))}
                            r={3.5}
                            fill={colorOf(label, li)}
                            stroke="var(--surface)"
                            strokeWidth={1.5}
                          />
                        )}
                      </g>
                    );
                  })}
                  {series.map((pt, i) => (
                    <g
                      key={pt.time}
                      onMouseEnter={() => setHovered(i)}
                      onClick={() => onSelectTime?.(pt.time)}
                      className="cursor-pointer"
                    >
                      <rect x={padL + i * colW} y={padT} width={colW} height={plotH} fill="transparent" />
                      {(i % labelStride === 0 || i === series.length - 1) && (
                        <text x={padL + (i + 0.5) * colW} y={H - 10} textAnchor="middle" className="chart-axis">
                          {fmtX(pt.time)}
                        </text>
                      )}
                    </g>
                  ))}
                </>
              )}

            {compareTotals && compareTotals.length > 0 && (
              <path
                d={
                  'M' +
                  compareTotals
                    .map((v, i) => `${(padL + (i + 0.5) * colW).toFixed(1)},${yOf(v).toFixed(1)}`)
                    .join(' L')
                }
                fill="none"
                stroke="var(--muted)"
                strokeWidth={1.6}
                strokeDasharray="4 3"
                pointerEvents="none"
              />
            )}
          </svg>
        </div>

        {hoveredPoint && (
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-[12px] tabular">
            <span className="font-medium text-[var(--text)]">{hoveredPoint.time.slice(0, 16).replace('T', ' ')}</span>
            <span className="text-[var(--text-secondary)]">
              합계 {metric === 'cost' ? usd(totals[hovered!]) : fmt(totals[hovered!])}
            </span>
            {hoveredCompareVal != null && (
              <span className="text-[var(--muted)]">
                {compareLabel || '비교'} {metric === 'cost' ? usd(hoveredCompareVal) : fmt(hoveredCompareVal)}
              </span>
            )}
            {visibleLabels.slice(0, 5).map((l, li) => {
              const v = valOf(hoveredPoint.values[l]);
              if (!v) return null;
              return (
                <span key={l} className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorOf(l, li) }} />
                  {seriesDisplayLabel(l, group)} {metric === 'cost' ? usd(v) : compact(v)}
                </span>
              );
            })}
            {onSelectTime && granularity !== 'hour' && (
              <span className="ml-auto text-[11px] text-[var(--muted)]">클릭하여 해당 일자 상세 보기</span>
            )}
          </div>
        )}
      </div>

      {labels.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {labels.map((label, idx) => {
            const hidden = hiddenLabels.has(label);
            return (
              <button
                key={label}
                type="button"
                onClick={() => onToggleLabel?.(label)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-opacity cursor-pointer ${
                  hidden
                    ? 'border-[var(--border)] bg-transparent text-[var(--muted)] opacity-50 line-through'
                    : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text)]'
                }`}
              >
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorOf(label, idx) }} />
                {seriesDisplayLabel(label, group)}
              </button>
            );
          })}
          {compareTotals && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-[var(--border-strong)] px-2.5 py-0.5 text-[11px] text-[var(--muted)]">
              <span className="h-0.5 w-3 border-t border-dashed border-[var(--muted)]" />
              {compareLabel || '비교 기간 합계'}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
