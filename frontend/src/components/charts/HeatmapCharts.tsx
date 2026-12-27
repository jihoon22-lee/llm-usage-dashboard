import { useState } from 'react';
import { fmt, rankLevels, usd } from '../../lib/format';

type Activity = { label: string; tokens: number; requests: number; cost: number | null };

function ActivityTable({ heading, items }: { heading: string; items: Activity[] }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="mt-2 text-[12px]" onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary className="cursor-pointer text-[var(--text-secondary)]">{heading} 표로 보기</summary>
      {expanded && (
        <div className="table-wrap max-h-72" tabIndex={0} aria-label={heading} role="region">
          <table className="data-table">
            <thead>
              <tr>
                <th>시점 (KST)</th>
                <th className="num">토큰</th>
                <th className="num">요청</th>
                <th className="num">환산액</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.label}>
                  <td className="tabular">{item.label}</td>
                  <td className="num">{fmt(item.tokens)}</td>
                  <td className="num">{fmt(item.requests)}</td>
                  <td className="num">{usd(item.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}

export function CalendarHeatmap({
  days,
}: {
  days: { day: string; tokens: number; requests: number; cost: number | null }[];
}) {
  const lastItem = days[days.length - 1];
  if (!lastItem) return <p className="text-[12px] text-[var(--muted)]">표시할 일별 기록이 없습니다.</p>;
  const levelOfVal = rankLevels(days.map((d) => d.tokens));
  const byDay = new Map(days.map((d) => [d.day, d]));
  const lastDate = new Date(lastItem.day + 'T00:00:00Z');
  const startDate = new Date(lastDate);
  startDate.setUTCDate(startDate.getUTCDate() - 181);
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
  const cols = (cells.at(-1)?.col ?? 0) + 1;
  const cellSize = 13;
  const gap = 3;
  const W = cols * (cellSize + gap) + 24;
  const H = 7 * (cellSize + gap) + 8;

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto max-h-52" role="img" aria-label="최근 26주 활동 달력">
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
              {c.iso} · {byDay.has(c.iso) ? fmt(c.tokens) + ' 토큰' : '기록 없음'}
              {c.cost != null ? ` · ${usd(c.cost)}` : ''}
            </title>
          </rect>
        ))}
      </svg>
      <ActivityTable heading="일별 기록" items={[...days].reverse().map((row) => ({ ...row, label: row.day }))} />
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
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="min-w-[540px] w-full h-auto"
        role="img"
        aria-label="요일·시간대별 사용 히트맵"
      >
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
                    {d.label}요일 {String(h).padStart(2, '0')}시 ·{' '}
                    {hit ? `${fmt(tok)} 토큰 (${fmt(hit.requests)}회)` : '기록 없음'}
                  </title>
                </rect>
              );
            })}
          </g>
        ))}
      </svg>
      <ActivityTable
        heading="요일·시간대별 기록"
        items={cells.map((row) => ({
          ...row,
          label: `${dows.find((d) => d.id === row.dow)?.label}요일 ${String(row.hour).padStart(2, '0')}시`,
        }))}
      />
    </div>
  );
}
