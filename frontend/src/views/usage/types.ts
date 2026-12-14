import { kstToday, residualText, total } from '../../lib/format';
import type { UsageRow } from '../../lib/types';

export type UsageSubTab = 'trend' | 'projects' | 'efficiency' | 'codex';

export interface UsageQueryState {
  period: string;
  start: string;
  end: string;
  granularity: string;
  group: string;
  scope: string;
  compare: string;
  cumulative: boolean;
}

export function perMillionOf(r: UsageRow): number | null {
  const t = total(r);
  if (r.est_cost == null || t <= 0) return null;
  return (r.est_cost / t) * 1_000_000;
}

export function exportUsageCsv(rows: UsageRow[], period: string): void {
  const header = ['제작사', '서비스', '모델', '요청수', '일반입력', '캐시읽기', '출력', '캐시생성', '합계', '비용(USD)', '1M당비용(USD)'];
  const lines = [
    header.join(','),
    ...rows.map((r) => {
      const pm = perMillionOf(r);
      return [
        r.provider,
        r.route,
        residualText(r.model),
        r.requests,
        r.uncached_input,
        r.cached_input,
        r.output,
        r.cache_creation,
        total(r),
        r.est_cost ?? '',
        pm != null ? pm.toFixed(2) : '',
      ]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(',');
    }),
  ];
  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `llm-usage-${period}-${kstToday()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
