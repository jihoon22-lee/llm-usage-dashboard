import { useState } from 'react';
import { CalendarHeatmap } from '../components/charts/HeatmapCharts';
import type { ReportsResponse } from '../lib/types';
import { MonthlySettlementsSection } from './reports/MonthlySettlementsSection';
import { UtilizationSection } from './reports/UtilizationSection';
import { WeeklyReportsSection } from './reports/WeeklyReportsSection';

export function ReportsView({
  reports,
  calendar,
  refreshKey = 0,
  reportsFailed,
  calendarFailed,
}: {
  reportsFailed?: boolean;
  calendarFailed?: boolean;
  refreshKey?: number;
  reports: ReportsResponse | null;
  calendar: { day: string; tokens: number; requests: number; cost: number | null }[] | null;
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyMd = (key: string, text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
      })
      .catch(() => {});
  };

  return (
    <section id="view-reports" data-view="reports" className="space-y-6">
      {calendar ? (
        <section className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">최근 26주 활동 달력</h2>
            <span className="text-[11px] text-[var(--muted)]">일별 토큰 사용량 (KST)</span>
          </div>
          <CalendarHeatmap days={calendar} />
        </section>
      ) : (
        !calendarFailed && <div className="card h-40 animate-pulse bg-[var(--surface-2)]" />
      )}

      <UtilizationSection refreshKey={refreshKey} />
      {reports ? (
        <>
          <WeeklyReportsSection reports={reports} copiedKey={copiedKey} onCopy={copyMd} />
          <MonthlySettlementsSection reports={reports} copiedKey={copiedKey} onCopy={copyMd} />
        </>
      ) : (
        !reportsFailed && <div className="card h-56 animate-pulse bg-[var(--surface-2)]" />
      )}
    </section>
  );
}
