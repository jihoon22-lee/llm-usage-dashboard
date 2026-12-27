import { useEffect, useState } from 'react';
import { api, getOfflineSince } from '../lib/api';
import { ROUTE_NAMES, total } from '../lib/format';
import type { DashboardUsage, SessionPage } from '../lib/types';

type SortKey = 'requests' | 'tokens' | 'cost' | 'last_ts';
const SIZE = 50;
const initial = { q: '', kind: '', sort: 'tokens' as SortKey, dir: 'desc', page: 1 };
type Reply = { path: string; data?: SessionPage; error?: string; usage: DashboardUsage };

export function useSessionPage(usage: DashboardUsage) {
  const [filter, setFilter] = useState(initial);
  const [reply, setReply] = useState<Reply | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { page, sort, dir, kind } = filter;
  const q = filter.q.trim().toLowerCase();
  const loaded = usage.sessions ?? [];
  const truncated = (usage.sessions_total ?? 0) > loaded.length;
  const offline = truncated && Boolean(getOfflineSince(usage));
  const remote = truncated && !offline && (page !== 1 || q || kind || sort !== 'tokens' || dir !== 'desc');
  const path = remote
    ? '/api/sessions?' +
      new URLSearchParams({
        start: usage.start,
        end_exclusive: usage.end_exclusive,
        scope: usage.scope || '',
        page: String(page),
        sort,
        dir,
        q,
        kind,
      })
    : '';

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(
      async () => {
        try {
          const data = await api<SessionPage>(path, undefined, { signal });
          if (signal.aborted) return;
          if (!Array.isArray(data.items) || data.page !== page) throw new Error('세션 조회 결과를 확인할 수 없습니다.');
          const pages = Math.max(1, Math.ceil(data.matched / SIZE));
          if (page > pages) {
            setFilter((prev) => ({ ...prev, page: pages }));
            return;
          }
          setReply({ path, data, usage });
        } catch (e) {
          if (!signal.aborted) setReply({ path, error: e instanceof Error ? e.message : String(e), usage });
        }
      },
      q ? 220 : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [path, q, page, usage, attempt]);

  const result = path && reply?.path === path && reply.usage === usage ? reply : null;
  const direction = dir === 'desc' ? -1 : 1;
  const aliases = new Set(
    Object.entries(usage.project_aliases || {})
      .filter(([raw]) => raw.toLowerCase().includes(q))
      .map(([, label]) => label)
  );
  const local = path
    ? []
    : loaded
        .filter((row) => {
          if (kind && (row.kind || 'main') !== kind) return false;
          return (
            !q ||
            (row.project != null && aliases.has(row.project)) ||
            [row.session, row.project || '미분류', row.route, ROUTE_NAMES[row.route]].some((label) =>
              label?.toLowerCase().includes(q)
            )
          );
        })
        .sort((a, b) => {
          if (sort === 'tokens') return (total(a) - total(b)) * direction;
          return ((a[sort] ?? -1) - (b[sort] ?? -1)) * direction;
        });
  const totalRows = result?.data?.total ?? usage.sessions_total ?? loaded.length;
  const matched = path ? result?.data?.matched : truncated && !offline ? totalRows : local.length;
  const pages = Math.ceil((matched ?? 0) / SIZE);
  const currentPage = path ? page : Math.min(page, Math.max(1, pages));
  const rows = path ? (result?.data?.items ?? []) : local.slice((currentPage - 1) * SIZE, currentPage * SIZE);

  return {
    rows,
    totalRows,
    collected: result?.data?.collected_at,
    matched,
    pages,
    currentPage,
    offline,
    filter,
    error: result?.error,
    loading: !!path && !result,
    update: (patch: Partial<typeof initial>) => setFilter((prev) => ({ ...prev, page: 1, ...patch })),
    sortBy: (key: SortKey) =>
      setFilter((prev) => ({
        ...prev,
        sort: key,
        dir: prev.sort === key && prev.dir === 'desc' ? 'asc' : 'desc',
        page: 1,
      })),
    reset: () => setFilter(initial),
    retry: () => {
      setReply(null);
      setAttempt((n) => n + 1);
    },
  };
}
