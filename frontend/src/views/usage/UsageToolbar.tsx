import { useMemo } from 'react';
import { SavedFilters } from './SavedFilters';
import { defaultUsageQuery } from '../../hooks/useUrlState';
import { Download, RotateCcw, X } from 'lucide-react';
import { ROUTE_NAMES, SCOPE_LABELS, scopeText, serviceFull } from '../../lib/format';
import type { DashboardUsage } from '../../lib/types';
import type { UsageQueryState } from './types';

const PERIODS = [
  { id: '1h', label: '1시간', defaultGran: 'hour' },
  { id: 'today', label: '오늘', defaultGran: 'hour' },
  { id: '7d', label: '7일', defaultGran: 'day' },
  { id: '30d', label: '30일', defaultGran: 'day' },
  { id: 'all', label: '전체', defaultGran: 'week' },
  { id: 'custom', label: '직접', defaultGran: 'day' },
];

const GROUPS = [
  { id: 'provider', label: '제작사별' },
  { id: 'route', label: '서비스별' },
  { id: 'model', label: '모델별' },
  { id: 'project', label: '프로젝트별' },
  { id: 'account', label: '계정별' },
  { id: 'agent', label: '에이전트별' },
  { id: 'effort', label: '추론 강도별' },
];

export function UsageToolbar({
  usage,
  query,
  compactNums,
  onToggleCompact,
  onExportCsv,
  onChangeQuery,
  onResetQuery,
}: {
  usage: DashboardUsage | null;
  query: UsageQueryState;
  compactNums: boolean;
  onToggleCompact: () => void;
  onExportCsv: () => void;
  onChangeQuery: (patch: Partial<UsageQueryState>) => void;
  onResetQuery: () => void;
}) {
  const scopeChoices = useMemo(() => {
    const opts = usage?.scope_options;
    if (!opts) return [];
    const out: { group: string; items: { value: string; label: string }[] }[] = [];
    for (const kind of ['route', 'provider', 'account', 'model', 'project']) {
      const vals = opts[kind];
      if (!vals?.length) continue;
      out.push({
        group: SCOPE_LABELS[kind] || kind,
        items: vals.map((v) => ({
          value: `${kind}:${v}`,
          label: kind === 'route' ? ROUTE_NAMES[v] || v : kind === 'account' ? serviceFull(v) : v,
        })),
      });
    }
    return out;
  }, [usage]);

  const defaults = defaultUsageQuery();
  const hasNonDefaultFilters =
    query.period !== defaults.period ||
    query.granularity !== defaults.granularity ||
    query.group !== 'provider' ||
    Boolean(query.scope) ||
    Boolean(query.compare) ||
    query.cumulative;

  return (
    <div className="card p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex flex-wrap rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
            {PERIODS.map((p) => (
              <button
                key={p.id}
                type="button"
                data-period={p.id}
                onClick={() => onChangeQuery({ period: p.id, granularity: p.defaultGran })}
                className={`rounded-md px-2.5 py-1 text-[12px] font-medium cursor-pointer border-0 ${
                  query.period === p.id
                    ? 'bg-[var(--surface)] text-[var(--text)] shadow-xs'
                    : 'bg-transparent text-[var(--text-secondary)] hover:text-[var(--text)]'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          {query.period === 'custom' && (
            <div className="flex items-center gap-1.5">
              <input
                type="date"
                value={query.start}
                onChange={(e) => onChangeQuery({ start: e.target.value })}
                className="input h-8 text-[12px]"
              />
              <span className="text-[var(--muted)]">~</span>
              <input
                type="date"
                value={query.end}
                onChange={(e) => onChangeQuery({ end: e.target.value })}
                className="input h-8 text-[12px]"
              />
            </div>
          )}

          <select
            id="group"
            aria-label="분류 기준"
            value={query.group}
            onChange={(e) => onChangeQuery({ group: e.target.value })}
            className="select h-8 text-[12px]"
          >
            {GROUPS.map((g) => (
              <option key={g.id} value={g.id}>
                {g.label}
              </option>
            ))}
          </select>

          <select
            aria-label="집계 단위"
            value={query.granularity}
            onChange={(e) => onChangeQuery({ granularity: e.target.value })}
            className="select h-8 text-[12px]"
          >
            <option value="hour">시간별</option>
            <option value="day">일별</option>
            <option value="week">주별</option>
            <option value="month">월별</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {hasNonDefaultFilters && (
            <button
              type="button"
              onClick={onResetQuery}
              className="btn btn-ghost h-8 px-2 text-[12px]"
              title="기본 조회 조건으로 초기화"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              초기화
            </button>
          )}
          <button type="button" onClick={onToggleCompact} className="btn h-8 text-[12px]">
            {compactNums ? '축약 숫자' : '정확한 숫자'}
          </button>
          <button
            type="button"
            onClick={onExportCsv}
            disabled={!usage || usage.period !== query.period}
            className="btn h-8 text-[12px] disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" />
            CSV
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border)] pt-2">
        <select
          aria-label="비교 기준"
          value={query.compare}
          onChange={(e) => onChangeQuery({ compare: e.target.value })}
          className="select h-7 text-[12px]"
        >
          <option value="">비교 없음</option>
          <option value="previous">직전 기간 비교</option>
          <option value="week">7일 전 비교</option>
          <option value="month">28일 전 비교</option>
        </select>

        {scopeChoices.length > 0 && (
          <select
            aria-label="범위 필터"
            value={query.scope}
            onChange={(e) => onChangeQuery({ scope: e.target.value })}
            className="select h-7 max-w-[190px] text-[12px]"
          >
            <option value="">전체 범위</option>
            {scopeChoices.map((g) => (
              <optgroup key={g.group} label={g.group}>
                {g.items.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        )}

        <button
          type="button"
          onClick={() => onChangeQuery({ cumulative: !query.cumulative })}
          className={`btn h-7 px-2.5 text-[12px] ${query.cumulative ? 'btn-primary' : ''}`}
          aria-pressed={query.cumulative}
        >
          누적
        </button>

        {query.scope && (
          <span className="badge badge-accent">
            {scopeText(query.scope)}
            <button
              type="button"
              onClick={() => onChangeQuery({ scope: '' })}
              className="ml-1 cursor-pointer bg-transparent border-0 p-0 text-current"
              aria-label="필터 해제"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        )}
      </div>
      <SavedFilters periods={PERIODS} query={query} onChange={onChangeQuery} />
    </div>
  );
}
