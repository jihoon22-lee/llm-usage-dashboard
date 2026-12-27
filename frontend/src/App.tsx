import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Header, type ViewId } from './components/Header';
import { AREAS, type Area, useDashboardData } from './hooks/useDashboardData';
import { useTheme } from './hooks/useTheme';
import { defaultUsageQuery, useUrlState } from './hooks/useUrlState';
import { getOfflineSince } from './lib/api';
import { expiringResources, sourceProblems } from './lib/format';
import type { ResourceRow, SourceRow } from './lib/types';
import { OverviewView } from './views/OverviewView';
import type { SettingsTab } from './views/SettingsModal';

const EMPTY_SOURCES: SourceRow[] = [];

const QuotaView = lazy(() => import('./views/QuotaView').then((m) => ({ default: m.QuotaView })));
const UsageView = lazy(() => import('./views/UsageView').then((m) => ({ default: m.UsageView })));
const ReportsView = lazy(() => import('./views/ReportsView').then((m) => ({ default: m.ReportsView })));
const DiagnosticsView = lazy(() => import('./views/DiagnosticsView').then((m) => ({ default: m.DiagnosticsView })));
const SettingsModal = lazy(() => import('./views/SettingsModal').then((m) => ({ default: m.SettingsModal })));
const SessionDrawer = lazy(() =>
  import('./components/drawers/SessionDrawer').then((m) => ({ default: m.SessionDrawer }))
);
const ProjectDrawer = lazy(() =>
  import('./components/drawers/ProjectDrawer').then((m) => ({ default: m.ProjectDrawer }))
);
const CodexTaskDrawer = lazy(() =>
  import('./components/drawers/CodexTaskDrawer').then((m) => ({ default: m.CodexTaskDrawer }))
);
const ShortcutModal = lazy(() =>
  import('./components/drawers/ShortcutModal').then((m) => ({ default: m.ShortcutModal }))
);

const VIEW_LABELS: Record<ViewId, string> = {
  overview: '개요',
  quota: '한도',
  usage: '사용량',
  reports: '리포트',
  status: '진단',
};

interface OverlayState {
  settingsOpen: boolean;
  settingsInitialTab: SettingsTab;
  shortcutsOpen: boolean;
  selectedSession: string | null;
  selectedProject: string | null;
  selectedCodexTask: string | null;
}

const INITIAL_OVERLAYS: OverlayState = {
  settingsOpen: false,
  settingsInitialTab: 'general',
  shortcutsOpen: false,
  selectedSession: null,
  selectedProject: null,
  selectedCodexTask: null,
};

function ViewFallback() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card h-24 animate-pulse bg-[var(--surface-2)]" />
        ))}
      </div>
      <div className="card h-56 animate-pulse bg-[var(--surface-2)]" />
    </div>
  );
}

export function App() {
  const { view, setView, usageSubTab, setUsageSubTab, query, setQuery } = useUrlState();
  const { themeMode, accent, resolvedTheme, toggleTheme, setTheme } = useTheme();
  const { state, loadCurrentView, handleManualRefresh, syncRefreshSeconds } = useDashboardData(view, query, usageSubTab);
  const [efficiencyMonth, setEfficiencyMonth] = useState<string>('current');
  const [overlays, setOverlays] = useState<OverlayState>(INITIAL_OVERLAYS);

  const patchOverlays = useCallback((patch: Partial<OverlayState>) => {
    setOverlays((cur) => ({ ...cur, ...patch }));
  }, []);

  const openSettings = useCallback(
    (tab: SettingsTab = 'general') => patchOverlays({ settingsInitialTab: tab, settingsOpen: true }),
    [patchOverlays]
  );

  const hasOpenOverlay =
    overlays.settingsOpen ||
    overlays.shortcutsOpen ||
    Boolean(overlays.selectedSession || overlays.selectedProject || overlays.selectedCodexTask);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (hasOpenOverlay) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '1') setView('overview');
      else if (e.key === '2') setView('quota');
      else if (e.key === '3') setView('usage');
      else if (e.key === '4') setView('reports');
      else if (e.key === '5') setView('status');
      else if (e.key === ',') openSettings('general');
      else if (e.key === '?') patchOverlays({ shortcutsOpen: true });
      else if (e.key === 'r') void handleManualRefresh();
      else if (e.key === 't') toggleTheme();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasOpenOverlay, setView, openSettings, patchOverlays, handleManualRefresh, toggleTheme]);

  const { overview, limits, providerStatus, usage, reports, reportCalendar, usageLoading, refreshing, notice, error, loads } =
    state;
  const currentStats = view === 'usage' && usage ? usage : limits;
  const offlineSince = getOfflineSince(
    limits,
    view === 'overview' ? overview : null,
    view === 'usage' ? usage : null,
    view === 'reports' || (view === 'usage' && usageSubTab === 'efficiency') ? reports : null,
    view === 'reports' ? reportCalendar : null
  );
  const collectedAt = view === 'overview' && overview ? overview.collected_at : currentStats?.collected_at ?? null;
  const allSources = currentStats?.sources ?? EMPTY_SOURCES;
  const failedAreas = Object.keys(state.failures) as Area[];
  const retained = { overview, limits, reports, calendar: reportCalendar, provider: providerStatus };
  const problems = sourceProblems(allSources);

  const expiringCount = useMemo(() => {
    if (!limits) return 0;
    const items: ResourceRow[] = Array.isArray(limits.resources)
      ? limits.resources
      : limits.resources?.items || [];
    return expiringResources(items, limits.now ?? Date.now() / 1000, 86400).length;
  }, [limits]);

  return (
    <div className="min-h-screen flex flex-col">
      <Header
        view={view}
        onSelectView={setView}
        collectedAt={collectedAt}
        offlineSince={offlineSince}
        refreshing={refreshing}
        onRefresh={() => void handleManualRefresh()}
        problemCount={problems.action.length}
        expiringCount={expiringCount}
        onOpenSettings={() => openSettings('general')}
        onOpenShortcuts={() => patchOverlays({ shortcutsOpen: true })}
        resolvedTheme={resolvedTheme}
        themeMode={themeMode}
        onToggleTheme={toggleTheme}
      />

      <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 pt-5 pb-20 sm:px-6 sm:pb-8">
        {notice && (
          <div
            role="status"
            className="mb-4 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-4 py-2 text-[12px] text-[var(--text)]"
          >
            {notice}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-[var(--low)]/40 bg-[var(--low-soft)] px-4 py-2.5 text-[13px] text-[var(--low)]"
          >
            {error}
          </div>
        )}

        {failedAreas.length > 0 && (
          <div role="alert" className="card mb-3 space-y-2 p-3 text-[13px]">
            <p className="break-words text-[var(--low)]">{[...new Set(Object.values(state.failures))].join(' · ')}</p>
            {failedAreas.map(area => (
              <div key={area} className="flex flex-wrap items-center justify-between gap-2">
                <span>{AREAS[area]} 조회 실패{retained[area] ? ' · 마지막으로 받은 결과를 표시합니다.' : ''}</span>
                <button type="button" className="btn" onClick={() => void loadCurrentView(area)}>{AREAS[area]} 다시 조회</button>
              </div>
            ))}
          </div>
        )}
        <ErrorBoundary
          label={VIEW_LABELS[view]}
          resetKey={`${view}:${loads}`}
          onRetry={() => void loadCurrentView()}
        >
          {view === 'overview' && (
            <OverviewView
              overview={overview}
              failed={Boolean(state.failures.overview)}
              onDiagnostics={() => setView('status')}
              onPeriod={period => {
                const base = defaultUsageQuery();
                if (period === 'week' && overview) {
                  setQuery({ ...base, period: 'custom', granularity: 'day', start: overview.week.start.slice(0, 10),
                    end: new Date(Date.parse(overview.week.end_exclusive) - 1).toISOString().slice(0, 10) });
                } else {
                  setQuery({ ...base, period, granularity: period === 'today' ? 'hour' : 'day' });
                }
                setUsageSubTab('trend');
                setView('usage');
              }}
              limits={limits}
              onOpenQuota={() => setView('quota')}
              onOpenUsageScope={(scope) => {
                setQuery((q) => ({ ...q, scope, period: '30d', granularity: 'day' }));
                setUsageSubTab('trend');
                setView('usage');
              }}
              onOpenProject={(name) => patchOverlays({ selectedProject: name })}
              onOpenEfficiency={(monthKey) => {
                if (monthKey) setEfficiencyMonth(monthKey);
                setUsageSubTab('efficiency');
                setView('usage');
              }}
              onOpenDay={(isoDay) => {
                setQuery((q) => ({ ...q, period: 'custom', start: isoDay, end: isoDay, granularity: 'hour' }));
                setUsageSubTab('trend');
                setView('usage');
              }}
            />
          )}

          {view === 'quota' && (!state.failures.limits || limits) && (
            <Suspense fallback={<ViewFallback />}>
              {limits?.history_days === 0 && (
                <p role="status" className="mb-3 text-[13px] text-[var(--text-secondary)]">
                  {state.failures.limits ? '마지막 한도 요약만 표시합니다.' : '한도 요약을 표시했습니다. 상세 이력을 불러오는 중입니다.'}
                </p>
              )}
              <QuotaView limits={limits} providerStatus={providerStatus} onReload={() => void loadCurrentView()} />
            </Suspense>
          )}

          {view === 'usage' && (
            <Suspense fallback={<ViewFallback />}>
              <UsageView
                usage={usage}
                reports={reports}
                query={query}
                subTab={usageSubTab}
                initialSubMonth={efficiencyMonth}
                loading={usageLoading}
                error={state.usageError}
                onRetry={() => void loadCurrentView()}
                onChangeQuery={(patch) => setQuery((prev) => ({ ...prev, ...patch }))}
                onResetQuery={() => setQuery(defaultUsageQuery())}
                onChangeSubTab={setUsageSubTab}
                onOpenSession={(id) => patchOverlays({ selectedSession: id })}
                onOpenProject={(name) => patchOverlays({ selectedProject: name })}
                onOpenCodexTask={(key) => patchOverlays({ selectedCodexTask: key })}
                onOpenPricingSettings={() => openSettings('pricing')}
                onOpenDiagnostics={() => setView('status')}
              />
            </Suspense>
          )}

          {view === 'reports' && (
            <Suspense fallback={<ViewFallback />}>
              <ReportsView
                reports={reports} calendar={reportCalendar?.calendar ?? null}
                reportsFailed={Boolean(state.failures.reports)}
                calendarFailed={Boolean(state.failures.calendar)}
                refreshKey={loads}
              />
            </Suspense>
          )}

          {view === 'status' && (
            <Suspense fallback={<ViewFallback />}>
              <DiagnosticsView
                sources={allSources}
                providerStatus={providerStatus}
                onTriggerRefresh={handleManualRefresh}
              />
            </Suspense>
          )}
        </ErrorBoundary>
      </main>

      {overlays.selectedSession && (
        <ErrorBoundary label="세션 상세" resetKey={overlays.selectedSession} floating>
          <Suspense fallback={null}>
            <SessionDrawer
              sessionId={overlays.selectedSession}
              onClose={() => patchOverlays({ selectedSession: null })}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {overlays.selectedProject && (
        <ErrorBoundary label="프로젝트 상세" resetKey={overlays.selectedProject} floating>
          <Suspense fallback={null}>
            <ProjectDrawer
              projectName={overlays.selectedProject}
              onClose={() => patchOverlays({ selectedProject: null })}
              onSelectSession={(sid) => patchOverlays({ selectedSession: sid })}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {overlays.selectedCodexTask && (
        <ErrorBoundary label="Codex 작업 상세" resetKey={overlays.selectedCodexTask} floating>
          <Suspense fallback={null}>
            <CodexTaskDrawer
              taskKey={overlays.selectedCodexTask}
              onClose={() => patchOverlays({ selectedCodexTask: null })}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {overlays.settingsOpen && (
        <ErrorBoundary label="설정" floating>
          <Suspense fallback={null}>
            <SettingsModal
              open={overlays.settingsOpen}
              initialTab={overlays.settingsInitialTab}
              onClose={() => patchOverlays({ settingsOpen: false })}
              onSaved={() => {
                void loadCurrentView();
                syncRefreshSeconds();
              }}
              themeMode={themeMode}
              accent={accent}
              onChangeTheme={setTheme}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {overlays.shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutModal open={overlays.shortcutsOpen} onClose={() => patchOverlays({ shortcutsOpen: false })} />
        </Suspense>
      )}
    </div>
  );
}
