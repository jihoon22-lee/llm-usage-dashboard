import { useState } from 'react';
import { compact, niceStep, percent, usd } from '../../lib/format';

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
