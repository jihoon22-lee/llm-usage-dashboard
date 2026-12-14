import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink } from 'lucide-react';
import { api } from '../../lib/api';
import { fmt, shortId, when } from '../../lib/format';
import type { CodexActivityResponse, CodexConsumptionResponse } from '../../lib/types';

interface CodexFilterState {
  period: '7d' | '30d' | 'all';
  kind: string;
  state: string;
  search: string;
  page: number;
}

export function UsageCodexTab({
  onOpenCodexTask,
}: {
  onOpenCodexTask: (key: string) => void;
}) {
  const [codexActivity, setCodexActivity] = useState<CodexActivityResponse | null>(null);
  const [codexConsumption, setCodexConsumption] = useState<CodexConsumptionResponse | null>(null);
  const [codexDays, setCodexDays] = useState<7 | 30>(7);
  const [filters, setFilters] = useState<CodexFilterState>({
    period: '30d',
    kind: '',
    state: '',
    search: '',
    page: 1,
  });

  const patchFilters = (next: Partial<CodexFilterState>) =>
    setFilters((cur) => ({ ...cur, ...next, page: next.page ?? 1 }));

  useEffect(() => {
    const ac = new AbortController();
    const actParams = new URLSearchParams({
      period: filters.period,
      page: String(filters.page),
    });
    if (filters.kind) actParams.set('kind', filters.kind);
    if (filters.state) actParams.set('state', filters.state);
    if (filters.search.trim()) actParams.set('search', filters.search.trim());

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
  }, [filters, codexDays]);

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

  const codexTotalPages = codexActivity
    ? Math.max(1, Math.ceil(codexActivity.total / (codexActivity.page_size || 20)))
    : 1;

  return (
    <div className="space-y-5">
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
                          <td>
                            <span className="badge badge-neutral">{m.speed}</span>
                          </td>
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
                        <td>{d.mismatch && <span className="badge badge-mid">합계 차이</span>}</td>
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
              value={filters.period}
              onChange={(e) => patchFilters({ period: e.target.value as '7d' | '30d' | 'all' })}
              className="select h-8 text-[12px]"
            >
              <option value="7d">최근 7일</option>
              <option value="30d">최근 30일</option>
              <option value="all">전체</option>
            </select>
            <select
              aria-label="작업 종류"
              value={filters.kind}
              onChange={(e) => patchFilters({ kind: e.target.value })}
              className="select h-8 text-[12px]"
            >
              <option value="">전체 종류</option>
              <option value="task">task</option>
              <option value="code_review">code_review</option>
              <option value="security_review">security_review</option>
            </select>
            <select
              aria-label="작업 상태"
              value={filters.state}
              onChange={(e) => patchFilters({ state: e.target.value })}
              className="select h-8 text-[12px]"
            >
              <option value="">전체 상태</option>
              <option value="completed">completed</option>
              <option value="running">running</option>
              <option value="failed">failed</option>
              <option value="archived">archived</option>
            </select>
            <input
              value={filters.search}
              onChange={(e) => patchFilters({ search: e.target.value })}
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
                      <td>
                        <span className="badge badge-neutral">{item.kind}</span>
                      </td>
                      <td>
                        <span className="badge badge-neutral">{item.status}</span>
                      </td>
                      <td className="text-[12px] text-[var(--text-secondary)]">
                        {item.models.length > 0 ? item.models.join(', ') : '—'}
                      </td>
                      <td className="num">{fmt(item.run_count)}</td>
                      <td>
                        <span className="badge badge-neutral">{item.consumption_status}</span>
                      </td>
                      <td className="num text-[var(--muted)]">{when(item.updated || item.created)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {codexTotalPages > 1 && (
              <div className="flex items-center justify-between pt-1 text-[12px] text-[var(--muted)]">
                <span className="tabular">
                  {filters.page} / {codexTotalPages} 페이지
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={filters.page <= 1}
                    onClick={() => patchFilters({ page: Math.max(1, filters.page - 1) })}
                    className="btn h-7 px-2 text-[11px]"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    이전
                  </button>
                  <button
                    type="button"
                    disabled={filters.page >= codexTotalPages}
                    onClick={() => patchFilters({ page: Math.min(codexTotalPages, filters.page + 1) })}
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
  );
}
