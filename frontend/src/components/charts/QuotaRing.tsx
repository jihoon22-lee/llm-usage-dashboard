import { levelOf, usable } from '../../lib/format';
import type { LimitRow } from '../../lib/types';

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
