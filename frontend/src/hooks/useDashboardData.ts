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
  UsageResponse,
} from '../lib/types';
import type { UsageQueryState } from '../views/usage/types';

interface DashboardState {
  overview: OverviewResponse | null;
  limits: LimitsResponse | null;
  providerStatus: ProviderStatusPayload | null;
  usage: UsageResponse | null;
  reports: ReportsResponse | null;
  reportCalendar: Pick<UsageResponse, 'calendar'> | null;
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
  | { type: 'clearNoticeIf'; text: string };

function reducer(state: DashboardState, action: DashboardAction): DashboardState {
  if (action.type === 'incLoads') return { ...state, loads: state.loads + 1 };
  if (action.type === 'clearNoticeIf') {
    return state.notice === action.text ? { ...state, notice: '' } : state;
  }
  return { ...state, ...action.patch };
}

function initialState(): DashboardState {
  return {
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

function usagePath(q: UsageQueryState): string {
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
  return `/api/usage?${params.toString()}`;
}

export function useDashboardData(view: ViewId, query: UsageQueryState) {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);
  const abortRef = useRef<AbortController | null>(null);
  const refreshController = useRef(new AbortController());
  const refreshWait = useRef<AbortController | null>(null);
  const limitsLoadedRef = useRef(false);
  const reportsLoadedRef = useRef(false);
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

  const fetchLimits = useCallback(async (signal?: AbortSignal, includeHistory = true) => {
    const endpoint = includeHistory ? '/api/limits' : '/api/limits?history=0';
    const data = await api<LimitsResponse>(endpoint, undefined, signal ? { signal } : {});
    if (signal?.aborted) return;
    setClaudeAccounts(data.claude_accounts);
    setAntigravityAccounts(data.antigravity_accounts);
    limitsLoadedRef.current = true;
    dispatch({ type: 'patch', patch: { limits: data } });
    return data;
  }, []);

  const fetchProviderStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const col = await api<CollectionStatusResponse>(
        '/api/collection',
        undefined,
        signal ? { signal, timeout: COLLECTION_TIMEOUT_MS } : { timeout: COLLECTION_TIMEOUT_MS }
      );
      if (signal?.aborted) return;
      dispatch({ type: 'patch', patch: { providerStatus: col.provider_status ?? null } });
    } catch {
      if (!signal?.aborted) dispatch({ type: 'patch', patch: { providerStatus: null } });
    }
  }, []);

  const fetchOverview = useCallback(
    async (signal?: AbortSignal) => {
      const [ov] = await Promise.all([
        api<OverviewResponse>('/api/overview', undefined, signal ? { signal } : {}),
        fetchLimits(signal, false),
      ]);
      if (!signal?.aborted) dispatch({ type: 'patch', patch: { overview: ov } });
    },
    [fetchLimits]
  );

  const path = usagePath(query);
  const fetchUsage = useCallback(async (signal: AbortSignal) => {
    dispatch({ type: 'patch', patch: { usageLoading: true, usagePath: path, usage: null, usageError: '' } });
    try {
      const data = await api<UsageResponse>(path, undefined, { signal });
      if (signal.aborted) return;
      if (data?.period !== query.period || !Array.isArray(data.rows)) {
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
  }, [path, query.period]);

  const fetchReportsOnly = useCallback(async (signal?: AbortSignal) => {
    const rep = await api<ReportsResponse>('/api/reports', undefined, signal ? { signal } : {});
    if (signal?.aborted) return;
    reportsLoadedRef.current = true;
    dispatch({ type: 'patch', patch: { reports: rep } });
    return rep;
  }, []);

  const fetchReports = useCallback(
    async (signal?: AbortSignal) => {
      const [, data] = await Promise.all([
        fetchReportsOnly(signal),
        api<Pick<UsageResponse, 'calendar'>>('/api/usage?period=7d&sections=calendar', undefined, signal ? { signal } : {}),
      ]);
      if (!signal?.aborted) dispatch({ type: 'patch', patch: { reportCalendar: data } });
    },
    [fetchReportsOnly]
  );

  const loadCurrentView = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    dispatch({ type: 'patch', patch: { error: '' } });
    try {
      if (view === 'overview') await fetchOverview(ac.signal);
      else if (view === 'quota') {
        void fetchProviderStatus(ac.signal);
        await fetchLimits(ac.signal, true);
      } else if (view === 'status') {
        void fetchProviderStatus(ac.signal);
        await fetchLimits(ac.signal, false);
      } else if (view === 'usage') {
        await Promise.all([
          fetchUsage(ac.signal),
          limitsLoadedRef.current ? Promise.resolve() : fetchLimits(ac.signal, false),
          reportsLoadedRef.current ? Promise.resolve() : fetchReportsOnly(ac.signal),
        ]);
      } else if (view === 'reports') {
        await Promise.all([fetchReports(ac.signal), fetchLimits(ac.signal, false)]);
      }
      if (!ac.signal.aborted) {
        lastLoadedAtRef.current = Date.now();
        dispatch({ type: 'incLoads' });
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        dispatch({ type: 'patch', patch: { error: String((e as Error)?.message || e) } });
      }
    }
  }, [view, fetchOverview, fetchLimits, fetchProviderStatus, fetchUsage, fetchReportsOnly, fetchReports]);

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
      if (document.visibilityState === 'visible' && lastLoadedAtRef.current && Date.now() - lastLoadedAtRef.current >= ms) {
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
        reportsLoadedRef.current = false;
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
        const message = Number.isSafeInteger(requestId) && requestId > 0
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
  const visible = view === 'usage' && state.usagePath !== path
    ? { ...state, usage: null, usageError: '', usageLoading: true }
    : state;
  return { state: visible, loadCurrentView, handleManualRefresh, syncRefreshSeconds };
}
