import type { WeeklyReport } from '../../lib/types';

/** Live weeks have flat counts. Preserve explicit null prices in archived totals. */
export function weeklyTotals({ totals, tokens, requests, cost, cache_share }: WeeklyReport) {
  return { tokens, requests, cost, cache_share, ...totals };
}
