import { Activity } from 'lucide-react';
import { serviceFull, when } from '../../lib/format';
import {
  componentText,
  payloadNow,
  PROVIDER_STATE_BADGES,
  PROVIDER_STATE_LABELS,
  providerFor,
  providerState,
  reportsProblem,
  sourceProviderRoute,
} from '../../lib/providerStatus';
import type { ProviderStatusEntry, ProviderStatusPayload } from '../../lib/types';

const STATUS_PAGE_ROUTES = ['claude-code', 'codex'];

export function ProviderStatusBlock({ payload }: { payload: ProviderStatusPayload | null }) {
  const now = payloadNow(payload);
  const byRoute = new Map((payload?.providers || []).map((p) => [p.route, p]));
  const line = (route: string, entry: ProviderStatusEntry | undefined) => {
    const state = entry && payload ? providerState(entry, now, payload.stale_after) : 'unknown';
    const affected = (entry?.components || []).filter((c) => c.status && c.status !== 'operational');
    const missing = (entry?.components || []).filter((c) => !c.status);
    const details: string[] = [];
    if (state === 'unknown') {
      if (!payload) details.push('불러오지 못함');
      else if (entry?.error) details.push(entry.error);
      else if (entry?.last_success) details.push('15분 넘게 확인되지 않음');
      else details.push('아직 확인 기록 없음');
    } else {
      if (reportsProblem(state)) {
        details.push(...affected.map(componentText));
        if (!affected.length && entry?.description) details.push(entry.description);
        details.push(...(entry?.incidents || []).map((i) => i.name).filter((n): n is string => !!n));
      }
      details.push(...missing.map(componentText));
    }
    const checked = state === 'unknown' ? entry?.last_success : entry?.checked;
    return (
      <li key={route} data-provider={route} data-state={state} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-medium">{serviceFull(route)}</span>
        <span className={`badge ${PROVIDER_STATE_BADGES[state]}`}>{PROVIDER_STATE_LABELS[state]}</span>
        {checked ? (
          <span className="tabular text-[11px] text-[var(--muted)]">
            {state === 'unknown' ? '마지막 수신 ' : '확인 '}
            {when(checked)}
          </span>
        ) : null}
        {details.length > 0 && <span className="text-[11px] text-[var(--text-secondary)]">{details.join(' · ')}</span>}
      </li>
    );
  };
  return (
    <section id="provider-status" className="card p-4 space-y-2">
      <div className="flex items-center gap-2 text-[14px] font-semibold">
        <Activity className="h-4 w-4 text-[var(--accent)]" />
        제공사 서비스 상태
      </div>
      {payload && !payload.enabled ? (
        <p className="text-[12px] text-[var(--muted)]">꺼져 있음 (provider_status: false)</p>
      ) : (
        <ul className="space-y-1.5 text-[12px]">{STATUS_PAGE_ROUTES.map((route) => line(route, byRoute.get(route)))}</ul>
      )}
    </section>
  );
}

export function ProviderCoincidence({ name, payload }: { name: string; payload: ProviderStatusPayload | null }) {
  const route = sourceProviderRoute(name);
  const state = route ? providerFor(payload, route)?.state : undefined;
  if (!reportsProblem(state)) return null;
  return (
    <div className="provider-coincidence text-[11px] text-[var(--muted)]">
      {state === 'maintenance' ? '제공사가 같은 시각 점검을 공지 중' : '제공사가 같은 시각 장애를 공지 중'}
    </div>
  );
}
