import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { ManualResourceModal } from '../components/drawers/ManualResourceModal';
import { api } from '../lib/api';
import {
  availability,
  expiringResources,
  familyOf,
  getAntigravityAccounts,
  getClaudeAccounts,
  isArchivedRow,
  modelQuota,
  multiAntigravity,
  multiClaude,
  partitionResources,
  secondsToResetOf,
  serviceFull,
  usable,
} from '../lib/format';
import { FAVORITES_KEY, favoriteFirst, readChoice, strings } from '../lib/preferences';
import { providerFor, providerNotice as providerNoticeText } from '../lib/providerStatus';
import type { LimitRow, LimitsResponse, ProviderStatusPayload, ResourceRow } from '../lib/types';
import { ExpiringBanner, MultiAccountGroup, ResetSchedule } from './quota/ResetSchedule';
import { ResourceCard } from './quota/ResourceCard';
import { RouteCard } from './quota/RouteCard';

export function QuotaView({
  limits,
  providerStatus,
  onReload,
}: {
  limits: LimitsResponse | null;
  providerStatus?: ProviderStatusPayload | null;
  onReload: () => void;
}) {
  const [favorites] = useState(() => readChoice(FAVORITES_KEY, strings, []));
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ResourceRow | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [tickNow, setTickNow] = useState(() => Date.now() / 1000);

  useEffect(() => {
    const id = setInterval(() => setTickNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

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
  const now = limits.now != null ? Math.max(limits.now, tickNow) : tickNow;
  const noticeFor = (route: string) => providerNoticeText(providerFor(providerStatus, route)?.state);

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

  const activeRoutes = favoriteFirst([...byRoute.keys()], favorites).filter((r) => !isDormant(byRoute.get(r) || []));
  const dormantRoutes = [...byRoute.keys()].filter((r) => isDormant(byRoute.get(r) || []));
  const resourceItems: ResourceRow[] = Array.isArray(limits.resources)
    ? limits.resources
    : limits.resources?.items || [];

  const expiringAlerts = expiringResources(resourceItems, now, 86400);
  const { primary: primaryResources, reference: referenceResources } = partitionResources(resourceItems, now);

  const upcomingResets = activeRoutes
    .flatMap((route) => (byRoute.get(route) || []).filter((r) => !isArchivedRow(r) && !modelQuota(r)))
    .map((row) => ({ row, sec: secondsToResetOf(row, now) }))
    .filter((x) => x.sec != null && x.sec > 0 && x.row.status !== 'ended')
    .sort((a, b) => (a.sec ?? Infinity) - (b.sec ?? Infinity))
    .slice(0, 6);

  const claudeRoutes = activeRoutes.filter((r) => familyOf(r) === 'claude-code');
  const agyRoutes = activeRoutes.filter((r) => familyOf(r) === 'antigravity');
  const claudeAccounts = new Map(getClaudeAccounts().map((a) => [a.route, a]));
  const agyAccounts = new Map(getAntigravityAccounts().map((a) => [a.route, a]));
  const isMultiClaudeGroup = multiClaude() && claudeRoutes.length > 1;
  const isMultiAgyGroup = multiAntigravity() && agyRoutes.length > 1;
  const groupedSet = new Set([
    ...(isMultiClaudeGroup ? claudeRoutes : []),
    ...(isMultiAgyGroup ? agyRoutes : []),
  ]);
  const ungroupedRoutes = activeRoutes.filter((r) => !groupedSet.has(r));

  const healthyLabelsFor = (routes: string[], map: Map<string, { label: string }>) =>
    routes
      .map((r) => ({ route: r, avail: availability((byRoute.get(r) || []).filter((x) => !isArchivedRow(x))) }))
      .filter((x) => x.avail && usable(x.avail) > low)
      .map((x) => ({ route: x.route, label: map.get(x.route)?.label || serviceFull(x.route), rem: usable(x.avail!) }));
  const healthyClaudeLabels = isMultiClaudeGroup ? healthyLabelsFor(claudeRoutes, claudeAccounts) : [];
  const healthyAgyLabels = isMultiAgyGroup ? healthyLabelsFor(agyRoutes, agyAccounts) : [];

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

  const openEdit = (r: ResourceRow) => {
    setEditing(r);
    setModalOpen(true);
  };

  return (
    <section id="view-quota" data-view="quota" className="space-y-6">
      <ExpiringBanner alerts={expiringAlerts} />
      <ResetSchedule upcomingResets={upcomingResets} low={low} />

      <div id="limits" className="space-y-4">
        {isMultiClaudeGroup && (
          <MultiAccountGroup
            title="Anthropic / Claude Code"
            routes={claudeRoutes}
            byRoute={byRoute}
            accounts={claudeAccounts}
            healthyLabels={healthyClaudeLabels}
            low={low}
            now={now}
            noticeFor={noticeFor}
          />
        )}

        {isMultiAgyGroup && (
          <MultiAccountGroup
            title="Google / Antigravity"
            routes={agyRoutes}
            byRoute={byRoute}
            accounts={agyAccounts}
            healthyLabels={healthyAgyLabels}
            low={low}
            now={now}
            sources={limits.sources}
            noticeFor={noticeFor}
          />
        )}

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {ungroupedRoutes.map((route) => (
            <RouteCard
              key={route}
              route={route}
              rows={byRoute.get(route) || []}
              low={low}
              now={now}
              sources={limits.sources}
              providerNotice={noticeFor(route)}
            />
          ))}

          {dormantRoutes.length > 0 && (
            <details className="quota-dormant card p-4 lg:col-span-2">
              <summary className="cursor-pointer select-none text-[13px] font-medium text-[var(--text-secondary)]">
                관측 중단 · 종료된 구독 ({dormantRoutes.length})
              </summary>
              <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
                {dormantRoutes.map((route) => (
                  <RouteCard
                    key={route}
                    route={route}
                    rows={byRoute.get(route) || []}
                    low={low}
                    now={now}
                    sources={limits.sources}
                  />
                ))}
              </div>
            </details>
          )}
        </div>
      </div>

      <section className="card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[14px] font-semibold">추가 크레딧 · 초기화권 · 수동 자원</h2>
            <p className="text-[12px] text-[var(--muted)]">
              자동 수집된 크레딧·초기화권(개별 만료일 포함)과 수동 자원을 가장 빠른 만료일 순으로 추적합니다.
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

        {primaryResources.length === 0 ? (
          <p className="text-[12px] text-[var(--muted)]">현재 활성 상태인 추가 크레딧·초기화권이 없습니다.</p>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {primaryResources.map((res) => (
              <ResourceCard
                key={res.id}
                res={res}
                now={now}
                deletingId={deletingId}
                onEdit={openEdit}
                onDelete={(r) => void handleDeleteResource(r)}
              />
            ))}
          </div>
        )}

        {referenceResources.length > 0 && (
          <details className="border-t border-[var(--border)] pt-3">
            <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--muted)] hover:text-[var(--text)]">
              참고 · 만료 · 종료 · 0잔액 · 지출 한도 자원 ({referenceResources.length})
            </summary>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 opacity-85">
              {referenceResources.map((res) => (
                <ResourceCard
                  key={res.id}
                  res={res}
                  now={now}
                  deletingId={deletingId}
                  onEdit={openEdit}
                  onDelete={(r) => void handleDeleteResource(r)}
                />
              ))}
            </div>
          </details>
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
