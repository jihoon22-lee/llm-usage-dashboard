import { useState } from 'react';
import { compact, fmt, KIND_NAMES, percent, serviceFull } from '../../lib/format';
import type { UsageResponse, UsageChange } from '../../lib/types';

type Comparison = UsageResponse['insights']['comparison'];
type Change = UsageChange & { route?: string };
const labels = { model: '모델', project: '프로젝트', agent: '에이전트' };
type Group = keyof typeof labels;

function signed(value: number) {
  return (value > 0 ? '+' : '') + fmt(value);
}

export function ChangeCauses({
  comparison,
  onScope,
}: {
  comparison?: Comparison | undefined;
  onScope?: ((scope: string) => void) | undefined;
}) {
  const [group, setGroup] = useState<Group>('model');
  const changes: Change[] =
    group === 'model'
      ? (comparison?.contributions ?? []).slice(0, 8).map((c) => ({ ...c, label: c.model }))
      : ((group === 'project' ? comparison?.projects : comparison?.agents) ?? []);
  const delta = comparison?.delta;
  const remainder = delta == null ? null : delta - changes.reduce((n, c) => n + c.delta, 0);
  const inc = changes.filter((row) => row.delta > 0).sort((a, b) => b.delta - a.delta)[0];
  const cached = comparison?.cache_rate;
  const previous = comparison?.previous_cache_rate;
  const name = (item: Change) => (group === 'agent' ? (KIND_NAMES[item.label] ?? item.label) : item.label);
  return (
    <section className="card min-w-0 space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold">전기 대비 증감 기여 {labels[group]}</h2>
        <select
          aria-label="증감 분석 기준"
          className="select h-8 text-[12px]"
          value={group}
          onChange={(e) => setGroup(e.target.value as Group)}
        >
          {Object.entries(labels).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <p className="text-[12px] text-[var(--text-secondary)]">
        {comparison?.reason || '비교할 전기 기록이 충분하지 않습니다.'}
      </p>
      {delta != null && (
        <div className="space-y-1 text-[12px]">
          <p>
            직전 동일 기간 대비 <strong className="tabular">{signed(delta)} 토큰</strong>
            {comparison?.percent != null && ` (${percent(comparison.percent)})`}
          </p>
          {inc && comparison?.status === 'observed' && (
            <p className="break-words">
              표시 항목 중 최대 증가 · {name(inc)} {inc.route && serviceFull(inc.route)} +{fmt(inc.delta)} 토큰
            </p>
          )}
          <p className="tabular">
            캐시 적중률 {percent(previous)} → {percent(cached)}
            {previous != null &&
              cached != null &&
              ` (${cached > previous ? '+' : ''}${(cached - previous).toFixed(1)}%p)`}
          </p>
        </div>
      )}
      {changes.length > 0 && (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>{labels[group]}</th>
                <th className="num">전기</th>
                <th className="num">당기</th>
                <th className="num">증감</th>
              </tr>
            </thead>
            <tbody>
              {changes.map((c, i) => (
                <tr key={i}>
                  <td className="font-medium">
                    {onScope && group !== 'agent' ? (
                      <button
                        type="button"
                        className="min-h-8 cursor-pointer text-left text-[var(--accent)] hover:underline"
                        onClick={() => onScope(group + ':' + c.label)}
                      >
                        {name(c)}
                      </button>
                    ) : (
                      name(c)
                    )}
                    {c.route && <div className="text-[11px] text-[var(--muted)]">{serviceFull(c.route)}</div>}
                  </td>
                  <td className="num text-[var(--muted)]" title={fmt(c.previous)}>
                    {compact(c.previous)}
                  </td>
                  <td className="num" title={fmt(c.current)}>
                    {compact(c.current)}
                  </td>
                  <td className="num font-medium" title={signed(c.delta)}>
                    {c.delta > 0 ? '+' : ''}
                    {compact(c.delta)}
                  </td>
                </tr>
              ))}
              {!!remainder && (
                <tr>
                  <td colSpan={3}>나머지 합계</td>
                  <td className="num">{signed(remainder)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
