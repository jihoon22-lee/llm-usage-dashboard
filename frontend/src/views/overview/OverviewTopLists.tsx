import { compact, percent, usd } from '../../lib/format';
import type { OverviewResponse } from '../../lib/types';

export function OverviewTopLists({
  models,
  projects,
  onOpenUsageScope,
  onOpenProject,
}: {
  models: OverviewResponse['models'];
  projects: OverviewResponse['projects'];
  onOpenUsageScope: (scope: string) => void;
  onOpenProject: (name: string) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <section className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">최근 30일 주요 모델</h2>
          <span className="text-[11px] text-[var(--muted)]">클릭 시 필터 적용</span>
        </div>
        {models.length === 0 ? (
          <p className="text-[12px] text-[var(--muted)]">최근 30일 사용 기록이 없습니다.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>모델</th>
                  <th className="num">토큰</th>
                  <th className="num">비중</th>
                  <th className="num">정가 환산</th>
                </tr>
              </thead>
              <tbody>
                {models.map((m) => (
                  <tr key={m.name}>
                    <td>
                      <button
                        type="button"
                        onClick={() => onOpenUsageScope(`model:${m.name}`)}
                        className="font-medium text-[var(--text)] hover:text-[var(--accent)] cursor-pointer bg-transparent border-0 p-0 text-left"
                      >
                        {m.name}
                      </button>
                    </td>
                    <td className="num">{compact(m.tokens)}</td>
                    <td className="num text-[var(--muted)]">{percent(m.share)}</td>
                    <td className="num">{usd(m.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-semibold">최근 30일 주요 프로젝트</h2>
          <span className="text-[11px] text-[var(--muted)]">클릭 시 프로젝트 상세</span>
        </div>
        {projects.length === 0 ? (
          <p className="text-[12px] text-[var(--muted)]">기록된 프로젝트가 없습니다.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>프로젝트</th>
                  <th className="num">토큰</th>
                  <th className="num">비중</th>
                  <th className="num">정가 환산</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => (
                  <tr key={p.name}>
                    <td>
                      <button
                        type="button"
                        onClick={() => onOpenProject(p.name)}
                        className="font-medium text-[var(--text)] hover:text-[var(--accent)] cursor-pointer bg-transparent border-0 p-0 text-left"
                      >
                        {p.name}
                      </button>
                    </td>
                    <td className="num">{compact(p.tokens)}</td>
                    <td className="num text-[var(--muted)]">{percent(p.share)}</td>
                    <td className="num">{usd(p.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
