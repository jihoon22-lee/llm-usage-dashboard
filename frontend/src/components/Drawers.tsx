import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, X } from 'lucide-react';
import { api, getOfflineSince } from '../lib/api';
import {
  compact,
  fmt,
  KIND_NAMES,
  kstDateInput,
  percent,
  ROUTE_NAMES,
  shortId,
  total,
  usd,
  when,
} from '../lib/format';
import type {
  CodexActivityDetailResponse,
  ProjectDetailResponse,
  ResourceRow,
  SessionDetailResponse,
  SessionTreeNode,
} from '../lib/types';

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

/**
 * Simplified 2-step Manual Resource Modal:
 * 5 essential fields shown by default + collapsible Advanced section.
 */
export function ManualResourceModal({
  open,
  editing,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: ResourceRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [route, setRoute] = useState('claude-code');
  const [label, setLabel] = useState('');
  const [amountVal, setAmountVal] = useState('');
  const [unit, setUnit] = useState('USD');
  const [expiresDate, setExpiresDate] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [kind, setKind] = useState('usage_credit');
  const [scope, setScope] = useState('subscription');
  const [model, setModel] = useState('');
  const [spendRemaining, setSpendRemaining] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      setRoute(editing?.route || 'claude-code');
      setLabel(editing?.label || '');
      setAmountVal(editing?.amount != null ? String(editing.amount) : '');
      setUnit(editing?.unit || 'USD');
      setExpiresDate(kstDateInput(editing?.expires));
      setKind(editing?.kind || 'usage_credit');
      setScope(editing?.scope || 'subscription');
      setModel(editing?.model || '');
      setSpendRemaining(editing?.spend_remaining != null ? String(editing.spend_remaining) : '');
      setShowAdvanced(Boolean(editing?.model || editing?.spend_remaining != null));
      setError('');
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, editing]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const effectiveScope = kind === 'api_credit' ? 'api' : scope;
      const effectiveUnit = kind === 'reset' ? 'count' : unit;
      const payload: Record<string, unknown> = {
        route,
        kind,
        scope: effectiveScope,
        label: label.trim(),
        unit: effectiveUnit,
        amount: Number(amountVal),
        checked: new Date().toISOString(),
      };
      if (expiresDate) payload.expires = `${expiresDate}T23:59:59+09:00`;
      if (model.trim()) payload.model = model.trim();
      if (spendRemaining.trim()) payload.spend_remaining = Number(spendRemaining);
      if (editing) {
        payload.revision = editing.revision ?? 1;
        await api(`/api/resources/manual/${encodeURIComponent(editing.id)}`, payload, { method: 'PATCH' });
      } else {
        await api('/api/resources/manual', payload, { method: 'POST' });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(String((err as Error)?.message || err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog ref={ref} onCancel={onClose} className="app-dialog max-w-[520px]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">{editing ? '수동 자원 수정' : '크레딧 · 추가 자원 기록'}</h2>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>
      <form onSubmit={handleSubmit} className="p-5 space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">서비스 *</span>
            <select value={route} onChange={(e) => setRoute(e.target.value)} className="select w-full">
              {(['codex', 'claude-code', 'antigravity', 'opencode-go', 'devin'] as const).map((k) => (
                <option key={k} value={k}>
                  {ROUTE_NAMES[k] || k}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">이름 *</span>
            <input
              required
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="예: 프로모션 크레딧"
              className="input w-full"
            />
          </label>
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">남은 잔액 · 횟수 *</span>
            <input
              required
              type="number"
              step="any"
              min="0"
              value={amountVal}
              onChange={(e) => setAmountVal(e.target.value)}
              placeholder="50"
              className="input w-full tabular"
            />
          </label>
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">단위 *</span>
            <select value={unit} onChange={(e) => setUnit(e.target.value)} className="select w-full">
              <option value="USD">USD ($)</option>
              <option value="credit">크레딧</option>
              <option value="KRW">KRW (원)</option>
              <option value="count">횟수 (초기화권)</option>
            </select>
          </label>
          <label className="space-y-1 text-[12px] sm:col-span-2">
            <span className="text-[var(--text-secondary)]">만료일 (선택 · KST)</span>
            <input
              type="date"
              value={expiresDate}
              onChange={(e) => setExpiresDate(e.target.value)}
              className="input w-full"
            />
          </label>
        </div>

        <div className="border-t border-[var(--border)] pt-3">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="flex items-center gap-1 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer bg-transparent border-0 p-0"
          >
            {showAdvanced ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            고급 조건 (종류 · 적용 범위 · 모델 · 지출 한도)
          </button>
          {showAdvanced && (
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">종류</span>
                <select value={kind} onChange={(e) => setKind(e.target.value)} className="select w-full">
                  <option value="usage_credit">구독 추가 크레딧</option>
                  <option value="api_credit">API 선불 크레딧</option>
                  <option value="reset">한도 초기화권</option>
                </select>
              </label>
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">적용 범위</span>
                <select value={scope} onChange={(e) => setScope(e.target.value)} className="select w-full">
                  <option value="subscription">구독 전체</option>
                  <option value="cloud">클라우드</option>
                  <option value="api">API</option>
                  <option value="five_hour">5시간 창</option>
                  <option value="weekly">주간 창</option>
                  <option value="model">특정 모델</option>
                </select>
              </label>
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">적용 모델 (선택)</span>
                <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="예: claude-opus-4-6" className="input w-full" />
              </label>
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">남은 지출 한도</span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={spendRemaining}
                  onChange={(e) => setSpendRemaining(e.target.value)}
                  className="input w-full tabular"
                />
              </label>
            </div>
          )}
        </div>

        {error && <p className="text-[12px] text-[var(--low)]">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="btn">
            취소
          </button>
          <button type="submit" disabled={saving} className="btn btn-primary">
            {saving ? '저장 중…' : '저장'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function ShortcutModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const rows = [
    ['1 ~ 4', '개요 / 한도 / 사용량 / 리포트 전환'],
    ['5', '진단(수집·운영 상태) 열기'],
    [',', '설정 열기'],
    ['r', '현재 화면 및 수집기 새로고침'],
    ['t', '라이트 / 다크 테마 빠른 전환'],
    ['?', '이 단축키 안내 열기'],
    ['Esc', '열린 모달·드로어 닫기'],
  ];

  return (
    <dialog ref={ref} onCancel={onClose} className="app-dialog max-w-[420px]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">키보드 단축키</h2>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="p-5">
        <dl className="space-y-2 text-[13px]">
          {rows.map(([k, desc]) => (
            <div key={k} className="flex items-center justify-between gap-4">
              <dt>
                <kbd className="mono rounded border border-[var(--border-strong)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px]">
                  {k}
                </kbd>
              </dt>
              <dd className="text-[var(--text-secondary)]">{desc}</dd>
            </div>
          ))}
        </dl>
      </div>
    </dialog>
  );
}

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
