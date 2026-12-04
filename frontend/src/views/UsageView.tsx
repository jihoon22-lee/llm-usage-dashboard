import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownUp,
  Calculator,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  CacheTrendChart,
  DonutChart,
  RankingBars,
  StackedBarChart,
  WeekHourHeatmap,
} from '../components/Charts';
import { api } from '../lib/api';
import {
  budgetState,
  cacheTTLText,
  compact,
  fmt,
  KIND_NAMES,
  kstToday,
  ORIGIN_LABELS,
  percent,
  priorChange,
  reasoningKnown,
  residualText,
  ROUTE_NAMES,
  SCOPE_LABELS,
  scopeText,
  serviceFull,
  shortId,
  total,
  settlementPrice,
  usd,
  when,
} from '../lib/format';
import type {
  CodexActivityResponse,
  CodexConsumptionResponse,
  ReportsResponse,
  SimulatorResponse,
  UsageResponse,
  UsageRow,
} from '../lib/types';

export type UsageSubTab = 'trend' | 'projects' | 'efficiency' | 'codex';

export interface UsageQueryState {
  period: string;
  start: string;
  end: string;
  granularity: string;
  group: string;
  scope: string;
  compare: string;
  cumulative: boolean;
}

const PERIODS = [
  { id: '1h', label: '1시간', defaultGran: 'hour' },
  { id: 'today', label: '오늘', defaultGran: 'hour' },
  { id: '7d', label: '7일', defaultGran: 'day' },
  { id: '30d', label: '30일', defaultGran: 'day' },
  { id: 'all', label: '전체', defaultGran: 'week' },
  { id: 'custom', label: '직접', defaultGran: 'day' },
];

const GROUPS = [
  { id: 'provider', label: '제작사별' },
  { id: 'route', label: '서비스별' },
  { id: 'model', label: '모델별' },
  { id: 'project', label: '프로젝트별' },
  { id: 'account', label: '계정별' },
  { id: 'effort', label: '추론 강도별' },
];

const COST_TYPE_LABELS: Record<string, string> = {
  uncached_input: '일반 입력',
  cached_input: '캐시 읽기',
  output: '출력',
  cache_creation: '캐시 생성',
};

type SortKey = 'model' | 'requests' | 'uncached_input' | 'cached_input' | 'output' | 'total' | 'est_cost' | 'per_m';
type ProjectSortKey = 'project' | 'sessions' | 'requests' | 'tokens' | 'cost';
type SessionSortKey = 'requests' | 'tokens' | 'cost' | 'last_ts';

export function UsageView({
  usage,
  reports,
  query,
  subTab,
  initialSubMonth,
  loading,
  onChangeQuery,
  onResetQuery,
  onChangeSubTab,
  onOpenSession,
  onOpenProject,
  onOpenCodexTask,
  onOpenPricingSettings,
}: {
  usage: UsageResponse | null;
  reports: ReportsResponse | null;
  query: UsageQueryState;
  subTab: UsageSubTab;
  initialSubMonth?: string;
  loading: boolean;
  onChangeQuery: (patch: Partial<UsageQueryState>) => void;
  onResetQuery: () => void;
  onChangeSubTab: (tab: UsageSubTab) => void;
  onOpenSession: (id: string) => void;
  onOpenProject: (name: string) => void;
  onOpenCodexTask: (key: string) => void;
  onOpenPricingSettings: () => void;
}) {
  const [metric, setMetric] = useState<'tokens' | 'cost' | 'requests'>('tokens');
  const [chartType, setChartType] = useState<'bar' | 'line'>('bar');
  const [compactNums, setCompactNums] = useState<boolean>(() => {
    try {
      return localStorage.getItem('llmCompactNumbers') !== '0';
    } catch {
      return true;
    }
  });
  const [hiddenLabels, setHiddenLabels] = useState<Set<string>>(new Set());
  const [sortKey, setSortKey] = useState<SortKey>('total');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Projects & Sessions search + sort (B-5)
  const [projectSearch, setProjectSearch] = useState('');
  const [projectSortKey, setProjectSortKey] = useState<ProjectSortKey>('tokens');
  const [projectSortDir, setProjectSortDir] = useState<'asc' | 'desc'>('desc');
  const [sessionSearch, setSessionSearch] = useState('');
  const [sessionSortKey, setSessionSortKey] = useState<SessionSortKey>('tokens');
  const [sessionSortDir, setSessionSortDir] = useState<'asc' | 'desc'>('desc');

  // Subscription efficiency month selector (A-2): 'current' | 'period' | 'YYYY-MM'
  const [subMonth, setSubMonth] = useState<string>(initialSubMonth || 'current');

  useEffect(() => {
    if (initialSubMonth) setSubMonth(initialSubMonth);
  }, [initialSubMonth]);

  // Simulator state
  const [simRules, setSimRules] = useState<{ from_model: string; to_model: string; ratio: number }[]>([]);
  const [simResult, setSimResult] = useState<SimulatorResponse | null>(null);
  const [simLoading, setSimLoading] = useState(false);
  const [simError, setSimError] = useState('');

  // Codex cloud & consumption state (conditional sub-tab)
  const [codexActivity, setCodexActivity] = useState<CodexActivityResponse | null>(null);
  const [codexConsumption, setCodexConsumption] = useState<CodexConsumptionResponse | null>(null);
  const [codexDays, setCodexDays] = useState<7 | 30>(7);
  const [codexPeriod, setCodexPeriod] = useState<'7d' | '30d' | 'all'>('30d');
  const [codexKind, setCodexKind] = useState('');
  const [codexState, setCodexState] = useState('');
  const [codexSearch, setCodexSearch] = useState('');
  const [codexPage, setCodexPage] = useState(1);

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
    if (subTab === 'codex' && !hasCodex) onChangeSubTab('trend');
  }, [subTab, hasCodex, onChangeSubTab]);

  useEffect(() => {
    setCodexPage(1);
  }, [codexPeriod, codexKind, codexState, codexSearch]);

  useEffect(() => {
    if (subTab !== 'codex' || !hasCodex) return;
    const ac = new AbortController();
    const actParams = new URLSearchParams({
      period: codexPeriod,
      page: String(codexPage),
    });
    if (codexKind) actParams.set('kind', codexKind);
    if (codexState) actParams.set('state', codexState);
    if (codexSearch.trim()) actParams.set('search', codexSearch.trim());

    Promise.all([
      api<CodexActivityResponse>(`/api/codex/activity?${actParams.toString()}`, undefined, {
        signal: ac.signal,
      }).catch(() => null),
      api<CodexConsumptionResponse>(`/api/codex/consumption?days=${codexDays}`, undefined, {
        signal: ac.signal,
      }).catch(() => null),
    ]).then(([act, cons]) => {
      if (ac.signal.aborted) return;
      setCodexActivity(act);
      setCodexConsumption(cons);
    });
    return () => ac.abort();
  }, [subTab, hasCodex, codexPeriod, codexKind, codexState, codexSearch, codexPage, codexDays]);

  // Aggregate Codex daily consumption across models & surfaces for easy reading
  const codexAgg = useMemo(() => {
    const days = codexConsumption?.days || [];
    const byModel = new Map<string, { model: string; speed: string; pct: number }>();
    const bySurface = new Map<string, number>();
    let totalPct = 0;
    for (const d of days) {
      for (const m of d.models || []) {
        const v = Number(m.value) || 0;
        const k = `${m.model}::${m.speed}`;
        const prev = byModel.get(k);
        byModel.set(k, { model: m.model, speed: m.speed, pct: (prev?.pct || 0) + v });
      }
      for (const s of d.surfaces || []) {
        const v = Number(s.value) || 0;
        bySurface.set(s.surface, (bySurface.get(s.surface) || 0) + v);
      }
      const dayVal = Number(d.totals?.models ?? d.totals?.surfaces ?? d.totals?.attribution ?? 0);
      if (Number.isFinite(dayVal)) totalPct += dayVal;
    }
    return {
      models: [...byModel.values()].sort((a, b) => b.pct - a.pct),
      surfaces: [...bySurface.entries()].map(([surface, pct]) => ({ surface, pct })).sort((a, b) => b.pct - a.pct),
      totalPct,
    };
  }, [codexConsumption]);

  const modelNames = useMemo(() => {
    const names = [...new Set((usage?.rows || []).map((r) => r.model).filter((m) => m && !m.startsWith('/')))];
    return names;
  }, [usage]);

  const scopeChoices = useMemo(() => {
    const opts = usage?.scope_options;
    if (!opts) return [];
    const out: { group: string; items: { value: string; label: string }[] }[] = [];
    for (const kind of ['route', 'provider', 'account', 'model', 'project']) {
      const vals = opts[kind];
      if (!vals?.length) continue;
      out.push({
        group: SCOPE_LABELS[kind] || kind,
        items: vals.slice(0, 40).map((v) => ({
          value: `${kind}:${v}`,
          label: kind === 'route' ? ROUTE_NAMES[v] || v : kind === 'account' ? serviceFull(v) : v,
        })),
      });
    }
    return out;
  }, [usage]);

  const runSimulation = async (rules = simRules) => {
    setSimLoading(true);
    setSimError('');
    try {
      const res = await api<SimulatorResponse>('/api/simulate', {
        period: query.period === 'custom' ? 'custom' : query.period,
        start: query.period === 'custom' ? query.start : null,
        end: query.period === 'custom' ? query.end : null,
        scope: query.scope || null,
        substitutions: rules,
      });
      setSimResult(res);
    } catch (e) {
      setSimError(String((e as Error)?.message || e));
    } finally {
      setSimLoading(false);
    }
  };

  useEffect(() => {
    if (subTab === 'efficiency' && usage) {
      void runSimulation(simRules);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, query.period, query.start, query.end, query.scope]);

  const toggleCompact = () => {
    const next = !compactNums;
    setCompactNums(next);
    try {
      localStorage.setItem('llmCompactNumbers', next ? '1' : '0');
    } catch {
      // ignore
    }
  };

  const toggleLabel = (label: string) => {
    setHiddenLabels((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const perMillionOf = (r: UsageRow): number | null => {
    const t = total(r);
    if (r.est_cost == null || t <= 0) return null;
    return (r.est_cost / t) * 1_000_000;
  };

  const sortedRows = useMemo(() => {
    const rows = [...(usage?.rows || [])];
    const dir = sortDir === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      if (sortKey === 'model') return a.model.localeCompare(b.model) * dir;
      if (sortKey === 'total') return (total(a) - total(b)) * dir;
      if (sortKey === 'est_cost') return ((a.est_cost ?? -1) - (b.est_cost ?? -1)) * dir;
      if (sortKey === 'per_m') return ((perMillionOf(a) ?? -1) - (perMillionOf(b) ?? -1)) * dir;
      return ((a[sortKey] || 0) - (b[sortKey] || 0)) * dir;
    });
    return rows;
  }, [usage, sortKey, sortDir]);

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const list = (usage?.projects || []).filter((p) =>
      !q ? true : residualText(p.project).toLowerCase().includes(q)
    );
    const dir = projectSortDir === 'desc' ? -1 : 1;
    return [...list].sort((a, b) => {
      if (projectSortKey === 'project') return a.project.localeCompare(b.project) * dir;
      if (projectSortKey === 'tokens') return (total(a) - total(b)) * dir;
      if (projectSortKey === 'cost') return ((a.cost ?? -1) - (b.cost ?? -1)) * dir;
      return ((a[projectSortKey] || 0) - (b[projectSortKey] || 0)) * dir;
    });
  }, [usage, projectSearch, projectSortKey, projectSortDir]);

  const filteredSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    const list = (usage?.sessions || []).filter((s) => {
      if (!q) return true;
      return (
        s.session.toLowerCase().includes(q) ||
        (s.project || '').toLowerCase().includes(q) ||
        (ROUTE_NAMES[s.route] || s.route).toLowerCase().includes(q)
      );
    });
    const dir = sessionSortDir === 'desc' ? -1 : 1;
    return [...list].sort((a, b) => {
      if (sessionSortKey === 'tokens') return (total(a) - total(b)) * dir;
      if (sessionSortKey === 'cost') return ((a.cost ?? -1) - (b.cost ?? -1)) * dir;
      return ((a[sessionSortKey] || 0) - (b[sessionSortKey] || 0)) * dir;
    });
  }, [usage, sessionSearch, sessionSortKey, sessionSortDir]);

  const hasNonDefaultFilters =
    query.period !== '7d' ||
    query.granularity !== 'day' ||
    query.group !== 'provider' ||
    Boolean(query.scope) ||
    Boolean(query.compare) ||
    query.cumulative;

  const handleProjectSort = (key: ProjectSortKey) => {
    if (projectSortKey === key) setProjectSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setProjectSortKey(key);
      setProjectSortDir('desc');
    }
  };

  const handleSessionSort = (key: SessionSortKey) => {
    if (sessionSortKey === key) setSessionSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setSessionSortKey(key);
      setSessionSortDir('desc');
    }
  };

  const exportCsv = () => {
    if (!usage) return;
    const header = ['제작사', '서비스', '모델', '요청수', '일반입력', '캐시읽기', '출력', '캐시생성', '합계', '비용(USD)', '1M당비용(USD)'];
    const lines = [
      header.join(','),
      ...sortedRows.map((r) => {
        const pm = perMillionOf(r);
        return [
          r.provider,
          r.route,
          residualText(r.model),
          r.requests,
          r.uncached_input,
          r.cached_input,
          r.output,
          r.cache_creation,
          total(r),
          r.est_cost ?? '',
          pm != null ? pm.toFixed(2) : '',
        ]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(',');
      }),
    ];
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `llm-usage-${query.period}-${kstToday()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const numText = (v: number | null | undefined) => (compactNums ? compact(v) : fmt(v));
  const denom = usage ? total(usage.totals) : 0;

  const costByType = usage?.cost?.by_type
    ? Object.entries(usage.cost.by_type).filter(([, v]) => v > 0)
    : [];
  const costTypeTotal = costByType.reduce((s, [, v]) => s + v, 0);

  const originEntries = usage?.reconciliation?.origin_tokens
    ? Object.entries(usage.reconciliation.origin_tokens).filter(([, v]) => v > 0)
    : [];
  const originTotal = originEntries.reduce((s, [, v]) => s + v, 0);

  const codexTotalPages = codexActivity ? Math.max(1, Math.ceil(codexActivity.total / (codexActivity.page_size || 20))) : 1;

  return (
    <section id="view-usage" data-view="usage" className="space-y-5">
      {/* Structured 2-Row Toolbar with Reset (B-6) */}
      <div className="card p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
              {PERIODS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  data-period={p.id}
                  onClick={() =>
                    onChangeQuery({
                      period: p.id,
                      granularity: p.defaultGran,
                    })
                  }
                  className={`rounded-md px-2.5 py-1 text-[12px] font-medium cursor-pointer border-0 ${
                    query.period === p.id
                      ? 'bg-[var(--surface)] text-[var(--text)] shadow-xs'
                      : 'bg-transparent text-[var(--text-secondary)] hover:text-[var(--text)]'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {query.period === 'custom' && (
              <div className="flex items-center gap-1.5">
                <input
                  type="date"
                  value={query.start}
                  onChange={(e) => onChangeQuery({ start: e.target.value })}
                  className="input h-8 text-[12px]"
                />
                <span className="text-[var(--muted)]">~</span>
                <input
                  type="date"
                  value={query.end}
                  onChange={(e) => onChangeQuery({ end: e.target.value })}
                  className="input h-8 text-[12px]"
                />
              </div>
            )}

            <select
              id="group"
              aria-label="분류 기준"
              value={query.group}
              onChange={(e) => onChangeQuery({ group: e.target.value })}
              className="select h-8 text-[12px]"
            >
              {GROUPS.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.label}
                </option>
              ))}
            </select>

            <select
              aria-label="집계 단위"
              value={query.granularity}
              onChange={(e) => onChangeQuery({ granularity: e.target.value })}
              className="select h-8 text-[12px]"
            >
              <option value="hour">시간별</option>
              <option value="day">일별</option>
              <option value="week">주별</option>
              <option value="month">월별</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {hasNonDefaultFilters && (
              <button
                type="button"
                onClick={onResetQuery}
                className="btn btn-ghost h-8 px-2 text-[12px]"
                title="기본 조회 조건으로 초기화"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                초기화
              </button>
            )}
            <button type="button" onClick={toggleCompact} className="btn h-8 text-[12px]">
              {compactNums ? '축약 숫자' : '정확한 숫자'}
            </button>
            <button type="button" onClick={exportCsv} className="btn h-8 text-[12px]">
              <Download className="h-3.5 w-3.5" />
              CSV
            </button>
          </div>
        </div>

        {/* Secondary filter controls */}
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border)] pt-2">
          <select
            aria-label="비교 기준"
            value={query.compare}
            onChange={(e) => onChangeQuery({ compare: e.target.value })}
            className="select h-7 text-[12px]"
          >
            <option value="">비교 없음</option>
            <option value="previous">직전 기간 비교</option>
            <option value="week">7일 전 비교</option>
            <option value="month">28일 전 비교</option>
          </select>

          {scopeChoices.length > 0 && (
            <select
              aria-label="범위 필터"
              value={query.scope}
              onChange={(e) => onChangeQuery({ scope: e.target.value })}
              className="select h-7 max-w-[190px] text-[12px]"
            >
              <option value="">전체 범위</option>
              {scopeChoices.map((g) => (
                <optgroup key={g.group} label={g.group}>
                  {g.items.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() => onChangeQuery({ cumulative: !query.cumulative })}
            className={`btn h-7 px-2.5 text-[12px] ${query.cumulative ? 'btn-primary' : ''}`}
            aria-pressed={query.cumulative}
          >
            누적
          </button>

          {query.scope && (
            <span className="badge badge-accent">
              {scopeText(query.scope)}
              <button
                type="button"
                onClick={() => onChangeQuery({ scope: '' })}
                className="ml-1 cursor-pointer bg-transparent border-0 p-0 text-current"
                aria-label="필터 해제"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
        </div>
      </div>

      {/* Unpriced Models Warning Banner (P1) */}
      {usage?.unpriced_models && usage.unpriced_models.length > 0 && (
        <div className="card border-[var(--mid)]/40 bg-[var(--mid-soft)] p-3 flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--mid)]" />
            <span>
              단가 미등록 모델 <strong>{usage.unpriced_models.length}개</strong> ({usage.unpriced_models.slice(0, 4).join(', ')}
              {usage.unpriced_models.length > 4 ? ` 외 ${usage.unpriced_models.length - 4}개` : ''})는 정가 환산 비용에 포함되지 않았습니다.
            </span>
          </div>
          <button type="button" onClick={onOpenPricingSettings} className="btn h-7 px-2.5 text-[11px] shrink-0">
            단가 설정 열기
          </button>
        </div>
      )}

      {/* 4 Purposeful Sub-tabs */}
      <div
        role="tablist"
        aria-label="사용량 분석 영역"
        className="flex items-center gap-1 border-b border-[var(--border)] overflow-x-auto"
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
            className={`px-3.5 py-2 text-[13px] font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer bg-transparent ${
              subTab === tab.id
                ? 'border-[var(--accent)] text-[var(--text)]'
                : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {!usage || loading ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="card h-24 animate-pulse bg-[var(--surface-2)]" />
            ))}
          </div>
          <div className="card h-64 animate-pulse bg-[var(--surface-2)]" />
        </div>
      ) : (
        <>
          {/* SUB-TAB 1: 추이·모델 */}
          {subTab === 'trend' && (
            <div className="space-y-5">
              <div id="cards" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <article className="stat card p-4">
                  <div className="text-[12px] text-[var(--muted)]">기간 총 토큰</div>
                  <div className="mt-1 text-[22px] font-semibold tabular" title={fmt(denom)}>
                    {numText(denom)}
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--muted)]">
                    {priorChange(
                      usage.prior,
                      query.period,
                      usage.prior?.current_tokens,
                      usage.prior ? total(usage.prior) : null
                    ) || `누적 ${compact(total(usage.lifetime))}`}
                  </div>
                </article>
                <article className="stat card p-4">
                  <div className="text-[12px] text-[var(--muted)]">정가 환산 비용</div>
                  <div className="mt-1 text-[22px] font-semibold tabular">{usd(usage.cost.period)}</div>
                  <div className="mt-1 text-[11px] text-[var(--muted)]">
                    {usage.cost.coverage != null ? `단가 반영률 ${percent(usage.cost.coverage)}` : '단가 미산정'}
                  </div>
                </article>
                <article className="stat card p-4">
                  <div className="text-[12px] text-[var(--muted)]">캐시 절감 · 적중률</div>
                  <div className="mt-1 text-[22px] font-semibold tabular">{usd(usage.cost.cache_savings)}</div>
                  <div className="mt-1 text-[11px] text-[var(--muted)]">
                    적중률 {percent(usage.insights?.cache?.rate)}
                  </div>
                </article>
                <article className="stat card p-4">
                  <div className="text-[12px] text-[var(--muted)]">요청 수</div>
                  <div className="mt-1 text-[22px] font-semibold tabular">{fmt(usage.totals.requests)}</div>
                  <div className="mt-1 text-[11px] text-[var(--muted)]">
                    요청당 평균 {usage.totals.requests ? compact(Math.round(denom / usage.totals.requests)) : '—'}
                  </div>
                </article>
              </div>

              <section className="card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[14px] font-semibold">
                      사용량 추이{query.cumulative ? ' (누적)' : ''}
                    </h2>
                    {usage.compare && (
                      <span className="badge badge-neutral">비교: {usage.compare.label}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(['tokens', 'cost', 'requests'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setMetric(m)}
                        className={`btn h-7 px-2.5 text-[11px] ${metric === m ? 'btn-primary' : ''}`}
                      >
                        {m === 'tokens' ? '토큰' : m === 'cost' ? '비용' : '요청'}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setChartType((c) => (c === 'bar' ? 'line' : 'bar'))}
                      className="btn h-7 px-2.5 text-[11px]"
                    >
                      {chartType === 'bar' ? '막대' : '선'}
                    </button>
                  </div>
                </div>
                <StackedBarChart
                  series={usage.series}
                  compareSeries={usage.compare?.series || null}
                  compareLabel={usage.compare?.label}
                  labels={usage.labels}
                  group={query.group}
                  granularity={usage.granularity}
                  metric={metric}
                  chartType={chartType}
                  hiddenLabels={hiddenLabels}
                  onToggleLabel={toggleLabel}
                  onSelectTime={
                    usage.granularity !== 'hour'
                      ? (iso) => {
                          const day = iso.slice(0, 10);
                          if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
                            onChangeQuery({ period: 'custom', start: day, end: day, granularity: 'hour' });
                          }
                        }
                      : undefined
                  }
                />
              </section>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <section className="card p-4 space-y-3">
                  <h2 className="text-[14px] font-semibold">토큰 구성</h2>
                  <DonutChart totals={usage.totals} />
                </section>
                <section className="card p-4 space-y-3">
                  <h2 className="text-[14px] font-semibold">상위 모델 순위</h2>
                  <RankingBars
                    items={sortedRows.slice(0, 8).map((r) => ({
                      key: `${r.route}:${r.model}`,
                      label: `${residualText(r.model)}`,
                      value: total(r),
                      sub: usd(r.est_cost),
                    }))}
                    onSelect={(k) => {
                      const model = k.split(':').slice(1).join(':');
                      if (!model.startsWith('/')) onChangeQuery({ scope: `model:${model}` });
                    }}
                  />
                </section>
              </div>

              {/* Cost Breakdown & Data Origin Breakdown (P1) */}
              {(costByType.length > 0 || originEntries.length > 0) && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {costByType.length > 0 && (
                    <section className="card p-4 space-y-3">
                      <h2 className="text-[14px] font-semibold">정가 환산 비용 구성</h2>
                      <div className="space-y-2 text-[12px]">
                        {costByType.map(([k, v]) => {
                          const share = costTypeTotal > 0 ? (v / costTypeTotal) * 100 : 0;
                          return (
                            <div key={k} className="space-y-1">
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-secondary)]">{COST_TYPE_LABELS[k] || k}</span>
                                <span className="tabular font-medium">
                                  {usd(v)} <span className="text-[var(--muted)]">({percent(share)})</span>
                                </span>
                              </div>
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
                                <div
                                  className="h-full rounded-full bg-[var(--accent)]"
                                  style={{ width: `${Math.max(2, Math.min(100, share))}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {originEntries.length > 0 && (
                    <section className="card p-4 space-y-3">
                      <h2 className="text-[14px] font-semibold">수집 출처별 토큰 분할</h2>
                      <div className="space-y-2 text-[12px]">
                        {originEntries.map(([k, v]) => {
                          const share = originTotal > 0 ? (v / originTotal) * 100 : 0;
                          return (
                            <div key={k} className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-1.5 last:border-b-0 last:pb-0">
                              <span className="text-[var(--text-secondary)]">{ORIGIN_LABELS[k] || k}</span>
                              <span className="tabular font-medium">
                                {numText(v)} <span className="text-[var(--muted)]">({percent(share)})</span>
                              </span>
                            </div>
                          );
                        })}
                      </div>
                      {usage.account_gap && usage.account_gap.total_gap > 0 && (
                        <p className="text-[11px] text-[var(--muted)]">
                          {ROUTE_NAMES[usage.account_gap.route] || usage.account_gap.route} 계정 합계와 로컬 기록 차이:{' '}
                          <strong className="text-[var(--text)] tabular">{compact(usage.account_gap.total_gap)}</strong> 토큰 ({usage.account_gap.days.length}일)
                        </p>
                      )}
                    </section>
                  )}
                </div>
              )}

              <section className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-[14px] font-semibold">모델별 사용량 상세</h2>
                  <span className="text-[11px] text-[var(--muted)]">{sortedRows.length}개 항목</span>
                </div>
                <div className="table-wrap">
                  <table className="data-table table-sticky">
                    <thead>
                      <tr>
                        <th>
                          <button
                            type="button"
                            onClick={() => handleSort('model')}
                            className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                          >
                            서비스 / 모델 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">
                          <button
                            type="button"
                            onClick={() => handleSort('requests')}
                            className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                          >
                            요청
                          </button>
                        </th>
                        <th className="num">일반 입력</th>
                        <th className="num">캐시 읽기</th>
                        <th className="num">출력</th>
                        <th className="num">캐시 생성</th>
                        <th className="num">추론</th>
                        <th className="num">
                          <button
                            type="button"
                            onClick={() => handleSort('total')}
                            className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                          >
                            합계 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">비중</th>
                        <th className="num">
                          <button
                            type="button"
                            onClick={() => handleSort('est_cost')}
                            className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                          >
                            비용 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">
                          <button
                            type="button"
                            onClick={() => handleSort('per_m')}
                            className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                          >
                            1M당 비용
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody id="rows">
                      {sortedRows.map((row: UsageRow) => {
                        const rowTotal = total(row);
                        const unclass = Boolean(row.unclassified_tokens && !row.recorded_tokens);
                        const ttlNote = cacheTTLText(row);
                        const perM = perMillionOf(row);
                        return (
                          <tr key={`${row.provider}:${row.route}:${row.model}`}>
                            <td>
                              <div className="font-medium text-[var(--text)]">{residualText(row.model)}</div>
                              <div className="text-[11px] text-[var(--muted)]">
                                {ROUTE_NAMES[row.route] || row.route}
                                {row.advisor_calls ? ` · Advisor ${fmt(row.advisor_calls)}회` : ''}
                              </div>
                            </td>
                            <td className="num">{fmt(row.requests)}</td>
                            <td className="num" title={fmt(row.uncached_input)}>
                              {unclass ? '미제공' : numText(row.uncached_input)}
                            </td>
                            <td className="num" title={fmt(row.cached_input)}>
                              {unclass ? '미제공' : numText(row.cached_input)}
                            </td>
                            <td className="num" title={fmt(row.output)}>
                              {unclass ? '미제공' : numText(row.output)}
                            </td>
                            <td className="num" title={fmt(row.cache_creation)}>
                              <div>{unclass ? '미제공' : numText(row.cache_creation)}</div>
                              {ttlNote && <div className="text-[10px] text-[var(--muted)]">{ttlNote}</div>}
                            </td>
                            <td className="num">{reasoningKnown(row) ? numText(row.reasoning) : '미제공'}</td>
                            <td className="num font-semibold" title={fmt(rowTotal)}>
                              {numText(rowTotal)}
                            </td>
                            <td className="num text-[var(--muted)]">
                              {denom ? percent((rowTotal / denom) * 100) : '—'}
                            </td>
                            <td className="num">{usd(row.est_cost)}</td>
                            <td className="num text-[var(--muted)]">{perM != null ? usd(perM) : '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {/* SUB-TAB 2: 프로젝트·세션 (with search & sort) */}
          {subTab === 'projects' && (
            <div className="space-y-5">
              <section className="card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-[14px] font-semibold">프로젝트별 사용량 및 월 예산</h2>
                    <span className="text-[11px] text-[var(--muted)]">
                      {filteredProjects.length} / {(usage.projects || []).length}개 프로젝트 · 클릭 시 상세 분석
                    </span>
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--muted)]" />
                    <input
                      value={projectSearch}
                      onChange={(e) => setProjectSearch(e.target.value)}
                      placeholder="프로젝트 검색…"
                      aria-label="프로젝트 검색"
                      className="input h-8 w-48 pl-8 text-[12px]"
                    />
                  </div>
                </div>
                <div className="table-wrap">
                  <table className="data-table table-sticky">
                    <thead>
                      <tr>
                        <th>
                          <button type="button" onClick={() => handleProjectSort('project')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            프로젝트 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleProjectSort('sessions')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            세션
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleProjectSort('requests')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            요청
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleProjectSort('tokens')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            토큰 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleProjectSort('cost')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            비용 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th>월 예산 진행률</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredProjects.map((p) => {
                        const budget = usage.project_budgets?.[p.project];
                        const monthUsage = usage.project_month?.projects?.[p.project];
                        const bState = budget ? budgetState(monthUsage, budget) : null;
                        return (
                          <tr key={p.project}>
                            <td>
                              <button
                                type="button"
                                onClick={() => onOpenProject(p.project)}
                                className="font-medium text-[var(--text)] hover:text-[var(--accent)] cursor-pointer bg-transparent border-0 p-0 text-left"
                              >
                                {residualText(p.project)}
                              </button>
                            </td>
                            <td className="num">{fmt(p.sessions)}</td>
                            <td className="num">{fmt(p.requests)}</td>
                            <td className="num font-medium">{numText(total(p))}</td>
                            <td className="num">{usd(p.cost)}</td>
                            <td>
                              {bState ? (
                                <span className={`badge badge-${bState.level}`}>{bState.text}</span>
                              ) : (
                                <span className="text-[11px] text-[var(--muted)]">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-[14px] font-semibold">상위 세션 (심층 분석)</h2>
                    <span className="text-[11px] text-[var(--muted)]">
                      표시 {filteredSessions.slice(0, 50).length} / 전체 {fmt(usage.sessions_total)}개 · 클릭 시 호출 트리·캐시 분석
                    </span>
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--muted)]" />
                    <input
                      value={sessionSearch}
                      onChange={(e) => setSessionSearch(e.target.value)}
                      placeholder="세션 ID · 프로젝트 검색…"
                      aria-label="세션 검색"
                      className="input h-8 w-52 pl-8 text-[12px]"
                    />
                  </div>
                </div>
                <div className="table-wrap">
                  <table className="data-table table-sticky">
                    <thead>
                      <tr>
                        <th>세션 ID</th>
                        <th>서비스 / 프로젝트</th>
                        <th>역할</th>
                        <th className="num">
                          <button type="button" onClick={() => handleSessionSort('requests')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            요청
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleSessionSort('tokens')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            토큰 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleSessionSort('cost')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            비용 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleSessionSort('last_ts')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            최근 시각 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredSessions.slice(0, 50).map((s) => (
                        <tr key={s.session}>
                          <td>
                            <button
                              type="button"
                              onClick={() => onOpenSession(s.session)}
                              className="mono text-[12px] text-[var(--accent)] hover:underline cursor-pointer bg-transparent border-0 p-0"
                            >
                              {shortId(s.session)}
                            </button>
                          </td>
                          <td>
                            <div className="text-[12px] font-medium">{ROUTE_NAMES[s.route] || s.route}</div>
                            <div className="text-[11px] text-[var(--muted)]">{s.project || '미분류'}</div>
                          </td>
                          <td>
                            <span className="badge badge-neutral">
                              {KIND_NAMES[s.kind || 'main'] || s.kind || '메인'}
                            </span>
                          </td>
                          <td className="num">{fmt(s.requests)}</td>
                          <td className="num font-medium">{numText(total(s))}</td>
                          <td className="num">{usd(s.cost)}</td>
                          <td className="num text-[var(--muted)]">{when(s.last_ts)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {/* SUB-TAB 3: 효율·패턴·시뮬레이터 */}
          {subTab === 'efficiency' && (
            <div className="space-y-5">
              {/* Cost & Subscription What-if Simulator */}
              <section id="simulator-panel" className="card p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Calculator className="h-4 w-4 text-[var(--accent)]" />
                    <div>
                      <h2 className="text-[14px] font-semibold">비용 · 구독 시뮬레이터 (모델 A→B 부분 대체 & 종량제 비교)</h2>
                      <p className="text-[11px] text-[var(--muted)]">
                        선택 기간의 실제 토큰 기록을 기준으로 모델 대체 시 예상 절감액과 월 구독료 대비 API 종량제 손익을 비교합니다.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const src = modelNames[0] || 'claude-opus-4-6';
                        const dst = modelNames[1] || 'claude-sonnet-4-6';
                        const next = [...simRules, { from_model: src, to_model: dst, ratio: 0.5 }];
                        setSimRules(next);
                        void runSimulation(next);
                      }}
                      className="btn h-8 text-[12px]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      대체 규칙 추가
                    </button>
                    <button
                      type="button"
                      disabled={simLoading}
                      onClick={() => void runSimulation(simRules)}
                      className="btn btn-primary h-8 text-[12px]"
                    >
                      {simLoading ? '계산 중…' : '시뮬레이션 실행'}
                    </button>
                  </div>
                </div>

                {simRules.length > 0 && (
                  <div className="space-y-2">
                    {simRules.map((rule, idx) => (
                      <div key={idx} className="card-subtle p-3 flex flex-wrap items-center gap-2.5 text-[12px]">
                        <select
                          aria-label="원본 모델"
                          value={rule.from_model}
                          onChange={(e) => {
                            const next = simRules.map((r, i) => (i === idx ? { ...r, from_model: e.target.value } : r));
                            setSimRules(next);
                          }}
                          className="select h-8 text-[12px]"
                        >
                          {modelNames.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                        <span className="text-[var(--muted)]">→</span>
                        <input
                          aria-label="대체 대상 모델"
                          list="sim-model-options"
                          value={rule.to_model}
                          onChange={(e) => {
                            const next = simRules.map((r, i) => (i === idx ? { ...r, to_model: e.target.value } : r));
                            setSimRules(next);
                          }}
                          className="input h-8 w-44 text-[12px]"
                        />
                        <label className="flex items-center gap-2">
                          <span className="text-[var(--muted)]">대체 비율</span>
                          <input
                            type="range"
                            min={10}
                            max={100}
                            step={5}
                            value={Math.round(rule.ratio * 100)}
                            onChange={(e) => {
                              const next = simRules.map((r, i) =>
                                i === idx ? { ...r, ratio: Number(e.target.value) / 100 } : r
                              );
                              setSimRules(next);
                            }}
                          />
                          <span className="w-10 text-right font-semibold tabular">{Math.round(rule.ratio * 100)}%</span>
                        </label>
                        <button
                          type="button"
                          onClick={() => {
                            const next = simRules.filter((_, i) => i !== idx);
                            setSimRules(next);
                            void runSimulation(next);
                          }}
                          className="btn btn-ghost h-7 w-7 p-0 text-[var(--low)] ml-auto"
                          aria-label="규칙 삭제"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                    <datalist id="sim-model-options">
                      {modelNames.map((m) => (
                        <option key={m} value={m} />
                      ))}
                      <option value="claude-sonnet-4-6" />
                      <option value="claude-haiku-4-5" />
                      <option value="gpt-5-mini" />
                    </datalist>
                  </div>
                )}

                {simResult?.coverage != null && simResult.coverage < 100 && (
                  <p className="text-[12px] text-[var(--muted)]">원본 단가 반영률 {percent(simResult.coverage)}</p>
                )}
                {!!simResult?.unpriced_targets.length && (
                  <p role="status" className="text-[12px] text-[var(--muted)]">
                    대체 단가 미제공 · {simResult.unpriced_targets.join(', ')} · 전체 토큰의 {percent(simResult.unpriced_target_percent)}.
                    대체 후 비용과 구독 비교를 보류합니다.
                  </p>
                )}
                {simError && <p className="text-[12px] text-[var(--low)]">{simError}</p>}

                {simResult && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="card-subtle p-3">
                      <div className="text-[11px] text-[var(--muted)]">현재 월 환산 API 비용</div>
                      <div className="mt-1 text-[18px] font-semibold tabular">{usd(simResult.baseline_api_monthly)}</div>
                      <div className="text-[11px] text-[var(--muted)]">기간 {usd(simResult.baseline_api_period)}</div>
                    </div>
                    <div className="card-subtle p-3">
                      <div className="text-[11px] text-[var(--muted)]">대체 후 월 환산 API 비용</div>
                      <div className="mt-1 text-[18px] font-semibold tabular text-[var(--accent)]">
                        {usd(simResult.simulated_api_monthly)}
                      </div>
                      <div className="text-[11px] text-[var(--muted)]">
                        월 절감 {usd(simResult.savings_monthly)} ({percent(simResult.savings_pct)})
                      </div>
                    </div>
                    <div className="card-subtle p-3">
                      <div className="text-[11px] text-[var(--muted)]">활성 월 구독료 합계</div>
                      <div className="mt-1 text-[18px] font-semibold tabular">{usd(simResult.subscription_monthly)}</div>
                      <div className="text-[11px] text-[var(--muted)]">
                        구독 vs 종량제{' '}
                        {simResult.simulated_vs_subscription.verdict === 'subscription_cheaper'
                          ? '구독 유리'
                          : simResult.simulated_vs_subscription.verdict === 'api_cheaper'
                            ? 'API 종량제 유리'
                            : '비교 데이터 부족'}
                      </div>
                    </div>
                    <div className="card-subtle p-3">
                      <div className="text-[11px] text-[var(--muted)]">대체 후 구독 효율 배수</div>
                      <div className="mt-1 text-[18px] font-semibold tabular">
                        {simResult.simulated_vs_subscription.ratio != null
                          ? `${simResult.simulated_vs_subscription.ratio.toFixed(2)}×`
                          : '—'}
                      </div>
                      <div className="text-[11px] text-[var(--muted)]">
                        월 차액 {usd(simResult.simulated_vs_subscription.delta_monthly)}
                      </div>
                    </div>
                  </div>
                )}

                {simResult && simResult.by_route.length > 0 && (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>서비스</th>
                          <th className="num">월 구독료</th>
                          <th className="num">현재 월 API</th>
                          <th className="num">대체 후 월 API</th>
                          <th className="num">토큰</th>
                        </tr>
                      </thead>
                      <tbody>
                        {simResult.by_route.map((r) => (
                          <tr key={r.route}>
                            <td className="font-medium">{serviceFull(r.route)}</td>
                            <td className="num">{usd(r.subscription_monthly)}</td>
                            <td className="num">{usd(r.baseline_api_monthly)}</td>
                            <td className="num text-[var(--accent)] font-medium">{usd(r.simulated_api_monthly)}</td>
                            <td className="num text-[var(--muted)]">{compact(r.tokens)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Cache Trend Chart & Period Comparison Contributions (P1) */}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <section className="card p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-[14px] font-semibold">캐시 적중률 추이</h2>
                    <span className="text-[12px] font-semibold tabular text-[var(--accent)]">
                      평균 {percent(usage.insights?.cache?.rate)}
                    </span>
                  </div>
                  <CacheTrendChart series={usage.insights?.cache?.series || []} />
                </section>

                <section className="card p-4 space-y-3">
                  <h2 className="text-[14px] font-semibold">전기 대비 증감 기여 모델</h2>
                  {(usage.insights?.comparison?.contributions || []).length === 0 ? (
                    <p className="text-[12px] text-[var(--muted)]">
                      {usage.insights?.comparison?.reason || '비교할 전기 기록이 충분하지 않습니다.'}
                    </p>
                  ) : (
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>모델</th>
                            <th className="num">전기</th>
                            <th className="num">당기</th>
                            <th className="num">증감</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(usage.insights?.comparison?.contributions || []).slice(0, 8).map((c, idx) => (
                            <tr key={`${c.route}-${c.model}-${idx}`}>
                              <td className="font-medium">{c.model}</td>
                              <td className="num text-[var(--muted)]">{compact(c.previous)}</td>
                              <td className="num">{compact(c.current)}</td>
                              <td className={`num font-medium ${c.delta > 0 ? 'text-[var(--low)]' : 'text-[var(--ok)]'}`}>
                                {c.delta > 0 ? '+' : ''}
                                {compact(c.delta)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>

              {/* Heatmap */}
              <section className="card p-4 space-y-3">
                <h2 className="text-[14px] font-semibold">요일 · 시간대별 사용 패턴 (KST)</h2>
                <WeekHourHeatmap cells={usage.heatmap || []} />
              </section>

              {/* Reasoning Effort & Subscriptions */}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <section className="card p-4 space-y-3">
                  <h2 className="text-[14px] font-semibold">추론 강도별 토큰 · 비용</h2>
                  {(usage.efforts || []).length === 0 ? (
                    <p className="text-[12px] text-[var(--muted)]">기록된 추론 강도 데이터가 없습니다.</p>
                  ) : (
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>모델</th>
                            <th>강도</th>
                            <th className="num">요청</th>
                            <th className="num">토큰</th>
                            <th className="num">비용</th>
                          </tr>
                        </thead>
                        <tbody>
                          {usage.efforts.slice(0, 12).map((e, idx) => (
                            <tr key={idx}>
                              <td className="font-medium">{e.model}</td>
                              <td>
                                <span className="badge badge-neutral">{e.effort || '미기록'}</span>
                              </td>
                              <td className="num">{fmt(e.requests)}</td>
                              <td className="num">{compact(e.tokens)}</td>
                              <td className="num">{usd(e.cost)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <section className="card p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-[14px] font-semibold">구독료 대비 정가 환산 가치</h2>
                    <select
                      aria-label="구독 효율 기준 월 선택"
                      value={subMonth}
                      onChange={(e) => setSubMonth(e.target.value)}
                      className="select h-7 text-[12px]"
                    >
                      {reports?.current_month && (
                        <option value="current">
                          이번 달 ({reports.current_month.month} · {reports.current_month.days_elapsed}/{reports.current_month.days_in_month}일)
                        </option>
                      )}
                      <option value="period">선택 기간 (월 환산)</option>
                      {(reports?.months || []).map((m) => (
                        <option key={m.month} value={m.month}>
                          {m.month}{m.partial ? ' (부분 집계)' : ' (정산 완료)'}
                        </option>
                      ))}
                    </select>
                  </div>

                  {(() => {
                    const effectiveChoice =
                      subMonth === 'current' && !reports?.current_month ? 'period' : subMonth;
                    if (effectiveChoice === 'period') {
                      if ((usage.subscriptions || []).length === 0) {
                        return <p className="text-[12px] text-[var(--muted)]">설정된 구독료가 없습니다.</p>;
                      }
                      return (
                        <div className="table-wrap">
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>서비스</th>
                                <th className="num">월 구독료</th>
                                <th className="num">월 환산 가치</th>
                                <th className="num">배수</th>
                              </tr>
                            </thead>
                            <tbody>
                              {usage.subscriptions.map((s) => {
                                const ratio =
                                  s.monthly_equiv != null && s.effective_usd
                                    ? s.monthly_equiv / s.effective_usd
                                    : null;
                                return (
                                  <tr key={s.route}>
                                    <td className="font-medium">{serviceFull(s.route)}</td>
                                    <td className="num">{usd(s.effective_usd ?? s.monthly_usd)}</td>
                                    <td className="num">{usd(s.monthly_equiv)}</td>
                                    <td className="num">
                                      {ratio != null ? (
                                        <span className={`badge ${ratio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                                          {ratio.toFixed(2)}×
                                        </span>
                                      ) : (
                                        '—'
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      );
                    }

                    const selectedMonth =
                      effectiveChoice === 'current'
                        ? reports?.current_month
                        : (reports?.months || []).find((m) => m.month === effectiveChoice);
                    const subs = selectedMonth?.subscriptions || [];
                    if (!selectedMonth || subs.length === 0) {
                      return <p className="text-[12px] text-[var(--muted)]">해당 월의 구독 정산 기록이 없습니다.</p>;
                    }
                    const totalPrice = settlementPrice(subs);
                    const pricedSubs = subs.filter((s) => s.value != null);
                    const totalValue = pricedSubs.length
                      ? pricedSubs.reduce((acc, s) => acc + (s.value || 0), 0)
                      : null;
                    const totalRatio = totalValue != null && totalPrice != null && totalPrice > 0 ? totalValue / totalPrice : null;

                    return (
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-[12px] tabular">
                          <span className="text-[var(--text-secondary)]">
                            {effectiveChoice === 'current' ? '이번 달 누적 정가' : `${selectedMonth.month} 정가 환산`}{' '}
                            <strong className="text-[var(--text)]">{usd(totalValue)}</strong> / 구독료{' '}
                            <strong className="text-[var(--text)]">{usd(totalPrice)}</strong>
                          </span>
                          {totalRatio != null && (
                            <span className={`badge ${totalRatio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                              합계 {totalRatio.toFixed(2)}×
                            </span>
                          )}
                        </div>
                        <div className="table-wrap">
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>서비스</th>
                                <th className="num">월 구독료</th>
                                <th className="num">정가 환산</th>
                                <th className="num">배수</th>
                              </tr>
                            </thead>
                            <tbody>
                              {subs.map((s) => (
                                <tr key={s.route}>
                                  <td>
                                    <div className="font-medium">{s.label || serviceFull(s.route)}</div>
                                    {s.price_segments && s.price_segments.length > 1 && (
                                      <div className="text-[10px] text-[var(--muted)]">
                                        요금 변경 반영 ({s.price_segments.length}구간)
                                      </div>
                                    )}
                                  </td>
                                  <td className="num">{usd(s.monthly_usd)}</td>
                                  <td className="num">{usd(s.value)}</td>
                                  <td className="num">
                                    {s.ratio != null ? (
                                      <span className={`badge ${s.ratio >= 1 ? 'badge-ok' : 'badge-mid'}`}>
                                        {s.ratio.toFixed(2)}×
                                      </span>
                                    ) : (
                                      '—'
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })()}
                </section>
              </div>
            </div>
          )}

          {/* SUB-TAB 4: Conditional Codex 클라우드·소비 (P0 schema fix!) */}
          {subTab === 'codex' && hasCodex && (
            <div className="space-y-5">
              {/* Codex Daily Consumption */}
              <section className="card p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-[14px] font-semibold">Codex 한도 소비 분석</h2>
                    {codexConsumption && (
                      <p className="text-[11px] text-[var(--muted)]">
                        {codexConsumption.start} ~ {codexConsumption.end} (제공사 날짜 기준 · 단위 %)
                        {codexConsumption.missing_days > 0 ? ` · 미수집 ${codexConsumption.missing_days}일` : ''}
                        {codexConsumption.plan?.approximate ? ' · 추정치 포함' : ''}
                      </p>
                    )}
                  </div>
                  <div className="flex gap-1.5">
                    {([7, 30] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setCodexDays(d)}
                        className={`btn h-7 px-2.5 text-[11px] ${codexDays === d ? 'btn-primary' : ''}`}
                      >
                        최근 {d}일
                      </button>
                    ))}
                  </div>
                </div>

                {codexConsumption && codexConsumption.days.length > 0 ? (
                  <>
                    {/* Model & Surface Aggregates */}
                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                      <div className="card-subtle p-3 space-y-2">
                        <div className="flex items-center justify-between text-[12px] font-semibold">
                          <span>모델 · 속도별 누적 소비</span>
                          <span className="tabular text-[var(--accent)]">합계 {codexAgg.totalPct.toFixed(1)}%</span>
                        </div>
                        <div className="table-wrap">
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>모델</th>
                                <th>속도</th>
                                <th className="num">소비 (%)</th>
                              </tr>
                            </thead>
                            <tbody>
                              {codexAgg.models.map((m, idx) => (
                                <tr key={`${m.model}-${m.speed}-${idx}`}>
                                  <td className="font-medium">{m.model}</td>
                                  <td><span className="badge badge-neutral">{m.speed}</span></td>
                                  <td className="num font-medium">{m.pct.toFixed(1)}%</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>

                      <div className="card-subtle p-3 space-y-2">
                        <div className="text-[12px] font-semibold">표면(Surface)별 누적 소비</div>
                        {codexAgg.surfaces.length === 0 ? (
                          <p className="text-[12px] text-[var(--muted)]">표면별 세부 기록이 없습니다.</p>
                        ) : (
                          <div className="table-wrap">
                            <table className="data-table">
                              <thead>
                                <tr>
                                  <th>표면</th>
                                  <th className="num">소비 (%)</th>
                                </tr>
                              </thead>
                              <tbody>
                                {codexAgg.surfaces.map((s) => (
                                  <tr key={s.surface}>
                                    <td className="font-medium">{s.surface}</td>
                                    <td className="num font-medium">{s.pct.toFixed(1)}%</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Daily Breakdown Table */}
                    <details className="border-t border-[var(--border)] pt-2.5">
                      <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--text-secondary)]">
                        일자별 소비 내역 ({codexConsumption.days.length}일)
                      </summary>
                      <div className="mt-2 table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>날짜</th>
                              <th className="num">모델 합계</th>
                              <th className="num">표면 합계</th>
                              <th>주요 모델</th>
                              <th>비고</th>
                            </tr>
                          </thead>
                          <tbody>
                            {[...codexConsumption.days].reverse().map((d) => (
                              <tr key={d.day}>
                                <td className="tabular font-medium">{d.day}</td>
                                <td className="num">{d.totals?.models != null ? `${Number(d.totals.models).toFixed(1)}%` : '—'}</td>
                                <td className="num">{d.totals?.surfaces != null ? `${Number(d.totals.surfaces).toFixed(1)}%` : '—'}</td>
                                <td className="text-[12px] text-[var(--text-secondary)]">
                                  {(d.models || []).slice(0, 3).map((m) => `${m.model} (${Number(m.value).toFixed(1)}%)`).join(', ') || '—'}
                                </td>
                                <td>
                                  {d.mismatch && <span className="badge badge-mid">합계 차이</span>}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  </>
                ) : (
                  <p className="text-[12px] text-[var(--muted)]">
                    수집된 Codex 일별 소비 데이터가 없습니다.
                    {codexConsumption?.account_status === 'unavailable' ? ' (Codex 계정 연결 확인 필요)' : ''}
                  </p>
                )}
              </section>

              {/* Codex Cloud Tasks */}
              <section className="card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-[14px] font-semibold">Codex 클라우드 작업 목록</h2>
                    {codexActivity && (
                      <p className="text-[11px] text-[var(--muted)]">
                        총 {fmt(codexActivity.total)}건 · PR {fmt(codexActivity.pr_count)}개 · 클릭 시 실행·스레드 상세
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <select
                      aria-label="작업 기간"
                      value={codexPeriod}
                      onChange={(e) => setCodexPeriod(e.target.value as '7d' | '30d' | 'all')}
                      className="select h-8 text-[12px]"
                    >
                      <option value="7d">최근 7일</option>
                      <option value="30d">최근 30일</option>
                      <option value="all">전체</option>
                    </select>
                    <select
                      aria-label="작업 종류"
                      value={codexKind}
                      onChange={(e) => setCodexKind(e.target.value)}
                      className="select h-8 text-[12px]"
                    >
                      <option value="">전체 종류</option>
                      <option value="task">task</option>
                      <option value="code_review">code_review</option>
                      <option value="security_review">security_review</option>
                    </select>
                    <select
                      aria-label="작업 상태"
                      value={codexState}
                      onChange={(e) => setCodexState(e.target.value)}
                      className="select h-8 text-[12px]"
                    >
                      <option value="">전체 상태</option>
                      <option value="completed">completed</option>
                      <option value="running">running</option>
                      <option value="failed">failed</option>
                      <option value="archived">archived</option>
                    </select>
                    <input
                      value={codexSearch}
                      onChange={(e) => setCodexSearch(e.target.value)}
                      placeholder="작업 ID · PR 검색…"
                      className="input h-8 w-44 text-[12px]"
                    />
                  </div>
                </div>

                {codexActivity?.items && codexActivity.items.length > 0 ? (
                  <>
                    <div className="table-wrap">
                      <table className="data-table table-sticky">
                        <thead>
                          <tr>
                            <th>작업 ID / PR</th>
                            <th>종류</th>
                            <th>상태</th>
                            <th>모델</th>
                            <th className="num">실행</th>
                            <th>소비 추적</th>
                            <th className="num">시각</th>
                          </tr>
                        </thead>
                        <tbody>
                          {codexActivity.items.map((item) => (
                            <tr key={item.id}>
                              <td>
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => onOpenCodexTask(item.id)}
                                    className="mono text-[12px] font-medium text-[var(--accent)] hover:underline cursor-pointer bg-transparent border-0 p-0 text-left"
                                  >
                                    {shortId(item.task_id || item.id)}
                                  </button>
                                  {item.url && (
                                    <a
                                      href={item.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-[var(--muted)] hover:text-[var(--text)]"
                                      aria-label="외부 링크"
                                    >
                                      <ExternalLink className="h-3 w-3" />
                                    </a>
                                  )}
                                </div>
                                {item.prs.length > 0 && (
                                  <div className="text-[11px] text-[var(--muted)] truncate max-w-[260px]">
                                    {item.prs
                                      .map((p) => (p.repo ? `${p.repo}${p.number ? `#${p.number}` : ''}` : p.url))
                                      .join(', ')}
                                  </div>
                                )}
                              </td>
                              <td><span className="badge badge-neutral">{item.kind}</span></td>
                              <td><span className="badge badge-neutral">{item.status}</span></td>
                              <td className="text-[12px] text-[var(--text-secondary)]">
                                {item.models.length > 0 ? item.models.join(', ') : '—'}
                              </td>
                              <td className="num">{fmt(item.run_count)}</td>
                              <td><span className="badge badge-neutral">{item.consumption_status}</span></td>
                              <td className="num text-[var(--muted)]">{when(item.updated || item.created)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {codexTotalPages > 1 && (
                      <div className="flex items-center justify-between pt-1 text-[12px] text-[var(--muted)]">
                        <span className="tabular">
                          {codexPage} / {codexTotalPages} 페이지
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={codexPage <= 1}
                            onClick={() => setCodexPage((p) => Math.max(1, p - 1))}
                            className="btn h-7 px-2 text-[11px]"
                          >
                            <ChevronLeft className="h-3.5 w-3.5" />
                            이전
                          </button>
                          <button
                            type="button"
                            disabled={codexPage >= codexTotalPages}
                            onClick={() => setCodexPage((p) => Math.min(codexTotalPages, p + 1))}
                            className="btn h-7 px-2 text-[11px]"
                          >
                            다음
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="text-[12px] text-[var(--muted)]">표시할 Codex 클라우드 작업이 없습니다.</p>
                )}
              </section>
            </div>
          )}
        </>
      )}
    </section>
  );
}
