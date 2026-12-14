import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api, getOfflineSince } from '../../lib/api';
import { compact, fmt, KIND_NAMES, percent, ROUTE_NAMES, total, usd, when } from '../../lib/format';
import type { SessionDetailResponse, SessionTreeNode } from '../../lib/types';

function TreeNodeRow({ node, depth = 0 }: { node: SessionTreeNode; depth?: number }) {
  return (
    <>
      <tr>
        <td>
          <div className="flex items-center gap-1.5" style={{ paddingLeft: `${depth * 18}px` }}>
            {depth > 0 && <span className="text-[var(--muted)]">└</span>}
            <span className={`badge ${node.kind === 'advisor' ? 'badge-accent' : node.kind === 'sub' ? 'badge-mid' : 'badge-neutral'}`}>
              {KIND_NAMES[node.kind] || node.kind}
            </span>
            <span className="font-medium text-[var(--text)]">{node.model}</span>
            <span className="text-[11px] text-[var(--muted)]">{ROUTE_NAMES[node.route] || node.route}</span>
          </div>
        </td>
        <td className="num">{fmt(node.requests)}</td>
        <td className="num">{fmt(node.advisor_calls)}</td>
        <td className="num font-medium">{compact(node.tokens)}</td>
        <td className="num">{percent(node.cache_share)}</td>
      </tr>
      {node.children?.map((child, idx) => (
        <TreeNodeRow key={`${child.kind}-${child.model}-${idx}`} node={child} depth={depth + 1} />
      ))}
    </>
  );
}

export function SessionDrawer({ sessionId, onClose }: { sessionId: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<SessionDetailResponse | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (sessionId) {
      if (!dialog.open) dialog.showModal();
      setLoading(true);
      setError('');
      api<SessionDetailResponse>(`/api/session?id=${encodeURIComponent(sessionId)}`)
        .then(setData)
        .catch((e) => setError(String(e?.message || e)))
        .finally(() => setLoading(false));
    } else if (dialog.open) {
      dialog.close();
    }
  }, [sessionId]);

  return (
    <dialog ref={ref} onCancel={onClose} className="app-dialog">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold">세션 심층 분석</h2>
          <p className="truncate mono text-[11px] text-[var(--muted)]">{sessionId}</p>
        </div>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="max-h-[75vh] overflow-y-auto p-5 space-y-5">
        {loading && <p className="text-[13px] text-[var(--muted)]">세션 상세를 불러오는 중…</p>}
        {error && <p className="text-[13px] text-[var(--low)]">{error}</p>}
        {data && !loading && getOfflineSince(data) > 0 && (
          <p className="text-[13px] text-[var(--muted)]">오프라인 사본 · {when(getOfflineSince(data) / 1000)}</p>
        )}
        {data && !loading && (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">총 토큰</div>
                <div className="mt-1 text-[17px] font-semibold tabular">{compact(total(data.totals))}</div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">요청 수</div>
                <div className="mt-1 text-[17px] font-semibold tabular">{fmt(data.requests)}</div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">캐시 적중률</div>
                <div className="mt-1 text-[17px] font-semibold tabular">{percent(data.cache_share)}</div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">정가 환산</div>
                <div className="mt-1 text-[17px] font-semibold tabular">{usd(data.cost)}</div>
              </div>
            </div>

            {data.tree && data.tree.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-[13px] font-semibold">호출 트리 (메인 · 서브 에이전트 · Advisor)</h3>
                <div className="table-wrap card">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>역할 / 모델</th>
                        <th className="num">요청</th>
                        <th className="num">Advisor</th>
                        <th className="num">토큰</th>
                        <th className="num">캐시율</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.tree.map((node, idx) => (
                        <TreeNodeRow key={`${node.kind}-${node.model}-${idx}`} node={node} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {data.efforts && data.efforts.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-[13px] font-semibold">추론 강도 · 속도별 분포</h3>
                <div className="table-wrap card">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>모델</th>
                        <th>추론 강도</th>
                        <th>속도</th>
                        <th className="num">요청</th>
                        <th className="num">토큰</th>
                        <th className="num">비용</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.efforts.map((e, i) => (
                        <tr key={i}>
                          <td className="font-medium">{e.model}</td>
                          <td>
                            <span className="badge badge-neutral">{e.effort || '미기록'}</span>
                          </td>
                          <td>
                            <span className="badge badge-neutral">{e.speed || '미기록'}</span>
                          </td>
                          <td className="num">{fmt(e.requests)}</td>
                          <td className="num">{compact(e.tokens)}</td>
                          <td className="num">{usd(e.cost)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {data.cache_hours && data.cache_hours.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-[13px] font-semibold">시간대별 캐시 적중률 · 평균 컨텍스트</h3>
                <div className="table-wrap card">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>시각 (KST)</th>
                        <th className="num">요청</th>
                        <th className="num">토큰</th>
                        <th className="num">캐시 적중률</th>
                        <th className="num">평균 컨텍스트</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.cache_hours.map((h) => (
                        <tr key={h.hour}>
                          <td className="tabular text-[var(--text-secondary)]">{when(h.hour)}</td>
                          <td className="num">{fmt(h.requests)}</td>
                          <td className="num">{compact(h.tokens)}</td>
                          <td className="num">
                            <div className="inline-flex items-center justify-end gap-2">
                              <span className="h-1.5 w-14 overflow-hidden rounded-full bg-[var(--surface-2)]">
                                <span
                                  className="block h-full rounded-full bg-[var(--accent)]"
                                  style={{ width: `${Math.max(0, Math.min(100, h.cache_share ?? 0))}%` }}
                                />
                              </span>
                              <span>{percent(h.cache_share)}</span>
                            </div>
                          </td>
                          <td className="num">{h.avg_context != null ? compact(h.avg_context) : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
