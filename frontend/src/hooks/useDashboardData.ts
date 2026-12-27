import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { ViewId } from '../components/Header';
import { api, readMetaRefreshSeconds } from '../lib/api';
import { COLLECTION_TIMEOUT_MS, waitForRefresh } from '../lib/refresh';
import { setAntigravityAccounts, setClaudeAccounts, setResidualName } from '../lib/format';
import type {
  CollectionStatusResponse,
  LimitsResponse,
  OverviewResponse,
  ProviderStatusPayload,
  ReportsResponse,
  DashboardUsage,
  UsageCalendarResponse,
} from '../lib/types';
import type { UsageQueryState, UsageSubTab } from '../views/usage/types';

export const AREAS = {
  overview: '개요',
  limits: '한도',
  reports: '리포트',
  calendar: '활동 달력',
  provider: '제공사 상태',
} as const;
export type Area = keyof typeof AREAS;

interface DashboardState {
  failures: Partial<Record<Area, string>>;
  overview: OverviewResponse | null;
  limits: LimitsResponse | null;
  providerStatus: ProviderStatusPayload | null;
  usage: DashboardUsage | null;
  reports: ReportsResponse | null;
  reportCalendar: UsageCalendarResponse | null;
  usageLoading: boolean;
  usagePath: string;
  usageError: string;
  refreshing: boolean;
  notice: string;
  error: string;
  loads: number;
  refreshSeconds: number;
}

type DashboardAction =
  | { type: 'patch'; patch: Partial<DashboardState> }
  | { type: 'incLoads' }
  | { type: 'failure'; area: Area; message: string }
  | { type: 'startUsage'; path: string }
  | { type: 'clearNoticeIf'; text: string };

function reducer(state: DashboardState, action: DashboardAction): DashboardState {
  if (action.type === 'startUsage') {
    return {
      ...state,
      usagePath: action.path,
      usageLoading: true,
      usageError: '',
      usage: state.usagePath === action.path ? state.usage : null,
    };
  }
  if (action.type === 'failure') {
    const failures = { ...state.failures };
    if (action.message) failures[action.area] = action.message;
    else delete failures[action.area];
    return { ...state, failures };
  }
  if (action.type === 'incLoads') return { ...state, loads: state.loads + 1 };
  if (action.type === 'clearNoticeIf') {
    return state.notice === action.text ? { ...state, notice: '' } : state;
  }
  return { ...state, ...action.patch };
}

function initialState(): DashboardState {
  return {
    failures: {},
    overview: null,
    limits: null,
    providerStatus: null,
    usage: null,
    reports: null,
    reportCalendar: null,
    usageLoading: false,
    usagePath: '',
    usageError: '',
    refreshing: false,
    notice: '',
    error: '',
    loads: 0,
    refreshSeconds: readMetaRefreshSeconds(),
  };
}

function usagePath(q: UsageQueryState, tab: UsageSubTab): string {
  const params = new URLSearchParams({
    period: q.period,
    granularity: q.granularity,
    group: q.group,
    sections: tab === 'projects' || tab === 'efficiency' ? tab : 'core',
  });
  if (q.period === 'custom') {
    params.set('start', q.start);
    params.set('end', q.end);
  }
  if (q.scope) params.set('scope', q.scope);
  if (q.compare) params.set('compare', q.compare);
  if (q.cumulative) params.set('cumulative', '1');
  return `/api/usage?${params.toString()}`;
}

export function useDashboardData(view: ViewId, query: UsageQueryState, tab: UsageSubTab = 'trend') {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);
  const abortRef = useRef<AbortController | null>(null);
  const refreshController = useRef(new AbortController());
  const refreshWait = useRef<AbortController | null>(null);
  const limitsLoadedRef = useRef(false);
  const lastLoadedAtRef = useRef(0);

  const noticeTimer = useRef<number | undefined>(undefined);
  const showNotice = useCallback((text: string) => {
    window.clearTimeout(noticeTimer.current);
    dispatch({ type: 'patch', patch: { notice: text } });
    noticeTimer.current = window.setTimeout(() => dispatch({ type: 'clearNoticeIf', text }), 4000);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    refreshController.current = controller;
    return () => {
      controller.abort();
      window.clearTimeout(noticeTimer.current);
      refreshWait.current?.abort();
    };
  }, []);

  const fetchLimits = useCallback(async (signal: AbortSignal, currentView: ViewId) => {
    const endpoint = currentView === 'overview' ? '/api/limits?summary=1'
      : currentView === 'quota' ? '/api/limits' : '/api/limits?history=0';
    const data = await api<LimitsResponse>(endpoint, undefined, { signal });
    if (signal.aborted) return;
    setClaudeAccounts(data.claude_accounts);
    setAntigravityAccounts(data.antigravity_accounts);
    limitsLoadedRef.current = true;
    dispatch({ type: 'patch', patch: { limits: data } });
    return data;
  }, []);

  const path = usagePath(query, tab);
  const fetchUsage = useCallback(
    async (signal: AbortSignal) => {
      dispatch({ type: 'startUsage', path });
      try {
        const data = await api<DashboardUsage>(path, undefined, { signal });
        if (signal.aborted) return;
        if (
          data?.period !== query.period ||
          !Array.isArray(data.rows) ||
          (tab === 'projects' && (!Array.isArray(data.projects) || !Array.isArray(data.sessions))) ||
          (tab === 'efficiency' && !data.insights)
        ) {
          throw new Error('조회 조건에 맞는 사용량 응답을 받지 못했습니다.');
        }
        setClaudeAccounts(data.claude_accounts);
        setAntigravityAccounts(data.antigravity_accounts);
        setResidualName(data.residual_label);
        dispatch({ type: 'patch', patch: { usage: data, usageLoading: false } });
      } catch (error) {
        if (signal.aborted) return;
        const usageError = error instanceof Error ? error.message : String(error);
        dispatch({ type: 'patch', patch: { usageError, usageLoading: false } });
      }
    },
    [path, query.period, tab]
  );

  const loadCurrentView = useCallback(
    async (only?: Area) => {
      // A view or filter change cancels everything. A retry shares the current signal
      // so a slow sibling can still finish and keep its own observation time.
      if (!only) {
        abortRef.current?.abort();
        abortRef.current = new AbortController();
        dispatch({ type: 'patch', patch: { error: '', failures: {} } });
      }
      const signal = abortRef.current?.signal;
      if (!signal || signal.aborted) return;
      const tasks: Promise<unknown>[] = [];
      const run = (area: Area, fetch: () => Promise<unknown>) => {
        if (only && only !== area) return;
        if (only) dispatch({ type: 'failure', area, message: '' });
        tasks.push(
          fetch().catch((error) => {
            if (signal.aborted) return;
            if (area === 'provider') dispatch({ type: 'patch', patch: { providerStatus: null } });
            dispatch({ type: 'failure', area, message: error instanceof Error ? error.message : String(error) });
          })
        );
      };

      if (view === 'overview') {
        run('overview', async () => {
          const overview = await api<OverviewResponse>('/api/overview', undefined, { signal });
          if (!signal.aborted) dispatch({ type: 'patch', patch: { overview } });
        });
      }
      if (view === 'quota' || view === 'status') {
        run('provider', async () => {
          const data = await api<CollectionStatusResponse>('/api/collection', undefined, {
            signal,
            timeout: COLLECTION_TIMEOUT_MS,
          });
          if (!signal.aborted) dispatch({ type: 'patch', patch: { providerStatus: data.provider_status ?? null } });
        });
      }
      if (view === 'usage' && !only) tasks.push(fetchUsage(signal));
      if (view !== 'usage' || !limitsLoadedRef.current || only === 'limits') {
        run('limits', () => fetchLimits(signal, view));
      }
      if (view === 'reports' || (view === 'usage' && tab === 'efficiency')) {
        run('reports', async () => {
          const reports = await api<ReportsResponse>('/api/reports', undefined, { signal });
          if (!signal.aborted) dispatch({ type: 'patch', patch: { reports } });
        });
      }
      if (view === 'reports') {
        run('calendar', async () => {
          const data = await api<UsageCalendarResponse>('/api/usage?period=7d&sections=calendar', undefined, {
            signal,
          });
          if (!signal.aborted) dispatch({ type: 'patch', patch: { reportCalendar: data } });
        });
      }
      await Promise.all(tasks);
      if (!signal.aborted) {
        if (!only) lastLoadedAtRef.current = Date.now();
        dispatch({ type: 'incLoads' });
      }
    },
    [view, tab, fetchLimits, fetchUsage]
  );

  useEffect(() => {
    void loadCurrentView();
    return () => abortRef.current?.abort();
  }, [loadCurrentView]);

  const currentLoader = useRef(loadCurrentView);
  useEffect(() => {
    currentLoader.current = loadCurrentView;
  }, [loadCurrentView]);

  useEffect(() => {
    const ms = state.refreshSeconds * 1000;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void currentLoader.current();
    }, ms);
    const onVisibility = () => {
      if (
        document.visibilityState === 'visible' &&
        lastLoadedAtRef.current &&
        Date.now() - lastLoadedAtRef.current >= ms
      ) {
        void currentLoader.current();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [state.refreshSeconds]);

  const handleManualRefresh = useCallback(
    async (targets?: string[]) => {
      // A second manual request may add targets. Keep the POST alive and
      // let only the most recent waiter reload the screen or announce results.
      refreshWait.current?.abort();
      const waiter = new AbortController();
      refreshWait.current = waiter;
      const { signal } = waiter;
      dispatch({ type: 'patch', patch: { refreshing: true, error: '', notice: '' } });
      const reload = () => {
        limitsLoadedRef.current = false;
        void currentLoader.current();
      };
      try {
        const response = await api<{ accepted: boolean; request_id: number }>(
          '/api/refresh',
          targets ? { targets } : {},
          { method: 'POST', signal: refreshController.current.signal }
        );
        if (signal.aborted) return;
        const requestId = response?.request_id;
        const accepted = response?.accepted && Number.isSafeInteger(requestId) && requestId > 0;
        if (accepted) {
          dispatch({ type: 'patch', patch: { notice: '갱신 요청을 접수했습니다. 수집 결과를 기다리는 중입니다.' } });
        }
        const message =
          accepted
            ? await waitForRefresh(requestId, signal, () => {
                reload();
                dispatch({ type: 'patch', patch: { notice: '기본 갱신 처리 · 후속 조회 중입니다.' } });
              })
            : '수집 요청 ID를 확인하지 못했습니다. 진단에서 상태를 확인하세요.';
        if (signal.aborted) return;
        reload();
        showNotice(message);
      } catch (e) {
        if (!signal.aborted) dispatch({ type: 'patch', patch: { error: String((e as Error)?.message || e) } });
      } finally {
        if (!signal.aborted) {
          refreshWait.current = null;
          dispatch({ type: 'patch', patch: { refreshing: false } });
        }
      }
    },
    [showNotice]
  );

  const syncRefreshSeconds = useCallback(() => {
    void api<{ refresh_seconds?: number }>('/api/bootstrap')
      .then((boot) => {
        const sec = Number(boot?.refresh_seconds);
        if (Number.isFinite(sec) && sec >= 30 && sec <= 3600) {
          dispatch({ type: 'patch', patch: { refreshSeconds: sec } });
        }
      })
      .catch(() => {});
  }, []);

  // A filter change renders before the effect starts its request. Never expose
  // the previous response (or its error) under a different set of controls.
  const visible =
    view === 'usage' && state.usagePath !== path
      ? { ...state, usage: null, usageError: '', usageLoading: true }
      : state;
  return { state: visible, loadCurrentView, handleManualRefresh, syncRefreshSeconds };
}
