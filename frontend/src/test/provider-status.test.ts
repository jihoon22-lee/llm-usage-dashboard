import { describe, expect, it } from 'vitest';
import { cacheablePath } from '../lib/api';
import {
  componentText,
  providerFor,
  providerNotice,
  providerState,
  reportsProblem,
  sourceProviderRoute,
} from '../lib/providerStatus';
import type { ProviderStatusEntry, ProviderStatusPayload } from '../lib/types';

const NOW = 1_800_000_000;

function entry(over: Partial<ProviderStatusEntry> = {}): ProviderStatusEntry {
  return {
    route: 'claude-code',
    provider: 'anthropic',
    page: 'status.claude.com',
    state: 'normal',
    checked: NOW - 60,
    last_success: NOW - 60,
    error: null,
    indicator: 'none',
    description: 'All Systems Operational',
    components: [{ name: 'Claude Code', status: 'operational' }],
    other: [],
    incidents: [],
    ...over,
  };
}

function payload(e: ProviderStatusEntry, over: Partial<ProviderStatusPayload> = {}): ProviderStatusPayload {
  return { enabled: true, now: NOW, stale_after: 900, providers: [e], ...over };
}

describe('provider status state', () => {
  it('is normal only for a fresh, successful, all-clear result', () => {
    expect(providerState(entry(), NOW)).toBe('normal');
  });

  it('reports degraded, outage and maintenance from components or the page indicator', () => {
    expect(providerState(entry({ components: [{ name: 'Claude Code', status: 'degraded_performance' }] }), NOW)).toBe('degraded');
    expect(providerState(entry({ indicator: 'major' }), NOW)).toBe('outage');
    expect(providerState(entry({ components: [{ name: 'Claude Code', status: 'partial_outage' }] }), NOW)).toBe('outage');
    expect(providerState(entry({ indicator: 'maintenance' }), NOW)).toBe('maintenance');
  });

  it('never reads a failed, stale, or empty result as normal', () => {
    expect(providerState(entry({ error: 'HTTP 503' }), NOW)).toBe('unknown');
    expect(providerState(entry({ last_success: NOW - 901 }), NOW)).toBe('unknown');
    expect(providerState(entry({ last_success: null }), NOW)).toBe('unknown');
    expect(providerState(entry({ indicator: null, components: [{ name: 'Claude Code', status: null }] }), NOW)).toBe('unknown');
    expect(providerState(null, NOW)).toBe('unknown');
  });

  it('re-evaluates an in-memory copy at the page clock, so an old "normal" ages to unknown', () => {
    const old = payload(entry(), { now: NOW });
    expect(providerFor(old, 'claude-code', NOW + 600)?.state).toBe('normal');
    expect(providerFor(old, 'claude-code', NOW + 1000)?.state).toBe('unknown');
  });

  it('maps Claude accounts to the Claude page and gives nothing for unchecked services or when disabled', () => {
    const p = payload(entry({ indicator: 'minor' }));
    expect(providerFor(p, 'claude-code:abcdef123456', NOW)?.state).toBe('degraded');
    expect(providerFor(p, 'antigravity', NOW)).toBeNull();
    expect(providerFor({ ...p, enabled: false, providers: [] }, 'claude-code', NOW)).toBeNull();
    expect(providerFor(null, 'claude-code', NOW)).toBeNull();
  });

  it('badges and co-occurrence lines only for a reported problem', () => {
    expect(providerNotice('outage')).toBe('제공사 장애 공지');
    expect(providerNotice('normal')).toBeNull();
    expect(providerNotice('unknown')).toBeNull();
    expect(reportsProblem('unknown')).toBe(false);
    expect(componentText({ name: 'Claude Code', status: null })).toBe('Claude Code 미제공');
    expect(sourceProviderRoute('claude-oauth')).toBe('claude-code');
    expect(sourceProviderRoute('codex-account-usage')).toBe('codex');
    expect(sourceProviderRoute('devin')).toBeNull();
  });

  it('is never stored as an offline copy', () => {
    expect(cacheablePath('/api/collection', 'https://dashboard.test')).toBe(false);
  });
});
