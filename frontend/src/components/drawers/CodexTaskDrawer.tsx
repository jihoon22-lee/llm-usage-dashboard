import { useEffect, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { api } from '../../lib/api';
import { fmt, shortId, when } from '../../lib/format';
import type { CodexActivityDetailResponse } from '../../lib/types';

export function CodexTaskDrawer({
  taskKey,
  onClose,
}: {
  taskKey: string | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<CodexActivityDetailResponse | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (taskKey) {
      if (!dialog.open) dialog.showModal();
      setLoading(true);
      setError('');
      api<CodexActivityDetailResponse>(`/api/codex/activity/${encodeURIComponent(taskKey)}`)
        .then(setData)
        .catch((e) => setError(String(e?.message || e)))
        .finally(() => setLoading(false));
    } else if (dialog.open) {
      dialog.close();
    }
  }, [taskKey]);

  const task = data?.task;

  return (
    <dialog ref={ref} onCancel={onClose} className="app-dialog">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold">Codex 클라우드 작업 상세</h2>
          <p className="truncate mono text-[11px] text-[var(--muted)]">{task?.task_id || taskKey}</p>
        </div>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="max-h-[75vh] overflow-y-auto p-5 space-y-5">
        {loading && <p className="text-[13px] text-[var(--muted)]">작업 상세를 불러오는 중…</p>}
        {error && <p className="text-[13px] text-[var(--low)]">{error}</p>}
        {task && !loading && (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">종류 · 상태</div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[13px] font-semibold">
                  <span>{task.kind}</span>
                  <span className="badge badge-neutral">{task.status}</span>
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">실행 · 스레드</div>
                <div className="mt-1 text-[16px] font-semibold tabular">
                  {fmt(task.run_count)}회 · {fmt(task.thread_count)}개
                </div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">생성 시각</div>
                <div className="mt-1 text-[13px] font-medium tabular">{when(task.created)}</div>
              </div>
              <div className="card-subtle p-3">
                <div className="text-[11px] text-[var(--muted)]">소비 추적</div>
                <div className="mt-1 text-[13px] font-medium">{task.consumption_status}</div>
              </div>
            </div>

            {task.url && (
              <div>
                <a
                  href={task.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--accent)] hover:underline"
                >
                  원본 작업 열기
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            )}

            {task.prs && task.prs.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-[13px] font-semibold">연결된 PR ({task.prs.length})</h3>
                <ul className="space-y-1.5 text-[12px]">
                  {task.prs.map((pr, idx) => (
                    <li key={idx} className="card-subtle px-3 py-2 flex items-center justify-between gap-2">
                      <a
                        href={pr.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="truncate text-[var(--accent)] hover:underline"
                      >
                        {pr.repo ? `${pr.repo}${pr.number ? `#${pr.number}` : ''}` : pr.url}
                      </a>
                      {pr.state && <span className="badge badge-neutral">{pr.state}</span>}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {task.runs && task.runs.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-[13px] font-semibold">실행 턴 목록 ({task.runs.length})</h3>
                <div className="table-wrap card">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>모델</th>
                        <th>상태</th>
                        <th>스레드</th>
                        <th className="num">시각</th>
                      </tr>
                    </thead>
                    <tbody>
                      {task.runs.map((r, i) => (
                        <tr key={`${r.turn_id}-${i}`}>
                          <td className="font-medium">{r.model || '미확인'}</td>
                          <td><span className="badge badge-neutral">{r.status || '—'}</span></td>
                          <td className="mono text-[11px] text-[var(--muted)]">{r.thread_id ? shortId(r.thread_id) : '—'}</td>
                          <td className="num text-[var(--muted)]">{when(r.created)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {task.threads && task.threads.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-[13px] font-semibold">스레드별 한도 소비 ({task.threads.length})</h3>
                <div className="space-y-2">
                  {task.threads.map((th) => {
                    const p = th.payload as Record<string, unknown> | null;
                    const usagePct = p && typeof p.total === 'string' ? p.total : p && typeof p.usage_percent === 'number' ? String(p.usage_percent) : null;
                    return (
                      <div key={th.thread_id} className="card-subtle p-3 text-[12px] flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="mono font-medium">{shortId(th.thread_id)}</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            상태 {th.status}{th.stale ? ' · 오래됨' : ''} · 확인 {when(th.checked)}
                          </div>
                        </div>
                        {usagePct != null && (
                          <span className="badge badge-accent tabular">{usagePct}%</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
