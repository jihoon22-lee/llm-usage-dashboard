import { useMemo, useState } from 'react';
import { ArrowDownUp, Search } from 'lucide-react';
import { useSessionPage } from '../../hooks/useSessionPage';
import {
  budgetState,
  fmt,
  percent,
  KIND_NAMES,
  residualText,
  ROUTE_NAMES,
  shortId,
  total,
  usd,
  when,
} from '../../lib/format';
import type { DashboardUsage } from '../../lib/types';

type ProjectSortKey = 'project' | 'sessions' | 'requests' | 'tokens' | 'cost';

export function UsageProjectsTab({
  usage,
  numText,
  onOpenProject,
  onOpenSession,
}: {
  usage: DashboardUsage;
  numText: (v: number | null | undefined) => string;
  onOpenProject: (name: string) => void;
  onOpenSession: (id: string) => void;
}) {
  const [projectSearch, setProjectSearch] = useState('');
  const [projectSortKey, setProjectSortKey] = useState<ProjectSortKey>('tokens');
  const [projectSortDir, setProjectSortDir] = useState<'asc' | 'desc'>('desc');
  const sessions = useSessionPage(usage);

  const handleProjectSort = (key: ProjectSortKey) => {
    if (projectSortKey === key) setProjectSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setProjectSortKey(key);
      setProjectSortDir('desc');
    }
  };

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const list = (usage.projects || []).filter((p) => (!q ? true : residualText(p.project).toLowerCase().includes(q)));
    const dir = projectSortDir === 'desc' ? -1 : 1;
    return [...list].sort((a, b) => {
      if (projectSortKey === 'project') return a.project.localeCompare(b.project) * dir;
      if (projectSortKey === 'tokens') return (total(a) - total(b)) * dir;
      if (projectSortKey === 'cost') return ((a.cost ?? -1) - (b.cost ?? -1)) * dir;
      return ((a[projectSortKey] || 0) - (b[projectSortKey] || 0)) * dir;
    });
  }, [usage, projectSearch, projectSortKey, projectSortDir]);

  return (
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
                  <button
                    type="button"
                    onClick={() => handleProjectSort('project')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    프로젝트 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleProjectSort('sessions')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    세션
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleProjectSort('requests')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    요청
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleProjectSort('tokens')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    토큰 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleProjectSort('cost')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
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
              {sessions.loading ? '조회 중' : `검색 결과 ${fmt(sessions.matched)}개`} / 전체 {fmt(sessions.totalRows)}개
              · 클릭 시 호출 트리·캐시 분석
            </span>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--muted)]" />
            <input
              value={sessions.filter.q}
              maxLength={200}
              onChange={(e) => sessions.update({ q: e.target.value })}
              placeholder="세션 ID · 프로젝트 검색…"
              aria-label="세션 검색"
              className="input h-8 w-52 max-w-full pl-8 text-[12px]"
            />
          </div>
          <select
            aria-label="세션 역할"
            className="select h-8 text-[12px]"
            value={sessions.filter.kind}
            onChange={(e) => sessions.update({ kind: e.target.value })}
          >
            <option value="">모든 역할</option>
            {Object.entries(KIND_NAMES).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <button className="btn" type="button" onClick={sessions.reset}>
            세션 조건 초기화
          </button>
        </div>
        {sessions.collected && sessions.collected !== usage.collected_at ? (
          <p className="text-[12px] text-[var(--text-secondary)]">
            세션 검색 기준 · {when(sessions.collected)}. 기간 통계와 조회 시각이 다릅니다.
          </p>
        ) : null}
        {!!usage.sessionless_requests && (
          <p className="text-[12px] text-[var(--text-secondary)]">
            세션 ID가 없는 요청 {fmt(usage.sessionless_requests)}건은 목록에서 제외했습니다.
          </p>
        )}
        {sessions.offline && (
          <p role="status">오프라인 사본에 있는 상위 {usage.sessions?.length}개 세션에서만 검색합니다.</p>
        )}
        {sessions.error && (
          <div role="alert">
            {sessions.error}{' '}
            <button className="btn" type="button" onClick={sessions.retry}>
              세션 다시 조회
            </button>
          </div>
        )}
        {sessions.matched === 0 && <p role="status">이 조건에 맞는 세션이 없습니다.</p>}
        <div className="table-wrap" aria-busy={sessions.loading}>
          <table className="data-table table-sticky">
            <thead>
              <tr>
                <th>세션 ID</th>
                <th>서비스 / 프로젝트</th>
                <th>역할</th>
                <th className="num">캐시 적중</th>
                <th className="num">추론 / 출력</th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => sessions.sortBy('requests')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    요청
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => sessions.sortBy('tokens')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    토큰 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => sessions.sortBy('cost')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    비용 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => sessions.sortBy('last_ts')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    최근 시각 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {sessions.rows.map((s) => (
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
                  <td className="num">
                    {percent(
                      s.uncached_input + s.cached_input + s.cache_creation
                        ? (100 * s.cached_input) / (s.uncached_input + s.cached_input + s.cache_creation)
                        : null
                    )}
                  </td>
                  <td className="num">
                    {percent(
                      s.reasoning_observed && s.reasoning_observed >= s.requests && s.output && s.reasoning != null
                        ? (100 * s.reasoning) / s.output
                        : null
                    )}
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
        {sessions.pages > 1 && (
          <nav aria-label="세션 페이지" className="flex items-center justify-center gap-3 text-[12px]">
            <button
              className="btn"
              type="button"
              disabled={sessions.currentPage <= 1}
              onClick={() => sessions.update({ page: sessions.currentPage - 1 })}
            >
              이전
            </button>
            <span className="tabular">
              {sessions.currentPage} / {sessions.pages}
            </span>
            <button
              className="btn"
              type="button"
              disabled={sessions.currentPage >= sessions.pages}
              onClick={() => sessions.update({ page: sessions.currentPage + 1 })}
            >
              다음
            </button>
          </nav>
        )}
      </section>
    </div>
  );
}
