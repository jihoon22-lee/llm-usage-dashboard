import { useEffect, useState } from 'react';
import type { ViewId } from '../components/Header';
import { kstToday } from '../lib/format';
import type { UsageQueryState, UsageSubTab } from '../views/usage/types';

import { readChoice } from '../lib/preferences';

const LEGACY_VIEWS: Record<string, ViewId> = {
  plan: 'quota',
  analysis: 'usage',
  insights: 'reports',
  sources: 'status',
};

const VALID_PERIODS = new Set(['1h', 'today', '7d', '30d', 'all', 'custom']);
const VALID_GRANS = new Set(['hour', 'day', 'week', 'month']);
const VALID_GROUPS = new Set(['provider', 'route', 'model', 'project', 'account', 'effort', 'agent']);
const VALID_COMPARES = new Set(['', 'previous', 'week', 'month']);
const VALID_SUBTABS = new Set<UsageSubTab>(['trend', 'projects', 'efficiency', 'codex']);

export const PERIOD_KEY = 'llmDefaultPeriod';
export function validPeriod(value: unknown): string {
  return typeof value === 'string' && VALID_PERIODS.has(value) && value !== 'custom' ? value : '7d';
}

export function defaultUsageQuery(): UsageQueryState {
  const today = kstToday();
  const period = readChoice(PERIOD_KEY, validPeriod, '7d');
  return {
    period,
    start: today,
    end: today,
    granularity: period === '1h' || period === 'today' ? 'hour' : period === 'all' ? 'week' : 'day',
    group: 'provider',
    scope: '',
    compare: '',
    cumulative: false,
  };
}

function readViewFromUrl(): ViewId {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('view') || '';
  const mapped = LEGACY_VIEWS[raw];
  if (mapped) {
    params.set('view', mapped);
    window.history.replaceState(null, '', `/?${params.toString()}`);
    return mapped;
  }
  if (raw === 'quota' || raw === 'usage' || raw === 'reports' || raw === 'status' || raw === 'overview') {
    return raw;
  }
  return 'overview';
}

export function readUsageQuery(params: URLSearchParams): UsageQueryState {
  const base = defaultUsageQuery();
  const period = params.get('period') || base.period;
  const granularity = params.get('granularity') || (params.has('period') ? 'day' : base.granularity);
  const group = params.get('group') || base.group;
  const compare = params.get('compare') || '';
  const start = params.get('start') || base.start;
  const end = params.get('end') || base.end;
  return {
    period: VALID_PERIODS.has(period) ? period : base.period,
    start: /^\d{4}-\d{2}-\d{2}$/.test(start) ? start : base.start,
    end: /^\d{4}-\d{2}-\d{2}$/.test(end) ? end : base.end,
    granularity: VALID_GRANS.has(granularity) ? granularity : base.granularity,
    group: VALID_GROUPS.has(group) ? group : base.group,
    scope: params.get('scope') || '',
    compare: VALID_COMPARES.has(compare) ? compare : '',
    cumulative: params.get('cumulative') === '1',
  };
}

function readSubTabFromUrl(): UsageSubTab {
  const params = new URLSearchParams(window.location.search);
  const sub = params.get('sub') as UsageSubTab | null;
  return sub && VALID_SUBTABS.has(sub) ? sub : 'trend';
}

export function useUrlState() {
  const [view, setView] = useState<ViewId>(() => readViewFromUrl());
  const [usageSubTab, setUsageSubTab] = useState<UsageSubTab>(() => readSubTabFromUrl());
  const [query, setQuery] = useState<UsageQueryState>(() => readUsageQuery(new URLSearchParams(window.location.search)));

  useEffect(() => {
    const params = new URLSearchParams();
    if (view !== 'overview') params.set('view', view);
    if (view === 'usage') {
      if (query.period !== '7d' || defaultUsageQuery().period !== '7d') params.set('period', query.period);
      if (query.period === 'custom') {
        params.set('start', query.start);
        params.set('end', query.end);
      }
      if (query.granularity !== 'day') params.set('granularity', query.granularity);
      if (query.group !== 'provider') params.set('group', query.group);
      if (query.scope) params.set('scope', query.scope);
      if (query.compare) params.set('compare', query.compare);
      if (query.cumulative) params.set('cumulative', '1');
      if (usageSubTab !== 'trend') params.set('sub', usageSubTab);
    }
    const qs = params.toString();
    const target = qs ? `/?${qs}` : '/';
    if (window.location.pathname + window.location.search !== target) {
      window.history.replaceState(null, '', target);
    }
  }, [view, query, usageSubTab]);

  return { view, setView, usageSubTab, setUsageSubTab, query, setQuery };
}
