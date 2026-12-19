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

export function unpricedTokens(r: UsageRow): number {
  if (r.est_cost == null) return total(r);
  return r.unpriced ?? r.supplemental_tokens ?? 0;
}

export function perMillionOf(r: UsageRow): number | null {
  const priced = total(r) - unpricedTokens(r);
  if (r.est_cost == null || priced <= 0) return null;
  return (r.est_cost / priced) * 1_000_000;
}

export function usageCsv(rows: UsageRow[]): string {
  const header = [
    '제작사', '서비스', '모델', '요청수', '일반입력', '캐시읽기', '출력', '캐시생성', '합계', '비용(USD)', '1M당비용(USD)',
    '미산정 토큰', '합계 미산정 토큰', '보완 토큰', '미분류 토큰',
  ];
  const allUnpriced = rows.reduce((sum, row) => sum + unpricedTokens(row), 0);
  const lines = [
    header.join(','),
    ...rows.map((r) => {
      const pm = perMillionOf(r);
      const unclassified = r.unclassified_tokens ?? 0;
      const missingParts = unclassified > 0 && unclassified === total(r);
      return [
        r.provider,
        r.route,
        residualText(r.model),
        r.requests,
        missingParts ? '' : r.uncached_input,
        missingParts ? '' : r.cached_input,
        missingParts ? '' : r.output,
        missingParts ? '' : r.cache_creation,
        total(r),
        r.est_cost ?? '',
        pm != null ? pm.toFixed(2) : '',
        unpricedTokens(r),
        allUnpriced,
        r.supplemental_tokens ?? 0,
        unclassified,
      ]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(',');
    }),
  ];
  return lines.join('\n');
}

export function exportUsageCsv(rows: UsageRow[], period: string): void {
  const blob = new Blob(['\uFEFF' + usageCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `llm-usage-${period}-${kstToday()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
