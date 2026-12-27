import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { RecordStatus, uncertainEmpty } from '../components/RecordStatus';
import { compact, fmt, total } from '../lib/format';
import type { ReportsResponse, DashboardUsage } from '../lib/types';
import { exportUsageCsv, type UsageQueryState, type UsageSubTab } from './usage/types';
import { UsageToolbar } from './usage/UsageToolbar';
import { UsageTrendTab } from './usage/UsageTrendTab';

const UsageProjectsTab = lazy(() => import('./usage/UsageProjectsTab').then((m) => ({ default: m.UsageProjectsTab })));
const UsageEfficiencyTab = lazy(() =>
  import('./usage/UsageEfficiencyTab').then((m) => ({ default: m.UsageEfficiencyTab }))
);
const UsageCodexTab = lazy(() => import('./usage/UsageCodexTab').then((m) => ({ default: m.UsageCodexTab })));

export type { UsageQueryState, UsageSubTab } from './usage/types';

export function UsageView({
  usage,
  reports,
  query,
  subTab,
  initialSubMonth,
  loading,
  error,
  onRetry,
  onChangeQuery,
  onResetQuery,
  onChangeSubTab,
  onOpenSession,
  onOpenProject,
  onOpenCodexTask,
  onOpenPricingSettings,
  onOpenDiagnostics,
}: {
  usage: DashboardUsage | null;
  reports: ReportsResponse | null;
  query: UsageQueryState;
  subTab: UsageSubTab;
  initialSubMonth?: string;
  loading: boolean;
  error?: string;
  onRetry?: () => void;
  onChangeQuery: (patch: Partial<UsageQueryState>) => void;
  onResetQuery: () => void;
  onChangeSubTab: (tab: UsageSubTab) => void;
  onOpenSession: (id: string) => void;
  onOpenProject: (name: string) => void;
  onOpenCodexTask: (key: string) => void;
  onOpenPricingSettings: () => void;
  onOpenDiagnostics?: () => void;
}) {
  const [compactNums, setCompactNums] = useState<boolean>(() => {
    try {
      return localStorage.getItem('llmCompactNumbers') !== '0';
    } catch {
      return true;
    }
  });

  const hasCodex = useMemo(() => {
    if (!usage) return false;
    return (
      usage.rows.some((r) => r.route === 'codex') ||
      (usage.sources || []).some(
        (s) => s.name.startsWith('codex') && s.status !== 'ended' && s.status !== 'unavailable'
      )
    );
  }, [usage]);

  useEffect(() => {
    if (usage && !loading && subTab === 'codex' && !hasCodex) onChangeSubTab('trend');
  }, [usage, loading, subTab, hasCodex, onChangeSubTab]);

  const toggleCompact = () => {
    const next = !compactNums;
    setCompactNums(next);
    try {
      localStorage.setItem('llmCompactNumbers', next ? '1' : '0');
    } catch {
      // ignore
    }
  };

  const noData = usage && uncertainEmpty(usage.records, total(usage.totals)) && !usage.totals.requests;
  const numText = (v: number | null | undefined) => (compactNums ? compact(v) : fmt(v));

  return (
    <section id="view-usage" data-view="usage" className="space-y-5">
      <UsageToolbar
        usage={loading || error || noData ? null : usage}
        query={query}
        compactNums={compactNums}
        onToggleCompact={toggleCompact}
        onExportCsv={() => {
          if (usage && !loading && !error && !noData && usage.period === query.period)
            exportUsageCsv(usage.rows, usage.period);
        }}
        onChangeQuery={onChangeQuery}
        onResetQuery={onResetQuery}
      />

      {usage && <RecordStatus health={usage.records} empty={!usage.rows.length} onOpen={onOpenDiagnostics} />}
      {usage && query.period === '1h' && (
        <p className="text-[12px] text-[var(--text-secondary)] tabular">
          {usage.start.slice(0, 19).replace('T', ' ')} ~ {usage.end_exclusive.slice(0, 19).replace('T', ' ')} KST · 종료
          시각 제외
        </p>
      )}

      {usage?.unpriced_models && usage.unpriced_models.length > 0 && (
        <div className="card border-[var(--mid)]/40 bg-[var(--mid-soft)] p-3 flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--mid)]" />
            <span>
              단가 미등록 모델 <strong>{usage.unpriced_models.length}개</strong> (
              {usage.unpriced_models.slice(0, 4).join(', ')}
              {usage.unpriced_models.length > 4 ? ` 외 ${usage.unpriced_models.length - 4}개` : ''})는 정가 환산 비용에
              포함되지 않았습니다.
            </span>
          </div>
          <button type="button" onClick={onOpenPricingSettings} className="btn h-7 px-2.5 text-[11px] shrink-0">
            단가 설정 열기
          </button>
        </div>
      )}

      <div
        role="tablist"
        aria-label="사용량 분석 영역"
        className="grid grid-cols-2 items-stretch gap-1 border-b border-[var(--border)] sm:flex sm:flex-wrap"
      >
        {(
          [
            { id: 'trend', label: '추이 · 모델' },
            { id: 'projects', label: '프로젝트 · 세션' },
            { id: 'efficiency', label: '효율 · 패턴 · 시뮬레이터' },
            ...(hasCodex ? [{ id: 'codex', label: 'Codex 클라우드 · 소비' }] : []),
          ] as { id: UsageSubTab; label: string }[]
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={subTab === tab.id}
            onClick={() => onChangeSubTab(tab.id)}
            className={`min-w-0 px-1 py-2 text-[12px] sm:px-3.5 sm:text-[13px] font-medium border-b-2 transition-colors break-keep cursor-pointer bg-transparent ${
              subTab === tab.id
                ? 'border-[var(--accent)] text-[var(--text)]'
                : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {loading && usage && (
        <p role="status" className="text-[12px] text-[var(--muted)]">
          기존 결과를 표시하며 갱신 중입니다.
        </p>
      )}
      {error && (
        <div role="alert" className="card p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-[14px] font-semibold">사용량을 불러오지 못했습니다.</h2>
            <p className="text-[12px] text-[var(--muted)]">
              {error}
              {usage ? ' · 마지막으로 받은 결과입니다.' : ''}
            </p>
          </div>
          <button type="button" className="btn h-8 text-[12px]" onClick={onRetry}>
            다시 조회
          </button>
        </div>
      )}
      {!usage ? (
        error ? null : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="card h-24 animate-pulse bg-[var(--surface-2)]" />
              ))}
            </div>
            <div className="card h-64 animate-pulse bg-[var(--surface-2)]" />
          </div>
        )
      ) : noData && subTab !== 'codex' ? null : (
        <>
          {subTab === 'trend' && (
            <UsageTrendTab
              usage={usage}
              query={query}
              numText={numText}
              onChangeQuery={onChangeQuery}
              onOpenPricingSettings={onOpenPricingSettings}
              onOpenDiagnostics={onOpenDiagnostics}
            />
          )}
          {subTab !== 'trend' && (
            <Suspense fallback={<div className="card h-48 animate-pulse bg-[var(--surface-2)]" />}>
              {subTab === 'projects' && (
                <UsageProjectsTab
                  usage={usage}
                  numText={numText}
                  onOpenProject={onOpenProject}
                  onOpenSession={onOpenSession}
                />
              )}
              {subTab === 'efficiency' && (
                <UsageEfficiencyTab
                  usage={usage}
                  reports={reports}
                  query={query}
                  initialSubMonth={initialSubMonth}
                  onScope={(scope) => {
                    onChangeQuery({ scope });
                    onChangeSubTab('trend');
                  }}
                />
              )}
              {subTab === 'codex' && hasCodex && <UsageCodexTab onOpenCodexTask={onOpenCodexTask} />}
            </Suspense>
          )}
        </>
      )}
    </section>
  );
}
