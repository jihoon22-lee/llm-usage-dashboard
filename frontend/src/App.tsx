import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CodexTaskDrawer, ProjectDrawer, SessionDrawer, ShortcutModal } from './components/Drawers';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Header, type ViewId } from './components/Header';
import { api, getOfflineSince, readMetaRefreshSeconds } from './lib/api';
import {
  expiringResources,
  kstToday,
  setAntigravityAccounts,
  setClaudeAccounts,
  setResidualName,
  sourceProblems,
} from './lib/format';
import {
  applyTheme,
  getSavedAccent,
  getSavedThemeMode,
  type AccentColor,
  type ThemeMode,
} from './lib/theme';
import type {
  LimitsResponse,
  OverviewResponse,
  ProviderStatusPayload,
  ReportsResponse,
  ResourceRow,
  SourceRow,
  UsageResponse,
} from './lib/types';

const EMPTY_SOURCES: SourceRow[] = [];
import { OverviewView } from './views/OverviewView';
import { QuotaView } from './views/QuotaView';
import type { SettingsTab } from './views/SettingsModal';
import type { UsageQueryState, UsageSubTab } from './views/UsageView';

// Route-level code splitting for heavier secondary views (P2)
const UsageView = lazy(() => import('./views/UsageView').then((m) => ({ default: m.UsageView })));
const ReportsView = lazy(() => import('./views/ReportsView').then((m) => ({ default: m.ReportsView })));
const DiagnosticsView = lazy(() => import('./views/DiagnosticsView').then((m) => ({ default: m.DiagnosticsView })));
const SettingsModal = lazy(() => import('./views/SettingsModal').then((m) => ({ default: m.SettingsModal })));

const LEGACY_VIEWS: Record<string, ViewId> = {
  plan: 'quota',
  analysis: 'usage',
  insights: 'reports',
  sources: 'status',
};

const VIEW_LABELS: Record<ViewId, string> = {
  overview: '개요',
  quota: '한도',
  usage: '사용량',
  reports: '리포트',
  status: '진단',
};

const VALID_PERIODS = new Set(['1h', 'today', '7d', '30d', 'all', 'custom']);
const VALID_GRANS = new Set(['hour', 'day', 'week', 'month']);
const VALID_GROUPS = new Set(['provider', 'route', 'model', 'project', 'account', 'effort']);
const VALID_COMPARES = new Set(['', 'previous', 'week', 'month']);
const VALID_SUBTABS = new Set<UsageSubTab>(['trend', 'projects', 'efficiency', 'codex']);

function defaultUsageQuery(): UsageQueryState {
  const today = kstToday();
  return {
    period: '7d',
    start: today,
    end: today,
    granularity: 'day',
    group: 'provider',
    scope: '',
    compare: '',
    cumulative: false,
  };
}

function readViewFromUrl(): ViewId {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('view') || '';
  if (raw in LEGACY_VIEWS) {
    const mapped = LEGACY_VIEWS[raw];
    params.set('view', mapped);
    window.history.replaceState(null, '', `/?${params.toString()}`);
    return mapped;
  }
  if (raw === 'quota' || raw === 'usage' || raw === 'reports' || raw === 'status' || raw === 'overview') {
    return raw;
  }
  return 'overview';
}

function readQueryFromUrl(): UsageQueryState {
  const params = new URLSearchParams(window.location.search);
  const base = defaultUsageQuery();
  const period = params.get('period') || base.period;
  const granularity = params.get('granularity') || base.granularity;
  const group = params.get('group') || base.group;
  const compare = params.get('compare') || '';
  const start = params.get('start') || base.start;
  const end = params.get('end') || base.end;
  return {
    period: VALID_PERIODS.has(period) ? period : base.period,
    start: /^\d{4}-\d{2}-\d{2}$/.test(start) ? start : base.start,
    end: /^\d{4}-\d{2}-\d{2}$/.test(end) ? end : base.end,
    granularity: VALID_GRANS.has(granularity) ? granularity : base.granularity,
    group: VALID_GROUPS.has(group) ? group : base.group,
    scope: params.get('scope') || '',
    compare: VALID_COMPARES.has(compare) ? compare : '',
    cumulative: params.get('cumulative') === '1',
  };
}

function readSubTabFromUrl(): UsageSubTab {
  const params = new URLSearchParams(window.location.search);
  const sub = params.get('sub') as UsageSubTab | null;
  return sub && VALID_SUBTABS.has(sub) ? sub : 'trend';
}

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
  const [view, setView] = useState<ViewId>(() => readViewFromUrl());
  const [usageSubTab, setUsageSubTab] = useState<UsageSubTab>(() => readSubTabFromUrl());
  const [efficiencyMonth, setEfficiencyMonth] = useState<string>('current');
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getSavedThemeMode());
  const [accent, setAccent] = useState<AccentColor>(() => getSavedAccent());
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() =>
    applyTheme(getSavedThemeMode(), getSavedAccent())
  );

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [limits, setLimits] = useState<LimitsResponse | null>(null);
  // Providers' public status pages; never cached offline, so a failed read is simply unknown.
  const [providerStatus, setProviderStatus] = useState<ProviderStatusPayload | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [reports, setReports] = useState<ReportsResponse | null>(null);
  const [reportCalendar, setReportCalendar] = useState<Pick<UsageResponse, 'calendar'> | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('general');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [selectedCodexTask, setSelectedCodexTask] = useState<string | null>(null);
  const [refreshSeconds, setRefreshSeconds] = useState<number>(() => readMetaRefreshSeconds());

  const [query, setQuery] = useState<UsageQueryState>(() => readQueryFromUrl());

  const abortRef = useRef<AbortController | null>(null);
  // Counts completed loads: new data clears a view's render error (see ErrorBoundary).
  const [loads, setLoads] = useState(0);
  const refreshController = useRef(new AbortController());
  const refreshCount = useRef(0);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice((cur) => (cur === text ? '' : cur)), 4000);
  }, []);

  // Sync view & usage filter state to URL query parameters (P2)
  useEffect(() => {
    const params = new URLSearchParams();
    if (view !== 'overview') params.set('view', view);
    if (view === 'usage') {
      if (query.period !== '7d') params.set('period', query.period);
      if (query.period === 'custom') {
        params.set('start', query.start);
        params.set('end', query.end);
      }
      if (query.granularity !== 'day') params.set('granularity', query.granularity);
      if (query.group !== 'provider') params.set('group', query.group);
      if (query.scope) params.set('scope', query.scope);
      if (query.compare) params.set('compare', query.compare);
      if (query.cumulative) params.set('cumulative', '1');
      if (usageSubTab !== 'trend') params.set('sub', usageSubTab);
    }
    const qs = params.toString();
    const target = qs ? `/?${qs}` : '/';
    if (window.location.pathname + window.location.search !== target) {
      window.history.replaceState(null, '', target);
    }
  }, [view, query, usageSubTab]);

  // Apply theme & listen to system color scheme changes
  useEffect(() => {
    setResolvedTheme(applyTheme(themeMode, accent));
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (themeMode === 'system') setResolvedTheme(applyTheme('system', accent));
    };
    mq?.addEventListener?.('change', onChange);
    return () => mq?.removeEventListener?.('change', onChange);
  }, [themeMode, accent]);

  useEffect(() => {
    const controller = new AbortController();
    refreshController.current = controller;
    return () => controller.abort();
  }, []);

  const selectView = useCallback((next: ViewId) => {
    setView(next);
  }, []);

  const openSettings = useCallback((tab: SettingsTab = 'general') => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  }, []);

  const fetchLimits = useCallback(async (signal?: AbortSignal) => {
    const data = await api<LimitsResponse>('/api/limits', undefined, { signal });
    setClaudeAccounts(data.claude_accounts);
    setAntigravityAccounts(data.antigravity_accounts);
    setLimits(data);
    return data;
  }, []);

  const fetchProviderStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const col = await api<{ provider_status?: ProviderStatusPayload }>('/api/collection', undefined, { signal });
      setProviderStatus(col.provider_status ?? null);
    } catch {
      // Not an error of the dashboard's own collection: shown as 상태 미확인, never as the last value.
      if (!signal?.aborted) setProviderStatus(null);
    }
  }, []);

  const fetchOverview = useCallback(
    async (signal?: AbortSignal) => {
      const [ov] = await Promise.all([
        api<OverviewResponse>('/api/overview', undefined, { signal }),
        fetchLimits(signal),
      ]);
      setOverview(ov);
    },
    [fetchLimits]
  );

  const fetchUsage = useCallback(async (q: UsageQueryState, signal?: AbortSignal) => {
    setUsageLoading(true);
    try {
      const params = new URLSearchParams({
        period: q.period,
        granularity: q.granularity,
        group: q.group,
        sections: 'all',
      });
      if (q.period === 'custom') {
        params.set('start', q.start);
        params.set('end', q.end);
      }
      if (q.scope) params.set('scope', q.scope);
      if (q.compare) params.set('compare', q.compare);
      if (q.cumulative) params.set('cumulative', '1');
      const data = await api<UsageResponse>(`/api/usage?${params.toString()}`, undefined, { signal });
      setClaudeAccounts(data.claude_accounts);
      setAntigravityAccounts(data.antigravity_accounts);
      setResidualName(data.residual_label);
      setUsage(data);
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const fetchReportsOnly = useCallback(async (signal?: AbortSignal) => {
    const rep = await api<ReportsResponse>('/api/reports', undefined, { signal });
    setReports(rep);
    return rep;
  }, []);

  const fetchReports = useCallback(
    async (signal?: AbortSignal) => {
      const [, data] = await Promise.all([
        fetchReportsOnly(signal),
        api<Pick<UsageResponse, 'calendar'>>('/api/usage?period=7d&sections=insights', undefined, { signal }),
      ]);
      setReportCalendar(data);
    },
    [fetchReportsOnly]
  );

  const loadCurrentView = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setError('');
    try {
      if (view === 'overview') await fetchOverview(ac.signal);
      else if (view === 'quota' || view === 'status') {
        void fetchProviderStatus(ac.signal);
        await fetchLimits(ac.signal);
      }
      else if (view === 'usage')
        await Promise.all([
          fetchUsage(query, ac.signal),
          limits ? Promise.resolve() : fetchLimits(ac.signal),
          reports ? Promise.resolve() : fetchReportsOnly(ac.signal),
        ]);
      else if (view === 'reports') await Promise.all([fetchReports(ac.signal), fetchLimits(ac.signal)]);
      setLoads((n) => n + 1);
    } catch (e) {
      if (!ac.signal.aborted) {
        setError(String((e as Error)?.message || e));
      }
    }
  }, [view, query, fetchOverview, fetchLimits, fetchProviderStatus, fetchUsage, fetchReportsOnly, fetchReports, limits, reports]);

  useEffect(() => {
    void loadCurrentView();
    return () => abortRef.current?.abort();
  }, [view, query]); // eslint-disable-line react-hooks/exhaustive-deps

  const currentLoader = useRef(loadCurrentView);
  useEffect(() => { currentLoader.current = loadCurrentView; }, [loadCurrentView]);

  // Auto-refresh interval driven by server refresh_seconds (updated live on settings save)
  useEffect(() => {
    const ms = refreshSeconds * 1000;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void currentLoader.current();
    }, ms);
    return () => clearInterval(id);
  }, [refreshSeconds]);

  // Manual refresh with /api/collection completion tracking (B-4)
  const handleManualRefresh = useCallback(
    async (targets?: string[]) => {
      const { signal } = refreshController.current;
      refreshCount.current++;
      setRefreshing(true);
      setError('');
      try {
        const res = await api<{ accepted?: boolean; request_id?: number }>(
          '/api/refresh',
          targets ? { targets } : {},
          { method: 'POST', signal }
        );
        const reqId = res?.request_id ?? 0;
        if (reqId > 0) {
          let completed = false;
          for (let attempt = 0; attempt < 12; attempt++) {
            await new Promise<void>((resolve) => window.setTimeout(resolve, 1200));
            if (signal.aborted) return;
            try {
              const col = await api<{ completed_id?: number }>('/api/collection', undefined, { signal });
              if ((col.completed_id ?? 0) >= reqId) {
                completed = true;
                break;
              }
            } catch {
              break;
            }
          }
          if (signal.aborted) return;
          await currentLoader.current();
          showNotice(completed ? '수집 갱신을 완료했습니다.' : '갱신 요청을 보냈습니다. 백그라운드에서 계속 반영됩니다.');
        } else {
          if (signal.aborted) return;
          await currentLoader.current();
          showNotice('화면을 새로고침했습니다.');
        }
      } catch (e) {
        if (!signal.aborted) setError(String((e as Error)?.message || e));
      } finally {
        refreshCount.current--;
        if (!signal.aborted && refreshCount.current === 0) setRefreshing(false);
      }
    },
    [showNotice]
  );

  const handleToggleTheme = useCallback(() => {
    const next: ThemeMode = resolvedTheme === 'dark' ? 'light' : 'dark';
    setThemeMode(next);
  }, [resolvedTheme]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || shortcutsOpen || selectedSession || selectedProject || selectedCodexTask) {
        return;
      }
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
      if (e.key === '1') selectView('overview');
      else if (e.key === '2') selectView('quota');
      else if (e.key === '3') selectView('usage');
      else if (e.key === '4') selectView('reports');
      else if (e.key === '5') selectView('status');
      else if (e.key === ',') openSettings('general');
      else if (e.key === '?') setShortcutsOpen(true);
      else if (e.key === 'r') void handleManualRefresh();
      else if (e.key === 't') handleToggleTheme();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    settingsOpen,
    shortcutsOpen,
    selectedSession,
    selectedProject,
    selectedCodexTask,
    selectView,
    openSettings,
    handleManualRefresh,
    handleToggleTheme,
  ]);

  const currentStats = view === 'usage' && usage ? usage : limits;
  const offlineSince = getOfflineSince(
    limits,
    view === 'overview' ? overview : null,
    view === 'usage' ? usage : null,
    view === 'reports' || (view === 'usage' && usageSubTab === 'efficiency') ? reports : null,
    view === 'reports' ? reportCalendar : null,
  );
  const collectedAt = currentStats?.collected_at ?? overview?.collected_at ?? null;
  const allSources = currentStats?.sources ?? EMPTY_SOURCES;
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
        onSelectView={selectView}
        collectedAt={collectedAt}
        offlineSince={offlineSince}
        refreshing={refreshing}
        onRefresh={() => void handleManualRefresh()}
        problemCount={problems.action.length}
        expiringCount={expiringCount}
        onOpenSettings={() => openSettings('general')}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        resolvedTheme={resolvedTheme}
        themeMode={themeMode}
        onToggleTheme={handleToggleTheme}
      />

      <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 pt-5 pb-20 sm:px-6 sm:pb-8">
        {notice && (
          <div
            role="status"
            className="mb-4 rounded-lg border border-[var(--ok)]/40 bg-[var(--ok-soft)] px-4 py-2 text-[12px] text-[var(--ok)]"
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

        <ErrorBoundary
          label={VIEW_LABELS[view]}
          resetKey={`${view}:${loads}`}
          onRetry={() => void loadCurrentView()}
        >
          {view === 'overview' && (
            <OverviewView
              overview={overview}
              limits={limits}
              onOpenQuota={() => selectView('quota')}
              onOpenUsageScope={(scope) => {
                setQuery((q) => ({ ...q, scope, period: '30d', granularity: 'day' }));
                setUsageSubTab('trend');
                selectView('usage');
              }}
              onOpenProject={setSelectedProject}
              onOpenEfficiency={(monthKey) => {
                if (monthKey) setEfficiencyMonth(monthKey);
                setUsageSubTab('efficiency');
                selectView('usage');
              }}
              onOpenDay={(isoDay) => {
                setQuery((q) => ({ ...q, period: 'custom', start: isoDay, end: isoDay, granularity: 'hour' }));
                setUsageSubTab('trend');
                selectView('usage');
              }}
            />
          )}

          {view === 'quota' && (
            <QuotaView limits={limits} providerStatus={providerStatus} onReload={() => void loadCurrentView()} />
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
                onChangeQuery={(patch) => setQuery((prev) => ({ ...prev, ...patch }))}
                onResetQuery={() => setQuery(defaultUsageQuery())}
                onChangeSubTab={setUsageSubTab}
                onOpenSession={setSelectedSession}
                onOpenProject={setSelectedProject}
                onOpenCodexTask={setSelectedCodexTask}
                onOpenPricingSettings={() => openSettings('pricing')}
              />
            </Suspense>
          )}

          {view === 'reports' && (
            <Suspense fallback={<ViewFallback />}>
              <ReportsView reports={reports} calendar={reportCalendar?.calendar || []} />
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

      <ErrorBoundary label="세션 상세" resetKey={selectedSession} floating>
        <SessionDrawer sessionId={selectedSession} onClose={() => setSelectedSession(null)} />
      </ErrorBoundary>
      <ErrorBoundary label="프로젝트 상세" resetKey={selectedProject} floating>
        <ProjectDrawer
          projectName={selectedProject}
          onClose={() => setSelectedProject(null)}
          onSelectSession={setSelectedSession}
        />
      </ErrorBoundary>
      <ErrorBoundary label="Codex 작업 상세" resetKey={selectedCodexTask} floating>
        <CodexTaskDrawer taskKey={selectedCodexTask} onClose={() => setSelectedCodexTask(null)} />
      </ErrorBoundary>
      {settingsOpen && (
        <ErrorBoundary label="설정" floating>
          <Suspense fallback={null}>
            <SettingsModal
              open={settingsOpen}
              initialTab={settingsInitialTab}
              onClose={() => setSettingsOpen(false)}
              onSaved={() => {
                void loadCurrentView();
                void api<{ refresh_seconds?: number }>('/api/bootstrap')
                  .then((boot) => {
                    const sec = Number(boot?.refresh_seconds);
                    if (Number.isFinite(sec) && sec >= 30 && sec <= 3600) setRefreshSeconds(sec);
                  })
                  .catch(() => {});
              }}
              themeMode={themeMode}
              accent={accent}
              onChangeTheme={(mode, acc) => {
                setThemeMode(mode);
                setAccent(acc);
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      <ShortcutModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
