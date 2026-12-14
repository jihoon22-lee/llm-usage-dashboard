import { compact, percent } from '../../lib/format';
import { getSeriesColors, getTokenColors } from '../../lib/theme';
import type { TokenMetrics } from '../../lib/types';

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
