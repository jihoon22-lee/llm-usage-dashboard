import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { ViewId } from '../components/Header';
import { api, readMetaRefreshSeconds } from '../lib/api';
import { setAntigravityAccounts, setClaudeAccounts, setResidualName } from '../lib/format';
import type {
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
  const refreshCount = useRef(0);
  const limitsLoadedRef = useRef(false);
  const reportsLoadedRef = useRef(false);

  const showNotice = useCallback((text: string) => {
    dispatch({ type: 'patch', patch: { notice: text } });
    window.setTimeout(() => dispatch({ type: 'clearNoticeIf', text }), 4000);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    refreshController.current = controller;
    return () => controller.abort();
  }, []);

  const fetchLimits = useCallback(async (signal?: AbortSignal) => {
    const data = await api<LimitsResponse>('/api/limits', undefined, { signal });
    setClaudeAccounts(data.claude_accounts);
    setAntigravityAccounts(data.antigravity_accounts);
    limitsLoadedRef.current = true;
    dispatch({ type: 'patch', patch: { limits: data } });
    return data;
  }, []);

  const fetchProviderStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const col = await api<{ provider_status?: ProviderStatusPayload }>('/api/collection', undefined, { signal });
      dispatch({ type: 'patch', patch: { providerStatus: col.provider_status ?? null } });
    } catch {
      if (!signal?.aborted) dispatch({ type: 'patch', patch: { providerStatus: null } });
    }
  }, []);

  const fetchOverview = useCallback(
    async (signal?: AbortSignal) => {
      const [ov] = await Promise.all([
        api<OverviewResponse>('/api/overview', undefined, { signal }),
        fetchLimits(signal),
      ]);
      dispatch({ type: 'patch', patch: { overview: ov } });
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
    const rep = await api<ReportsResponse>('/api/reports', undefined, { signal });
    reportsLoadedRef.current = true;
    dispatch({ type: 'patch', patch: { reports: rep } });
    return rep;
  }, []);

  const fetchReports = useCallback(
    async (signal?: AbortSignal) => {
      const [, data] = await Promise.all([
        fetchReportsOnly(signal),
        api<Pick<UsageResponse, 'calendar'>>('/api/usage?period=7d&sections=insights', undefined, { signal }),
      ]);
      dispatch({ type: 'patch', patch: { reportCalendar: data } });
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
      else if (view === 'quota' || view === 'status') {
        void fetchProviderStatus(ac.signal);
        await fetchLimits(ac.signal);
      } else if (view === 'usage') {
        await Promise.all([
          fetchUsage(ac.signal),
          limitsLoadedRef.current ? Promise.resolve() : fetchLimits(ac.signal),
          reportsLoadedRef.current ? Promise.resolve() : fetchReportsOnly(ac.signal),
        ]);
      } else if (view === 'reports') {
        await Promise.all([fetchReports(ac.signal), fetchLimits(ac.signal)]);
      }
      if (!ac.signal.aborted) dispatch({ type: 'incLoads' });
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
    return () => clearInterval(id);
  }, [state.refreshSeconds]);

  const handleManualRefresh = useCallback(
    async (targets?: string[]) => {
      const { signal } = refreshController.current;
      refreshCount.current++;
      dispatch({ type: 'patch', patch: { refreshing: true, error: '' } });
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
        if (!signal.aborted) dispatch({ type: 'patch', patch: { error: String((e as Error)?.message || e) } });
      } finally {
        refreshCount.current--;
        if (!signal.aborted && refreshCount.current === 0) {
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
