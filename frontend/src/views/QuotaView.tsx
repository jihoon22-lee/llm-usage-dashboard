import { useState } from 'react';
import { Plus, Pencil, Trash2 } from 'lucide-react';
import { QuotaHistoryCharts, QuotaRing } from '../components/Charts';
import { ManualResourceModal } from '../components/Drawers';
import { api } from '../lib/api';
import {
  agyWindows,
  amountText,
  availability,
  bucketName,
  left,
  levelOf,
  modelQuota,
  percent,
  quotaValue,
  ROUTE_NAMES,
  serviceFull,
  STATUSES,
  usable,
  when,
} from '../lib/format';
import type { LimitRow, LimitsResponse, ResourceRow } from '../lib/types';

function LimitRowItem({ row, low }: { row: LimitRow; low: number }) {
  const val = usable(row);
  const lvl = row.remaining == null ? 'neutral' : levelOf(val, low);
  const badgeCls =
    lvl === 'low' ? 'badge-low' : lvl === 'mid' ? 'badge-mid' : lvl === 'ok' ? 'badge-ok' : 'badge-neutral';
  const recentTrends =
    row.status === 'fresh' && !row.scope?.identity_unverified
      ? (row.trends || []).filter((t) => t.available && (t.observed_minutes || 0) >= 15)
      : [];

  return (
    <div className="space-y-2 border-t border-[var(--border)] pt-3 first:border-t-0 first:pt-0">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-medium text-[var(--text)]">{bucketName(row)}</span>
            <span className={`badge ${badgeCls}`}>{STATUSES[row.status] || row.status}</span>
          </div>
          <p className="text-[11px] text-[var(--muted)] mt-0.5">
            {left(
              row.seconds_left ?? (row.resets != null ? row.resets - Date.now() / 1000 : null)
            )}
            {row.checked ? ` · 확인 ${when(row.checked)}` : ''}
          </p>
        </div>
        <div className="text-right shrink-0">
          <span className="text-[16px] font-semibold tabular">{quotaValue(row)}</span>
        </div>
      </div>

      {/* Progress Bar (CSSOM width, CSP-safe) */}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-2)]">
        <div
          className={`h-full rounded-full transition-all ${
            lvl === 'low' ? 'bg-[var(--low)]' : lvl === 'mid' ? 'bg-[var(--mid)]' : 'bg-[var(--ok)]'
          }`}
          style={{ width: `${row.remaining == null ? 0 : Math.max(0, Math.min(100, val))}%` }}
        />
      </div>

      {recentTrends.length > 0 && (
        <p className="text-[11px] text-[var(--text-secondary)] tabular">
          {recentTrends
            .map(
              (t) =>
                `최근 ${t.window_minutes === 60 ? '1시간' : '30분'} −${Number(t.decrease_pp || 0).toFixed(1)}%p (${percent(t.start_remaining)} → ${percent(t.end_remaining)})`
            )
            .join(' · ')}
        </p>
      )}

      {(row.history?.length || 0) > 0 && (
        <details className="text-[12px] text-[var(--text-secondary)]">
          <summary className="cursor-pointer select-none text-[11px] font-medium text-[var(--muted)] hover:text-[var(--text)]">
            한도 변화 이력 (24시간 선 그래프 · 12시간 감소량)
          </summary>
          <QuotaHistoryCharts history={row.history || []} decreases={row.decreases || []} />
        </details>
      )}
    </div>
  );
}

function RouteCard({ route, rows, low }: { route: string; rows: LimitRow[]; low: number }) {
  const tightest = availability(rows);
  const common = rows.filter((r) => !modelQuota(r));
  const perModel = rows.filter((r) => modelQuota(r));

  let primaryRows = common;
  if (route === 'antigravity') {
    const agy = agyWindows(common);
    primaryRows = [...agy.h5, ...agy.wk, ...agy.other];
  }

  return (
    <article className="limit-card card p-4 space-y-3" data-route={route}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <QuotaRing row={tightest || rows[0] || null} low={low} size={42} />
          <div className="min-w-0">
            <h3 className="truncate text-[14px] font-semibold text-[var(--text)]">{serviceFull(route)}</h3>
            <p className="text-[11px] text-[var(--muted)]">
              {rows.length > 0 ? `${rows.length}개 한도 창` : '수집된 한도 창 없음'}
            </p>
          </div>
        </div>
        {tightest && (
          <div className="text-right">
            <div className="text-[11px] text-[var(--muted)]">현재 가용</div>
            <div className="text-[16px] font-semibold tabular">{quotaValue(tightest)}</div>
          </div>
        )}
      </div>

      {primaryRows.length === 0 && perModel.length === 0 ? (
        <p className="text-[12px] text-[var(--muted)]">아직 수신된 원본 한도 값이 없습니다.</p>
      ) : (
        <div className="space-y-3">
          {primaryRows.map((row) => (
            <LimitRowItem key={`${row.route}:${row.bucket}`} row={row} low={low} />
          ))}
        </div>
      )}

      {perModel.length > 0 && (
        <details className="border-t border-[var(--border)] pt-2.5">
          <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--text-secondary)]">
            모델별 세부 한도 ({perModel.length})
          </summary>
          <div className="mt-3 space-y-3">
            {perModel.map((row) => (
              <LimitRowItem key={`${row.route}:${row.bucket}`} row={row} low={low} />
            ))}
          </div>
        </details>
      )}
    </article>
  );
}

export function QuotaView({
  limits,
  onReload,
}: {
  limits: LimitsResponse | null;
  onReload: () => void;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ResourceRow | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  if (!limits) {
    return (
      <section id="view-quota" data-view="quota" className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card h-44 animate-pulse bg-[var(--surface-2)]" />
        ))}
      </section>
    );
  }

  const low = limits.low_percent ?? 15;
  const hideSeconds = (limits.quota_hide_days ?? 7) * 86400;
  const now = limits.now ?? Date.now() / 1000;

  const byRoute = new Map<string, LimitRow[]>();
  for (const row of limits.limits || []) {
    const arr = byRoute.get(row.route) || [];
    arr.push(row);
    byRoute.set(row.route, arr);
  }

  const isDormant = (rows: LimitRow[]) => {
    if (!rows.length) return true;
    if (rows.every((r) => r.status === 'ended')) return true;
    const newest = Math.max(0, ...rows.map((r) => r.checked || 0));
    return newest > 0 && now - newest > hideSeconds;
  };

  const activeRoutes = [...byRoute.keys()].filter((r) => !isDormant(byRoute.get(r) || []));
  const dormantRoutes = [...byRoute.keys()].filter((r) => isDormant(byRoute.get(r) || []));
  const resourceItems: ResourceRow[] = Array.isArray(limits.resources)
    ? limits.resources
    : limits.resources?.items || [];

  const handleDeleteResource = async (res: ResourceRow) => {
    setDeletingId(res.id);
    try {
      await api(
        `/api/resources/manual/${encodeURIComponent(res.id)}`,
        { revision: res.revision ?? 1 },
        { method: 'DELETE' }
      );
      onReload();
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section id="view-quota" data-view="quota" className="space-y-6">
      {/* Active Quota Cards */}
      <div id="limits" className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {activeRoutes.map((route) => (
          <RouteCard key={route} route={route} rows={byRoute.get(route) || []} low={low} />
        ))}

        {dormantRoutes.length > 0 && (
          <details className="quota-dormant card p-4 lg:col-span-2">
            <summary className="cursor-pointer select-none text-[13px] font-medium text-[var(--text-secondary)]">
              관측 중단 · 종료된 구독 ({dormantRoutes.length})
            </summary>
            <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
              {dormantRoutes.map((route) => (
                <RouteCard key={route} route={route} rows={byRoute.get(route) || []} low={low} />
              ))}
            </div>
          </details>
        )}
      </div>

      {/* Credits & Manual Resources */}
      <section className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-[14px] font-semibold">추가 크레딧 · 수동 자원</h2>
            <p className="text-[12px] text-[var(--muted)]">
              구독 외 프로모션 크레딧이나 추가 한도를 간단히 기록하고 만료일을 추적합니다.
            </p>
          </div>
          <button
            id="btn-add-resource"
            type="button"
            onClick={() => {
              setEditing(null);
              setModalOpen(true);
            }}
            className="btn btn-primary h-8 text-[12px]"
          >
            <Plus className="h-3.5 w-3.5" />
            자원 추가
          </button>
        </div>

        {resourceItems.length === 0 ? (
          <p className="text-[12px] text-[var(--muted)]">등록된 추가 크레딧·수동 자원이 없습니다.</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {resourceItems.map((res) => (
              <div key={res.id} className="card-subtle p-3.5 flex flex-col justify-between gap-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11px] text-[var(--muted)]">{ROUTE_NAMES[res.route] || res.route}</div>
                    <div className="truncate text-[13px] font-semibold">{res.label}</div>
                  </div>
                  <span className="badge badge-neutral">{res.origin === 'manual' ? '수동' : '자동'}</span>
                </div>
                <div className="flex items-baseline gap-1.5">
                  <span className="text-[18px] font-semibold tabular">{amountText(res.amount, res.unit)}</span>
                  <span className="text-[12px] text-[var(--muted)]">{res.unit}</span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
                  <span>{res.expires ? `만료 ${when(res.expires)}` : res.scope || '기한 없음'}</span>
                  {res.origin === 'manual' && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setEditing(res);
                          setModalOpen(true);
                        }}
                        className="btn btn-ghost h-6 w-6 p-0"
                        aria-label="수정"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={deletingId === res.id}
                        onClick={() => handleDeleteResource(res)}
                        className="btn btn-ghost h-6 w-6 p-0 text-[var(--low)]"
                        aria-label="삭제"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <ManualResourceModal
        open={modalOpen}
        editing={editing}
        onClose={() => setModalOpen(false)}
        onSaved={onReload}
      />
    </section>
  );
}
