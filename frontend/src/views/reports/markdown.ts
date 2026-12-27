import {
  beforeReset,
  compact,
  fmt,
  formatHours,
  pctChange,
  percent,
  quotaLabel,
  ROUTE_NAMES,
  serviceFull,
  usd,
} from '../../lib/format';
import type { MonthlyReport, WeeklyReport } from '../../lib/types';
import { weeklyTotals } from './weeklyTotals';

export function weeklyToMarkdown(r: WeeklyReport): string {
  const { tokens: tok, requests: req, cost, cache_share: cacheShare } = weeklyTotals(r);
  const lines = [
    `# 주간 LLM 사용 리포트 (${r.start} ~ ${r.end})`,
    '',
    tok == null ? '- 총 토큰: **—**' : `- 총 토큰: **${fmt(tok)}** (${compact(tok)})`,
    req == null ? '- 총 요청: **—**' : `- 총 요청: **${fmt(req)}회**`,
    `- 정가 환산 비용: **${usd(cost)}**`,
    ...(cacheShare != null ? [`- 캐시 적중률: **${percent(cacheShare)}**`] : []),
    '',
  ];
  if (r.routes?.length) {
    lines.push('## 서비스별 사용량', '| 서비스 | 토큰 | 전주 대비 | 비용 |', '|---|---:|---:|---:|');
    for (const row of r.routes) {
      lines.push(
        `| ${ROUTE_NAMES[row.route] || row.route} | ${compact(row.tokens)} | ${pctChange(row.change_pct)} | ${usd(row.cost)} |`
      );
    }
    lines.push('');
  }
  if (r.projects?.length) {
    lines.push('## 상위 프로젝트', '| 프로젝트 | 토큰 | 비용 |', '|---|---:|---:|');
    for (const p of r.projects.slice(0, 5)) {
      lines.push(`| ${p.project} | ${compact(p.tokens)} | ${usd(p.cost)} |`);
    }
    lines.push('');
  }
  if (r.quota_use?.length) {
    lines.push('## 한도 활용', '| 한도 창 | 0% 유지 | 소진 | 초기화 직전 잔여 |', '|---|---:|---:|---:|');
    for (const q of r.quota_use) {
      lines.push(
        `| ${quotaLabel(q)} | ${formatHours(q.zero_hours)} | ${q.exhausted ?? 0}회${q.streak && q.streak >= 2 ? ` (${q.streak}주 연속)` : ''} | ${beforeReset(q.before_reset)} |`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function monthlyToMarkdown(m: MonthlyReport): string {
  const lines = [
    `# 월간 LLM 정산 리포트 (${m.month}${m.partial ? ' · 진행 중' : ''})`,
    '',
    `- 총 토큰: **${fmt(m.totals?.tokens)}** (${compact(m.totals?.tokens)})`,
    `- 정가 환산 비용: **${usd(m.totals?.cost)}**`,
    '',
  ];
  if (m.subscriptions?.length) {
    lines.push('## 구독별 효율', '| 서비스 | 월 구독료 | 정가 환산 | 배수 |', '|---|---:|---:|---:|');
    for (const s of m.subscriptions) {
      lines.push(
        `| ${s.label || serviceFull(s.route)} | ${usd(s.monthly_usd)} | ${usd(s.value)} | ${s.ratio != null ? `${s.ratio.toFixed(2)}×` : '—'} |`
      );
    }
    lines.push('');
  }
  if (m.quota_use?.length) {
    lines.push('## 월간 한도 활용', '| 한도 창 | 0% 유지 | 소진 | 초기화 직전 잔여 |', '|---|---:|---:|---:|');
    for (const q of m.quota_use) {
      lines.push(
        `| ${quotaLabel(q)} | ${formatHours(q.zero_hours)} | ${q.exhausted ?? 0}회 | ${beforeReset(q.before_reset)} |`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}
