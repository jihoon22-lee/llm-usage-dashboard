import { useState } from 'react';
import {
  compact,
  fmt,
  groupSlots,
  levelOf,
  niceStep,
  percent,
  rankLevels,
  seriesDisplayLabel,
  total,
  usable,
  usd,
  when,
} from '../lib/format';
import { getSeriesColors, getTokenColors } from '../lib/theme';
import type { LimitDecreaseRow, LimitHistoryPoint, LimitRow, TokenMetrics, UsageSeriesPoint } from '../lib/types';

export function QuotaRing({ row, low = 15, size = 40 }: { row: LimitRow | null; low?: number; size?: number }) {
  if (!row || row.remaining == null) {
    return (
      <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden="true" className="shrink-0">
        <circle cx="18" cy="18" r="15.9" className="quota-ring-bg" />
      </svg>
    );
  }
  const val = Math.max(0, Math.min(100, usable(row)));
  const lvl = row.status === 'stale' ? 'stale' : levelOf(val, low);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      aria-hidden="true"
      className={`shrink-0 quota-ring-${lvl}`}
    >
      <circle cx="18" cy="18" r="15.9" className="quota-ring-bg" />
      <circle
        cx="18"
        cy="18"
        r="15.9"
        className="quota-ring-fg"
        pathLength={100}
        strokeDasharray={`${val.toFixed(1)} 100`}
        transform="rotate(-90 18 18)"
      />
    </svg>
  );
}

export function MiniSparkline({ points, label }: { points: (number | null)[]; label: string }) {
  const clean = points.map((v) => v ?? 0);
  const max = Math.max(1, ...clean);
  if (!points.length) return null;
  const w = 160;
  const h = 36;
  const step = points.length > 1 ? w / (points.length - 1) : w;
  const coords = points
    .map((v, i) => (v == null ? null : `${(i * step).toFixed(1)},${(h - 4 - (v / max) * (h - 8)).toFixed(1)}`))
    .filter(Boolean);
  if (!coords.length) return null;
  const d = 'M' + coords.join(' L');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-9 w-full overflow-visible" role="img" aria-label={label}>
      <path d={d} className="chart-line" />
    </svg>
  );
}

interface StackedBarChartProps {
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

            {/* Comparison period dashed overlay */}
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

export function DonutChart({ totals }: { totals: TokenMetrics }) {
  const palette = getTokenColors();
  const parts = [
    { key: 'uncached_input', label: '일반 입력', value: totals.uncached_input || 0, color: palette[0] },
    { key: 'cached_input', label: '캐시 읽기', value: totals.cached_input || 0, color: palette[1] },
    { key: 'output', label: '출력', value: totals.output || 0, color: palette[2] },
    { key: 'cache_creation', label: '캐시 생성', value: totals.cache_creation || 0, color: palette[3] },
    { key: 'unclassified', label: '세부 미분류', value: totals.unclassified_tokens || 0, color: 'var(--token-none)' },
  ].filter((p) => p.value > 0);

  const sum = parts.reduce((a, b) => a + b.value, 0);
  let offset = 0;

  return (
    <div id="composition" className="flex flex-col items-center gap-4 sm:flex-row">
      <svg className="donut h-36 w-36 shrink-0" viewBox="0 0 42 42" role="img" aria-label="토큰 구성 도넛 차트">
        <circle cx="21" cy="21" r="15.915" fill="none" stroke="var(--surface-2)" strokeWidth="5" />
        {sum > 0 &&
          parts.map((p) => {
            const pct = (p.value / sum) * 100;
            const dash = `${pct.toFixed(2)} ${(100 - pct).toFixed(2)}`;
            const dashOffset = 25 - offset;
            offset += pct;
            return (
              <circle
                key={p.key}
                cx="21"
                cy="21"
                r="15.915"
                fill="none"
                stroke={p.color}
                strokeWidth="5"
                strokeDasharray={dash}
                strokeDashoffset={dashOffset}
              />
            );
          })}
        <text x="21" y="20" textAnchor="middle" className="fill-[var(--text)] text-[5.5px] font-semibold tabular">
          {compact(sum)}
        </text>
        <text x="21" y="25.5" textAnchor="middle" className="fill-[var(--muted)] text-[3.4px]">
          총 토큰
        </text>
      </svg>
      <ul className="flex-1 space-y-1.5 text-[12px] w-full">
        {parts.length === 0 ? (
          <li className="text-[var(--muted)]">표시할 토큰이 없습니다.</li>
        ) : (
          parts.map((p) => (
            <li key={p.key} className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                <span className="h-2.5 w-2.5 rounded-xs" style={{ backgroundColor: p.color }} />
                {p.label}
              </span>
              <span className="tabular font-medium text-[var(--text)]">
                {compact(p.value)} <span className="text-[var(--muted)]">({percent((p.value / sum) * 100)})</span>
              </span>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}

export function RankingBars({
  items,
  onSelect,
}: {
  items: { key: string; label: string; value: number; sub?: string }[];
  onSelect?: (key: string) => void;
}) {
  const max = Math.max(1, ...items.map((i) => i.value));
  const palette = getSeriesColors();
  return (
    <div id="ranking" className="space-y-2.5">
      {items.length === 0 ? (
        <p className="text-[12px] text-[var(--muted)]">기록된 항목이 없습니다.</p>
      ) : (
        items.slice(0, 8).map((item, idx) => {
          const pct = Math.max(2, (item.value / max) * 100);
          return (
            <div key={item.key} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                {onSelect ? (
                  <button
                    type="button"
                    onClick={() => onSelect(item.key)}
                    className="truncate font-medium text-[var(--text)] hover:text-[var(--accent)] cursor-pointer bg-transparent border-0 p-0 text-left"
                  >
                    {item.label}
                  </button>
                ) : (
                  <span className="truncate font-medium text-[var(--text)]">{item.label}</span>
                )}
                <span className="shrink-0 tabular text-[var(--text-secondary)]">
                  {compact(item.value)}
                  {item.sub ? ` · ${item.sub}` : ''}
                </span>
              </div>
              <svg viewBox="0 0 100 6" preserveAspectRatio="none" className="h-1.5 w-full rounded-full overflow-hidden">
                <rect x="0" y="0" width="100" height="6" rx="3" fill="var(--surface-2)" />
                <rect x="0" y="0" width={pct} height="6" rx="3" fill={palette[idx % palette.length]} />
              </svg>
            </div>
          );
        })
      )}
    </div>
  );
}

export function CalendarHeatmap({
  days,
}: {
  days: { day: string; tokens: number; requests: number; cost: number | null }[];
}) {
  if (!days.length) return <p className="text-[12px] text-[var(--muted)]">표시할 일별 기록이 없습니다.</p>;
  const levelOfVal = rankLevels(days.map((d) => d.tokens));
  const byDay = new Map(days.map((d) => [d.day, d]));
  const lastDate = new Date(days[days.length - 1].day + 'T00:00:00Z');
  const startDate = new Date(lastDate);
  startDate.setUTCDate(startDate.getUTCDate() - 181);
  // Align to Monday
  const shift = (startDate.getUTCDay() + 6) % 7;
  startDate.setUTCDate(startDate.getUTCDate() - shift);

  const cells: { iso: string; col: number; row: number; tokens: number; cost: number | null; level: number }[] = [];
  const cur = new Date(startDate);
  let col = 0;
  while (cur <= lastDate) {
    const iso = cur.toISOString().slice(0, 10);
    const row = (cur.getUTCDay() + 6) % 7;
    const hit = byDay.get(iso);
    const tokens = hit?.tokens || 0;
    cells.push({ iso, col, row, tokens, cost: hit?.cost ?? null, level: levelOfVal(tokens) });
    if (row === 6) col++;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  const cols = col + 1;
  const cellSize = 13;
  const gap = 3;
  const W = cols * (cellSize + gap) + 24;
  const H = 7 * (cellSize + gap) + 8;

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} className="min-w-[520px] w-full h-auto" role="img" aria-label="최근 26주 활동 달력">
        {['월', '', '수', '', '금', '', '일'].map((lbl, r) =>
          lbl ? (
            <text key={r} x="0" y={r * (cellSize + gap) + 11} className="chart-axis">
              {lbl}
            </text>
          ) : null
        )}
        {cells.map((c) => (
          <rect
            key={c.iso}
            x={20 + c.col * (cellSize + gap)}
            y={c.row * (cellSize + gap)}
            width={cellSize}
            height={cellSize}
            rx={3}
            fill={`var(--cal-${c.level})`}
          >
            <title>
              {c.iso} · {fmt(c.tokens)} 토큰{c.cost != null ? ` · ${usd(c.cost)}` : ''}
            </title>
          </rect>
        ))}
      </svg>
    </div>
  );
}

export function WeekHourHeatmap({
  cells,
}: {
  cells: { dow: number; hour: number; tokens: number; requests: number; cost: number | null }[];
}) {
  if (!cells.length) return <p className="text-[12px] text-[var(--muted)]">선택 기간의 시간대별 기록이 없습니다.</p>;
  const lookup = new Map(cells.map((c) => [`${c.dow}-${c.hour}`, c]));
  const levelOfVal = rankLevels(cells.map((c) => c.tokens));
  const dows = [
    { id: 1, label: '월' },
    { id: 2, label: '화' },
    { id: 3, label: '수' },
    { id: 4, label: '목' },
    { id: 5, label: '금' },
    { id: 6, label: '토' },
    { id: 0, label: '일' },
  ];
  const cw = 20;
  const ch = 16;
  const gap = 3;
  const W = 28 + 24 * (cw + gap);
  const H = 22 + 7 * (ch + gap);

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} className="min-w-[540px] w-full h-auto" role="img" aria-label="요일·시간대별 사용 히트맵">
        {Array.from({ length: 24 }, (_, h) =>
          h % 3 === 0 ? (
            <text key={h} x={28 + h * (cw + gap) + cw / 2} y="12" textAnchor="middle" className="chart-axis">
              {String(h).padStart(2, '0')}
            </text>
          ) : null
        )}
        {dows.map((d, r) => (
          <g key={d.id}>
            <text x="0" y={20 + r * (ch + gap) + 12} className="chart-axis">
              {d.label}
            </text>
            {Array.from({ length: 24 }, (_, h) => {
              const hit = lookup.get(`${d.id}-${h}`);
              const tok = hit?.tokens || 0;
              return (
                <rect
                  key={h}
                  x={28 + h * (cw + gap)}
                  y={20 + r * (ch + gap)}
                  width={cw}
                  height={ch}
                  rx={3}
                  fill={`var(--cal-${levelOfVal(tok)})`}
                >
                  <title>
                    {d.label}요일 {String(h).padStart(2, '0')}시 · {fmt(tok)} 토큰 ({fmt(hit?.requests || 0)}회)
                  </title>
                </rect>
              );
            })}
          </g>
        ))}
      </svg>
    </div>
  );
}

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

export function CacheTrendChart({
  series,
}: {
  series: { time: string; label: string; rate: number | null }[];
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const valid = (series || []).filter((p) => p.rate != null);
  if (valid.length < 2) {
    return <p className="text-[12px] text-[var(--muted)]">캐시 추이를 그릴 충분한 기록이 없습니다.</p>;
  }
  const W = 720;
  const H = 160;
  const padL = 42;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xOf = (i: number) => padL + (i / Math.max(1, series.length - 1)) * plotW;
  const yOf = (r: number) => padT + plotH - (Math.max(0, Math.min(100, r)) / 100) * plotH;
  const stride = Math.max(1, Math.ceil(series.length / 7));

  let d = '';
  let started = false;
  series.forEach((p, i) => {
    if (p.rate == null) {
      started = false;
      return;
    }
    d += `${started ? 'L' : 'M'}${xOf(i).toFixed(1)},${yOf(p.rate).toFixed(1)} `;
    started = true;
  });

  const colW = plotW / Math.max(1, series.length);
  const hp = hovered != null ? series[hovered] : null;

  return (
    <div className="space-y-2">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto"
        role="img"
        aria-label="캐시 적중률 추이"
        onMouseLeave={() => setHovered(null)}
      >
        {[0, 25, 50, 75, 100].map((v) => (
          <g key={v}>
            <line x1={padL} x2={W - padR} y1={yOf(v)} y2={yOf(v)} className="chart-grid" />
            <text x={padL - 6} y={yOf(v) + 4} textAnchor="end" className="chart-axis">
              {v}%
            </text>
          </g>
        ))}
        <path d={d} className="chart-line" />
        {hovered != null && hp?.rate != null && (
          <>
            <line
              x1={xOf(hovered)}
              x2={xOf(hovered)}
              y1={padT}
              y2={padT + plotH}
              stroke="var(--border-strong)"
              strokeDasharray="3 3"
            />
            <circle cx={xOf(hovered)} cy={yOf(hp.rate)} r={4} fill="var(--accent)" />
          </>
        )}
        {series.map((p, i) => (
          <g key={p.time} onMouseEnter={() => setHovered(i)} className="cursor-pointer">
            <rect x={Math.max(padL, xOf(i) - colW / 2)} y={padT} width={colW} height={plotH} fill="transparent" />
            {(i % stride === 0 || i === series.length - 1) && (
              <text x={xOf(i)} y={H - 8} textAnchor="middle" className="chart-axis">
                {p.label || p.time.slice(5, 10)}
              </text>
            )}
          </g>
        ))}
      </svg>
      {hp && (
        <div className="flex items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1 text-[12px] tabular">
          <span className="font-medium text-[var(--text)]">{hp.label || hp.time}</span>
          <span className="text-[var(--accent)] font-semibold">캐시 적중률 {percent(hp.rate)}</span>
        </div>
      )}
    </div>
  );
}

export function WeeklyTrendChart({
  items,
}: {
  items: { label: string; tokens: number; cost: number | null; current?: boolean }[];
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  if (items.length < 2) return null;
  const ordered = [...items].reverse();
  const rawMax = Math.max(1, ...ordered.map((i) => i.tokens));
  const step = niceStep(rawMax);
  const yMax = Math.ceil(rawMax / step) * step;
  const W = 720;
  const H = 155;
  const padL = 52;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const yOf = (v: number) => padT + plotH - (v / Math.max(yMax, 1e-9)) * plotH;
  const colW = plotW / ordered.length;
  const barW = Math.max(10, Math.min(36, colW * 0.62));
  const ticks = [0, step, step * 2, step * 3, step * 4].filter((v) => v <= yMax + 1e-6);
  const hi = hovered != null ? ordered[hovered] : null;

  return (
    <div className="space-y-2">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto"
        role="img"
        aria-label="주간 사용량 추이"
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
        {ordered.map((item, i) => {
          const x = padL + i * colW + (colW - barW) / 2;
          const top = yOf(item.tokens);
          const h = Math.max(2, padT + plotH - top);
          return (
            <g key={item.label} onMouseEnter={() => setHovered(i)} className="cursor-pointer">
              <rect x={padL + i * colW} y={padT} width={colW} height={plotH} fill="transparent" />
              <rect
                x={x}
                y={top}
                width={barW}
                height={h}
                rx={3}
                fill={item.current ? 'var(--accent)' : 'var(--series-1)'}
                opacity={hovered == null || hovered === i ? (item.current ? 0.85 : 1) : 0.45}
              />
              <text x={x + barW / 2} y={H - 8} textAnchor="middle" className="chart-axis">
                {item.label}
              </text>
            </g>
          );
        })}
      </svg>
      {hi && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1 text-[12px] tabular">
          <span className="font-medium text-[var(--text)]">
            {hi.label}
            {hi.current ? ' (진행 중)' : ''}
          </span>
          <span>토큰 {compact(hi.tokens)}</span>
          <span>정가 {usd(hi.cost)}</span>
        </div>
      )}
    </div>
  );
}

export function MonthlyEfficiencyChart({
  items,
}: {
  items: { month: string; price: number | null; value: number | null; ratio: number | null; partial?: boolean }[];
}) {
  const valid = items.filter((m) => (m.price || 0) > 0 || (m.value || 0) > 0);
  if (!valid.length) return null;
  const maxVal = Math.max(1, ...valid.flatMap((m) => [m.price || 0, m.value || 0]));

  return (
    <div className="space-y-2.5">
      {valid.slice(0, 6).map((m) => {
        const pPct = Math.max(2, ((m.price || 0) / maxVal) * 100);
        const vPct = m.value != null ? Math.max(2, (m.value / maxVal) * 100) : 0;
        return (
          <div key={m.month} className="space-y-1 text-[12px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="font-medium tabular">{m.month}</span>
                {m.partial && <span className="badge badge-neutral">진행 중</span>}
              </div>
              <div className="flex items-center gap-2 tabular text-[var(--text-secondary)]">
                <span>구독료 {usd(m.price)}</span>
                <span>→</span>
                <strong className="text-[var(--text)]">정가 {usd(m.value)}</strong>
                {m.ratio != null && (
                  <span className={`badge ${m.ratio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                    {m.ratio.toFixed(2)}×
                  </span>
                )}
              </div>
            </div>
            <div className="space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
                <div
                  className="h-full rounded-full bg-[var(--muted)]/55"
                  style={{ width: `${Math.min(100, pPct)}%` }}
                  title={`월 구독료 ${usd(m.price)}`}
                />
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
                <div
                  className={`h-full rounded-full ${m.ratio != null && m.ratio < 1 ? 'bg-[var(--mid)]' : 'bg-[var(--accent)]'}`}
                  style={{ width: `${Math.min(100, vPct)}%` }}
                  title={`정가 환산 ${usd(m.value)}`}
                />
              </div>
            </div>
          </div>
        );
      })}
      <div className="flex items-center gap-4 pt-1 text-[11px] text-[var(--muted)]">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-1.5 w-3 rounded-full bg-[var(--muted)]/55" />월 구독료
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-3 rounded-full bg-[var(--accent)]" />정가 환산 가치
        </span>
      </div>
    </div>
  );
}
