import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api, getOfflineSince } from '../../lib/api';
import { compact, fmt, ROUTE_NAMES, shortId, usd, when } from '../../lib/format';
import type { ProjectDetailResponse } from '../../lib/types';

export function ProjectDrawer({
  projectName,
  onClose,
  onSelectSession,
}: {
  projectName: string | null;
  onClose: () => void;
  onSelectSession: (sid: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<ProjectDetailResponse | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (projectName) {
      if (!dialog.open) dialog.showModal();
      setLoading(true);
      setError('');
      api<ProjectDetailResponse>(`/api/project?name=${encodeURIComponent(projectName)}`)
        .then(setData)
        .catch((e) => setError(String(e?.message || e)))
        .finally(() => setLoading(false));
    } else if (dialog.open) {
      dialog.close();
    }
  }, [projectName]);

  return (
    <dialog ref={ref} onCancel={onClose} className="app-dialog">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold">프로젝트 상세 · {projectName}</h2>
          {data?.aliases && data.aliases.length > 0 && (
            <p className="text-[11px] text-[var(--muted)]">병합된 별칭: {data.aliases.join(', ')}</p>
          )}
        </div>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="max-h-[75vh] overflow-y-auto p-5 space-y-5">
        {loading && <p className="text-[13px] text-[var(--muted)]">불러오는 중…</p>}
        {error && <p className="text-[13px] text-[var(--low)]">{error}</p>}
        {data && !loading && getOfflineSince(data) > 0 && (
          <p className="text-[13px] text-[var(--muted)]">오프라인 사본 · {when(getOfflineSince(data) / 1000)}</p>
        )}
        {data && !loading && (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">{data.month.month} 누적 토큰</div>
                <div className="mt-1 text-[17px] font-semibold tabular">{compact(data.month.tokens)}</div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">이번 달 정가 환산</div>
                <div className="mt-1 text-[17px] font-semibold tabular">{usd(data.month.cost)}</div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">월말 추산</div>
                <div className="mt-1 text-[17px] font-semibold tabular">
                  {data.month.projected_cost != null ? usd(data.month.projected_cost) : '집계 7일 미만'}
                </div>
              </div>
            </div>

            <section className="space-y-2">
              <h3 className="text-[13px] font-semibold">최근 30일 사용 모델</h3>
              <div className="table-wrap card">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>서비스 / 모델</th>
                      <th className="num">요청</th>
                      <th className="num">토큰</th>
                      <th className="num">비용</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.models.map((m) => (
                      <tr key={`${m.route}-${m.model}`}>
                        <td>
                          <span className="font-medium">{m.model}</span>
                          <span className="ml-2 text-[11px] text-[var(--muted)]">{ROUTE_NAMES[m.route] || m.route}</span>
                        </td>
                        <td className="num">{fmt(m.requests)}</td>
                        <td className="num">{compact(m.tokens)}</td>
                        <td className="num">{usd(m.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="space-y-2">
              <h3 className="text-[13px] font-semibold">상위 세션</h3>
              <div className="table-wrap card">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>세션</th>
                      <th className="num">요청</th>
                      <th className="num">토큰</th>
                      <th className="num">최근 시각</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.sessions.map((s) => (
                      <tr key={s.session}>
                        <td>
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onSelectSession(s.session);
                            }}
                            className="mono text-[12px] text-[var(--accent)] hover:underline cursor-pointer bg-transparent border-0 p-0"
                          >
                            {shortId(s.session)}
                          </button>
                        </td>
                        <td className="num">{fmt(s.requests)}</td>
                        <td className="num">{compact(s.tokens)}</td>
                        <td className="num text-[var(--muted)]">{when(s.last_ts)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </div>
    </dialog>
  );
}
