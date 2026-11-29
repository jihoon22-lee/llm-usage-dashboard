import { useCallback, useEffect, useRef, useState } from 'react';
import { ProjectDrawer, SessionDrawer, ShortcutModal } from './components/Drawers';
import { Header, type ViewId } from './components/Header';
import { api, getOfflineSince, readMetaRefreshSeconds } from './lib/api';
import { kstToday, setClaudeAccounts, setResidualName, sourceProblems } from './lib/format';
import {
  applyTheme,
  getSavedAccent,
  getSavedThemeMode,
  type AccentColor,
  type ThemeMode,
} from './lib/theme';
import type { LimitsResponse, OverviewResponse, ReportsResponse, UsageResponse } from './lib/types';
import { DiagnosticsView } from './views/DiagnosticsView';
import { OverviewView } from './views/OverviewView';
import { QuotaView } from './views/QuotaView';
import { ReportsView } from './views/ReportsView';
import { SettingsModal } from './views/SettingsModal';
import { UsageView, type UsageQueryState } from './views/UsageView';

const LEGACY_VIEWS: Record<string, ViewId> = {
  plan: 'quota',
  analysis: 'usage',
  insights: 'reports',
  sources: 'status',
};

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

export function App() {
  const [view, setView] = useState<ViewId>(() => readViewFromUrl());
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getSavedThemeMode());
  const [accent, setAccent] = useState<AccentColor>(() => getSavedAccent());
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => applyTheme(getSavedThemeMode(), getSavedAccent()));

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [limits, setLimits] = useState<LimitsResponse | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [reports, setReports] = useState<ReportsResponse | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [offlineSince, setOfflineSince] = useState(0);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);

  const [query, setQuery] = useState<UsageQueryState>(() => {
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
  });

  const abortRef = useRef<AbortController | null>(null);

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

  // Offline event listener
  useEffect(() => {
    const sync = () => setOfflineSince(getOfflineSince());
    window.addEventListener('llm-data-source-change', sync);
    return () => window.removeEventListener('llm-data-source-change', sync);
  }, []);

  const selectView = useCallback((next: ViewId) => {
    setView(next);
    const params = new URLSearchParams(window.location.search);
    if (next === 'overview') params.delete('view');
    else params.set('view', next);
    const qs = params.toString();
    window.history.replaceState(null, '', qs ? `/?${qs}` : '/');
  }, []);

  const fetchLimits = useCallback(async (signal?: AbortSignal) => {
    const data = await api<LimitsResponse>('/api/limits', undefined, { signal });
    setClaudeAccounts(data.claude_accounts);
    setLimits(data);
    return data;
  }, []);

  const fetchOverview = useCallback(async (signal?: AbortSignal) => {
    const [ov] = await Promise.all([
      api<OverviewResponse>('/api/overview', undefined, { signal }),
      fetchLimits(signal),
    ]);
    setOverview(ov);
  }, [fetchLimits]);

  const fetchUsage = useCallback(
    async (q: UsageQueryState, signal?: AbortSignal) => {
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
        setResidualName(data.residual_label);
        setUsage(data);
      } finally {
        setUsageLoading(false);
      }
    },
    []
  );

  const fetchReports = useCallback(
    async (signal?: AbortSignal) => {
      const [rep] = await Promise.all([
        api<ReportsResponse>('/api/reports', undefined, { signal }),
        usage?.calendar ? Promise.resolve() : fetchUsage(query, signal),
      ]);
      setReports(rep);
    },
    [fetchUsage, query, usage?.calendar]
  );

  const loadCurrentView = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setError('');
    try {
      if (view === 'overview') await fetchOverview(ac.signal);
      else if (view === 'quota' || view === 'status') await fetchLimits(ac.signal);
      else if (view === 'usage') await Promise.all([fetchUsage(query, ac.signal), limits ? Promise.resolve() : fetchLimits(ac.signal)]);
      else if (view === 'reports') await fetchReports(ac.signal);
      setOfflineSince(getOfflineSince());
    } catch (e) {
      if (!ac.signal.aborted) {
        setError(String((e as Error)?.message || e));
      }
    }
  }, [view, query, fetchOverview, fetchLimits, fetchUsage, fetchReports, limits]);

  useEffect(() => {
    void loadCurrentView();
    return () => abortRef.current?.abort();
  }, [view, query]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-refresh interval driven by <meta name="llm-refresh">
  useEffect(() => {
    const ms = readMetaRefreshSeconds() * 1000;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void loadCurrentView();
    }, ms);
    return () => clearInterval(id);
  }, [loadCurrentView]);

  const handleManualRefresh = useCallback(
    async (targets?: string[]) => {
      setRefreshing(true);
      setError('');
      try {
        await api('/api/refresh', targets ? { targets } : {}, { method: 'POST' });
        await loadCurrentView();
      } catch (e) {
        setError(String((e as Error)?.message || e));
      } finally {
        setRefreshing(false);
      }
    },
    [loadCurrentView]
  );

  const handleToggleTheme = useCallback(() => {
    const next: ThemeMode = resolvedTheme === 'dark' ? 'light' : 'dark';
    setThemeMode(next);
  }, [resolvedTheme]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '1') selectView('overview');
      else if (e.key === '2') selectView('quota');
      else if (e.key === '3') selectView('usage');
      else if (e.key === '4') selectView('reports');
      else if (e.key === '5') selectView('status');
      else if (e.key === ',') setSettingsOpen(true);
      else if (e.key === '?') setShortcutsOpen(true);
      else if (e.key === 'r') void handleManualRefresh();
      else if (e.key === 't') handleToggleTheme();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectView, handleManualRefresh, handleToggleTheme]);

  const collectedAt = overview?.collected_at ?? limits?.collected_at ?? usage?.collected_at ?? null;
  const allSources = limits?.sources || usage?.sources || [];
  const problems = sourceProblems(allSources);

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
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        resolvedTheme={resolvedTheme}
        themeMode={themeMode}
        onToggleTheme={handleToggleTheme}
      />

      <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 py-5 sm:px-6">
        {error && (
          <div role="alert" className="mb-4 rounded-lg border border-[var(--low)]/40 bg-[var(--low-soft)] px-4 py-2.5 text-[13px] text-[var(--low)]">
            {error}
          </div>
        )}

        {view === 'overview' && (
          <OverviewView
            overview={overview}
            limits={limits}
            onOpenQuota={() => selectView('quota')}
            onOpenUsageScope={(scope) => {
              setQuery((q) => ({ ...q, scope, period: '30d', granularity: 'day' }));
              selectView('usage');
            }}
            onOpenProject={setSelectedProject}
          />
        )}

        {view === 'quota' && <QuotaView limits={limits} onReload={() => void loadCurrentView()} />}

        {view === 'usage' && (
          <UsageView
            usage={usage}
            query={query}
            loading={usageLoading}
            onChangeQuery={(patch) => setQuery((prev) => ({ ...prev, ...patch }))}
            onOpenSession={setSelectedSession}
            onOpenProject={setSelectedProject}
          />
        )}

        {view === 'reports' && <ReportsView reports={reports} calendar={usage?.calendar || []} />}

        {view === 'status' && (
          <DiagnosticsView sources={allSources} onTriggerRefresh={handleManualRefresh} />
        )}
      </main>

      <SessionDrawer sessionId={selectedSession} onClose={() => setSelectedSession(null)} />
      <ProjectDrawer
        projectName={selectedProject}
        onClose={() => setSelectedProject(null)}
        onSelectSession={setSelectedSession}
      />
      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => void loadCurrentView()}
        themeMode={themeMode}
        accent={accent}
        onChangeTheme={(mode, acc) => {
          setThemeMode(mode);
          setAccent(acc);
        }}
      />
      <ShortcutModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
