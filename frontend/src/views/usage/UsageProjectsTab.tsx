import { useMemo, useState } from 'react';
import { ArrowDownUp, Search } from 'lucide-react';
import { budgetState, fmt, KIND_NAMES, residualText, ROUTE_NAMES, shortId, total, usd, when } from '../../lib/format';
import type { UsageResponse } from '../../lib/types';

type ProjectSortKey = 'project' | 'sessions' | 'requests' | 'tokens' | 'cost';
type SessionSortKey = 'requests' | 'tokens' | 'cost' | 'last_ts';

export function UsageProjectsTab({
  usage,
  numText,
  onOpenProject,
  onOpenSession,
}: {
  usage: UsageResponse;
  numText: (v: number | null | undefined) => string;
  onOpenProject: (name: string) => void;
  onOpenSession: (id: string) => void;
}) {
  const [projectSearch, setProjectSearch] = useState('');
  const [projectSortKey, setProjectSortKey] = useState<ProjectSortKey>('tokens');
  const [projectSortDir, setProjectSortDir] = useState<'asc' | 'desc'>('desc');
  const [sessionSearch, setSessionSearch] = useState('');
  const [sessionSortKey, setSessionSortKey] = useState<SessionSortKey>('tokens');
  const [sessionSortDir, setSessionSortDir] = useState<'asc' | 'desc'>('desc');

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

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const list = (usage.projects || []).filter((p) =>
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
    const list = (usage.sessions || []).filter((s) => {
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
                  <button
                    type="button"
                    onClick={() => handleSessionSort('requests')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    요청
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleSessionSort('tokens')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    토큰 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleSessionSort('cost')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
                    비용 <ArrowDownUp className="h-3 w-3" />
                  </button>
                </th>
                <th className="num">
                  <button
                    type="button"
                    onClick={() => handleSessionSort('last_ts')}
                    className="inline-flex items-center gap-1 cursor-pointer bg-transparent border-0 p-0 text-inherit font-inherit"
                  >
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
  );
}
