import { compact, pctChange, percent, quotaLabel, ROUTE_NAMES, serviceFull, usd, weekName } from '../../lib/format';
import type { OverviewFact } from '../../lib/types';

export function factText(f: OverviewFact): string {
  switch (f.kind) {
    case 'exhausted':
      return `${weekName(f.week || '')} ${quotaLabel({ route: f.route || '', bucket: f.bucket || '', display_name: f.display_name ?? null, account_label: f.account_label ?? null })} ${f.count}회 소진${f.streak && f.streak >= 2 ? ` (연속 ${f.streak}주)` : ''}`;
    case 'zero_hours':
      return `${weekName(f.week || '')} ${quotaLabel({ route: f.route || '', bucket: f.bucket || '', display_name: f.display_name ?? null, account_label: f.account_label ?? null })} 0% 유지 ${Number(f.hours || 0).toFixed(1)}시간`;
    case 'service_change':
      return `${weekName(f.week || '')} ${ROUTE_NAMES[f.route || ''] || f.route} 사용량 ${pctChange(f.change_pct)} (${compact(f.tokens)})`;
    case 'cost_share':
      return `${f.model}이(가) 최근 30일 정가 환산 비용의 ${percent(f.cost_share)} 차지 (토큰 비중 ${percent(f.token_share)})`;
    case 'idle_subscription':
      return `${serviceFull(f.route || '')} (${usd(f.monthly_usd)}/월) 최근 30일 사용 기록 없음`;
    case 'value_below_price':
      return `${f.month} ${f.label || serviceFull(f.route || '')} 정가 환산 ${usd(f.value)} / 구독료 ${usd(f.monthly_usd)} (${Number(f.ratio || 0).toFixed(2)}배)`;
    case 'peak_day':
      return `최근 30일 최대 사용일 ${f.day} (${compact(f.tokens)}, 일평균의 ${Number(f.ratio || 0).toFixed(1)}배)`;
    case 'peak_hours':
      return `최근 30일 ${String(f.start_hour).padStart(2, '0')}~${String(f.end_hour).padStart(2, '0')}시(KST) 구간에 사용량 ${percent(f.share)} 집중`;
    default:
      return f.kind;
  }
}
