import { familyOf, sourceGroup } from './format';
import type { ProviderComponent, ProviderState, ProviderStatusEntry, ProviderStatusPayload } from './types';

export const PROVIDER_STATE_LABELS: Record<ProviderState, string> = {
  normal: '정상',
  degraded: '일부 저하',
  outage: '장애',
  maintenance: '점검 중',
  unknown: '상태 미확인',
};

export const PROVIDER_STATE_BADGES: Record<ProviderState, string> = {
  normal: 'badge-ok',
  degraded: 'badge-mid',
  outage: 'badge-low',
  maintenance: 'badge-accent',
  unknown: 'badge-neutral',
};

const COMPONENT_LABELS: Record<string, string> = {
  operational: '정상',
  under_maintenance: '점검 중',
  degraded_performance: '성능 저하',
  partial_outage: '부분 장애',
  major_outage: '장애',
};

/** Mirrors llm_usage/provider_status.display_state, re-evaluated at the page's clock so a
 * value kept in memory turns unknown once it is older than stale_after. */
export function providerState(entry: ProviderStatusEntry | null | undefined, now: number, staleAfter = 900): ProviderState {
  if (!entry || entry.error) return 'unknown';
  const success = entry.last_success;
  if (typeof success !== 'number' || now - success > staleAfter) return 'unknown';
  const known = (entry.components || []).map((c) => c.status).filter((s): s is string => !!s && s in COMPONENT_LABELS);
  const indicator = entry.indicator;
  if (indicator === 'major' || indicator === 'critical' || known.some((s) => s === 'partial_outage' || s === 'major_outage'))
    return 'outage';
  if (indicator === 'minor' || known.includes('degraded_performance')) return 'degraded';
  if (indicator === 'maintenance' || known.includes('under_maintenance')) return 'maintenance';
  if (indicator === 'none' || (indicator == null && known.length > 0)) return 'normal';
  return 'unknown';
}

export function payloadNow(payload: ProviderStatusPayload | null | undefined): number {
  return Math.max(payload?.now ?? 0, Date.now() / 1000);
}

/** The provider entry and state for a service route (any Claude account maps to claude-code). */
export function providerFor(
  payload: ProviderStatusPayload | null | undefined,
  route: string,
  now = payloadNow(payload)
): { entry: ProviderStatusEntry; state: ProviderState } | null {
  if (!payload?.enabled) return null;
  const entry = payload.providers.find((p) => p.route === familyOf(route));
  return entry ? { entry, state: providerState(entry, now, payload.stale_after) } : null;
}

export function reportsProblem(state: ProviderState | undefined): boolean {
  return state === 'degraded' || state === 'outage' || state === 'maintenance';
}

/** The quota card badge: only when the provider reports a problem. */
export function providerNotice(state: ProviderState | undefined): string | null {
  if (state === 'outage') return '제공사 장애 공지';
  if (state === 'degraded') return '제공사 성능 저하 공지';
  if (state === 'maintenance') return '제공사 점검 공지';
  return null;
}

export function componentText(c: ProviderComponent): string {
  return `${c.name} ${c.status ? COMPONENT_LABELS[c.status] || '미제공' : '미제공'}`;
}

/** The status-page route a collection source belongs to, if one is checked. */
export function sourceProviderRoute(name: string): string | null {
  const group = sourceGroup(name);
  return group === 'Claude' ? 'claude-code' : group === 'Codex' ? 'codex' : null;
}
