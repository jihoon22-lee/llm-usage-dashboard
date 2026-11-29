import { useEffect, useMemo, useState } from 'react';
import { ArrowDownUp, Calculator, Download, Plus, Trash2, X } from 'lucide-react';
import { DonutChart, RankingBars, StackedBarChart, WeekHourHeatmap } from '../components/Charts';
import { api } from '../lib/api';
import {
  budgetState,
  cacheTTLText,
  compact,
  fmt,
  KIND_NAMES,
  kstToday,
  percent,
  priorChange,
  reasoningKnown,
  residualText,
  ROUTE_NAMES,
  scopeText,
  serviceFull,
  shortId,
  total,
  usd,
  when,
} from '../lib/format';
import type {
  CodexActivityResponse,
  CodexConsumptionResponse,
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

type SortKey = 'model' | 'requests' | 'uncached_input' | 'cached_input' | 'output' | 'total' | 'est_cost';

export function UsageView({
  usage,
  query,
  loading,
  onChangeQuery,
  onOpenSession,
  onOpenProject,
}: {
  usage: UsageResponse | null;
  query: UsageQueryState;
  loading: boolean;
  onChangeQuery: (patch: Partial<UsageQueryState>) => void;
  onOpenSession: (id: string) => void;
  onOpenProject: (name: string) => void;
}) {
  const [subTab, setSubTab] = useState<UsageSubTab>('trend');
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

  // Simulator state
  const [simRules, setSimRules] = useState<{ from_model: string; to_model: string; ratio: number }[]>([]);
  const [simResult, setSimResult] = useState<SimulatorResponse | null>(null);
  const [simLoading, setSimLoading] = useState(false);
  const [simError, setSimError] = useState('');

  // Codex cloud & consumption state (conditional sub-tab)
  const [codexActivity, setCodexActivity] = useState<CodexActivityResponse | null>(null);
  const [codexConsumption, setCodexConsumption] = useState<CodexConsumptionResponse | null>(null);
  const [codexDays, setCodexDays] = useState<7 | 30>(7);
  const [codexSearch, setCodexSearch] = useState('');

  const hasCodex = useMemo(() => {
    if (!usage) return false;
    return (
      usage.rows.some((r) => r.route === 'codex') ||
      (usage.sources || []).some((s) => s.name.startsWith('codex') && s.status !== 'ended' && s.status !== 'unavailable')
    );
  }, [usage]);

  useEffect(() => {
    if (subTab === 'codex' && !hasCodex) setSubTab('trend');
  }, [subTab, hasCodex]);

  useEffect(() => {
    if (subTab !== 'codex' || !hasCodex) return;
    const ac = new AbortController();
    Promise.all([
      api<CodexActivityResponse>(
        `/api/codex/activity?period=${encodeURIComponent(query.period === 'custom' ? '30d' : query.period)}&search=${encodeURIComponent(codexSearch)}`,
        undefined,
        { signal: ac.signal }
      ).catch(() => null),
      api<CodexConsumptionResponse>(`/api/codex/consumption?days=${codexDays}`, undefined, {
        signal: ac.signal,
      }).catch(() => null),
    ]).then(([act, cons]) => {
      if (ac.signal.aborted) return;
      setCodexActivity(act);
      setCodexConsumption(cons);
    });
    return () => ac.abort();
  }, [subTab, hasCodex, query.period, codexDays, codexSearch]);

  const modelNames = useMemo(() => {
    const names = [...new Set((usage?.rows || []).map((r) => r.model).filter((m) => m && !m.startsWith('/')))];
    return names;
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

  const sortedRows = useMemo(() => {
    const rows = [...(usage?.rows || [])];
    const dir = sortDir === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      if (sortKey === 'model') return a.model.localeCompare(b.model) * dir;
      if (sortKey === 'total') return (total(a) - total(b)) * dir;
      if (sortKey === 'est_cost') return ((a.est_cost ?? -1) - (b.est_cost ?? -1)) * dir;
      return ((a[sortKey] || 0) - (b[sortKey] || 0)) * dir;
    });
    return rows;
  }, [usage, sortKey, sortDir]);

  const exportCsv = () => {
    if (!usage) return;
    const header = ['제작사', '서비스', '모델', '요청수', '일반입력', '캐시읽기', '출력', '캐시생성', '합계', '비용(USD)'];
    const lines = [
      header.join(','),
      ...sortedRows.map((r) =>
        [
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
        ]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(',')
      ),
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

  return (
    <section id="view-usage" data-view="usage" className="space-y-5">
      {/* Compact Toolbar */}
      <div className="card p-3 flex flex-wrap items-center justify-between gap-2.5">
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
          <button type="button" onClick={toggleCompact} className="btn h-8 text-[12px]">
            {compactNums ? '축약 숫자' : '정확한 숫자'}
          </button>
          <button type="button" onClick={exportCsv} className="btn h-8 text-[12px]">
            <Download className="h-3.5 w-3.5" />
            CSV
          </button>
        </div>
      </div>

      {/* 4 Purposeful Sub-tabs */}
      <div role="tablist" aria-label="사용량 분석 영역" className="flex items-center gap-1 border-b border-[var(--border)] overflow-x-auto">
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
            onClick={() => setSubTab(tab.id)}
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
                    {priorChange(usage.prior, query.period, usage.prior?.current_tokens, usage.prior ? total(usage.prior) : null) ||
                      `누적 ${compact(total(usage.lifetime))}`}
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
                  <h2 className="text-[14px] font-semibold">사용량 추이</h2>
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
                  labels={usage.labels}
                  group={query.group}
                  granularity={usage.granularity}
                  metric={metric}
                  chartType={chartType}
                  hiddenLabels={hiddenLabels}
                  onToggleLabel={toggleLabel}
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

              <section className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-[14px] font-semibold">모델별 사용량 상세</h2>
                  <span className="text-[11px] text-[var(--muted)]">{sortedRows.length}개 항목</span>
                </div>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>
                          <button type="button" onClick={() => handleSort('model')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            서비스 / 모델 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">
                          <button type="button" onClick={() => handleSort('requests')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            요청
                          </button>
                        </th>
                        <th className="num">일반 입력</th>
                        <th className="num">캐시 읽기</th>
                        <th className="num">출력</th>
                        <th className="num">캐시 생성</th>
                        <th className="num">추론</th>
                        <th className="num">
                          <button type="button" onClick={() => handleSort('total')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            합계 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                        <th className="num">비중</th>
                        <th className="num">
                          <button type="button" onClick={() => handleSort('est_cost')} className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit">
                            비용 <ArrowDownUp className="h-3 w-3" />
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody id="rows">
                      {sortedRows.map((row: UsageRow) => {
                        const rowTotal = total(row);
                        const unclass = Boolean(row.unclassified_tokens && !row.recorded_tokens);
                        const ttlNote = cacheTTLText(row);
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
                            <td className="num" title={fmt(row.uncached_input)}>{unclass ? '미제공' : numText(row.uncached_input)}</td>
                            <td className="num" title={fmt(row.cached_input)}>{unclass ? '미제공' : numText(row.cached_input)}</td>
                            <td className="num" title={fmt(row.output)}>{unclass ? '미제공' : numText(row.output)}</td>
                            <td className="num" title={fmt(row.cache_creation)}>
                              <div>{unclass ? '미제공' : numText(row.cache_creation)}</div>
                              {ttlNote && <div className="text-[10px] text-[var(--muted)]">{ttlNote}</div>}
                            </td>
                            <td className="num">{reasoningKnown(row) ? numText(row.reasoning) : '미제공'}</td>
                            <td className="num font-semibold" title={fmt(rowTotal)}>{numText(rowTotal)}</td>
                            <td className="num text-[var(--muted)]">{denom ? percent((rowTotal / denom) * 100) : '—'}</td>
                            <td className="num">{usd(row.est_cost)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {/* SUB-TAB 2: 프로젝트·세션 */}
          {subTab === 'projects' && (
            <div className="space-y-5">
              <section className="card p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-[14px] font-semibold">프로젝트별 사용량 및 월 예산</h2>
                  <span className="text-[11px] text-[var(--muted)]">
                    {(usage.projects || []).length}개 프로젝트 · 클릭 시 상세 분석
                  </span>
                </div>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>프로젝트</th>
                        <th className="num">세션</th>
                        <th className="num">요청</th>
                        <th className="num">토큰</th>
                        <th className="num">비용</th>
                        <th>월 예산 진행률</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(usage.projects || []).map((p) => {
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
                <div className="flex items-center justify-between">
                  <h2 className="text-[14px] font-semibold">상위 세션 (심층 분석)</h2>
                  <span className="text-[11px] text-[var(--muted)]">
                    상위 {(usage.sessions || []).length} / 전체 {fmt(usage.sessions_total)}개 · 클릭 시 호출 트리·캐시 분석
                  </span>
                </div>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>세션 ID</th>
                        <th>서비스 / 프로젝트</th>
                        <th>역할</th>
                        <th className="num">요청</th>
                        <th className="num">토큰</th>
                        <th className="num">비용</th>
                        <th className="num">최근 시각</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(usage.sessions || []).slice(0, 50).map((s) => (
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
                            <span className="badge badge-neutral">{KIND_NAMES[s.kind || 'main'] || s.kind || '메인'}</span>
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
                  <h2 className="text-[14px] font-semibold">구독료 대비 정가 환산 가치</h2>
                  {(usage.subscriptions || []).length === 0 ? (
                    <p className="text-[12px] text-[var(--muted)]">설정된 구독료가 없습니다.</p>
                  ) : (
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
                  )}
                </section>
              </div>
            </div>
          )}

          {/* SUB-TAB 4: Conditional Codex 클라우드·소비 */}
          {subTab === 'codex' && hasCodex && (
            <div className="space-y-5">
              <section className="card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-[14px] font-semibold">Codex 한도 소비 분석</h2>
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
                {codexConsumption?.groups && codexConsumption.groups.length > 0 ? (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>모델 / 추론 / 속도</th>
                          <th className="num">주간 기준</th>
                          <th className="num">5시간 기준</th>
                          <th className="num">크레딧</th>
                        </tr>
                      </thead>
                      <tbody>
                        {codexConsumption.groups.map((g, idx) => (
                          <tr key={idx}>
                            <td>
                              <div className="font-medium">{g.model || '모델 미확인'}</div>
                              <div className="text-[11px] text-[var(--muted)]">
                                {g.reasoning_effort || '미제공'} · {g.speed || '미제공'}
                              </div>
                            </td>
                            <td className="num">{percent(g.weekly_limit_percent)}</td>
                            <td className="num">{percent(g.five_hour_limit_percent)}</td>
                            <td className="num">{g.balance_usage_credits != null ? fmt(g.balance_usage_credits) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="text-[12px] text-[var(--muted)]">수집된 Codex 소비 데이터가 없습니다.</p>
                )}
              </section>

              <section className="card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-[14px] font-semibold">Codex 클라우드 작업 목록</h2>
                  <input
                    value={codexSearch}
                    onChange={(e) => setCodexSearch(e.target.value)}
                    placeholder="작업 제목·저장소 검색…"
                    className="input h-8 w-56 text-[12px]"
                  />
                </div>
                {codexActivity?.items && codexActivity.items.length > 0 ? (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>작업</th>
                          <th>종류</th>
                          <th>상태</th>
                          <th className="num">크레딧</th>
                          <th className="num">시각</th>
                        </tr>
                      </thead>
                      <tbody>
                        {codexActivity.items.map((item) => (
                          <tr key={item.key}>
                            <td>
                              <div className="font-medium">{item.title || item.key}</div>
                              {item.repo && <div className="text-[11px] text-[var(--muted)]">{item.repo}</div>}
                            </td>
                            <td><span className="badge badge-neutral">{item.kind}</span></td>
                            <td><span className="badge badge-neutral">{item.state}</span></td>
                            <td className="num">{item.credits != null ? fmt(item.credits) : '—'}</td>
                            <td className="num text-[var(--muted)]">{when(item.updated_at || item.created_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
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
