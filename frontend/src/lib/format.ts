/**
 * Pure formatting, labels, and quota arithmetic helpers.
 * Mirrors llm_usage/notify.py quota labels 1:1 and is unit-tested in Vitest.
 */

import type {
  ClaudeAccount,
  LimitRow,
  ResourceGrant,
  ResourceRow,
  SourceRow,
  TokenMetrics,
} from './types';

export const NAMES: Record<string, string> = {
  codex: 'OpenAI / Codex',
  'claude-code': 'Anthropic / Claude Code',
  antigravity: 'Google / Antigravity',
  'opencode-go': 'OpenCode Go',
  devin: 'Cognition / Devin',
};

export const ROUTE_NAMES: Record<string, string> = {
  ...NAMES,
  opencode: 'OpenCode',
};

export const SHORT_SERVICE: Record<string, string> = {
  codex: 'Codex',
  'claude-code': 'Claude',
  antigravity: 'Antigravity',
  'opencode-go': 'OpenCode Go',
  devin: 'Devin',
  opencode: 'OpenCode',
};

export const STATUSES: Record<string, string> = {
  fresh: '최근 확인',
  stale: '오래된 값',
  error: '수집 실패',
  unavailable: '미제공',
  ended: '구독 없음',
  ok: '수집 완료',
  partial: '일부 미수집',
  idle: '미사용',
};

export const KIND_NAMES: Record<string, string> = {
  main: '메인',
  sub: '서브 에이전트',
  advisor: 'Advisor',
  fork: '포크',
  unattributed: '미귀속',
};

export const BUCKET_NAMES: Record<string, string> = {
  five_hour: '5시간',
  seven_day: '주간',
  seven_day_opus: 'Opus 주간',
  seven_day_sonnet: 'Sonnet 주간',
  seven_day_oauth_apps: '앱 주간',
  seven_day_cowork: 'Cowork 주간',
  seven_day_omelette: '추가 주간 한도',
  seven_day_overage_included: '추가 포함량 주간',
  rolling: '5시간',
  daily: '일간',
  weekly: '주간',
  monthly: '월간',
};

export const SCOPE_LABELS: Record<string, string> = {
  route: '서비스',
  provider: '제작사',
  model: '모델',
  project: '프로젝트',
  account: '계정',
};

export const RESIDUAL = '/account-residual';
export const RESIDUAL_DEFAULT = '로컬 미기록';

export const ROUTE_SLOTS: Record<string, number> = {
  codex: 0,
  'claude-code': 1,
  devin: 2,
  antigravity: 3,
  opencode: 4,
  'opencode-go': 5,
};

export const PROVIDER_SLOTS: Record<string, number> = {
  OpenAI: 0,
  Anthropic: 1,
  Cognition: 2,
  Google: 3,
};

let claudeAccountList: ClaudeAccount[] = [];
let claudeAccountLabels: Record<string, string> = {};
let antigravityAccountList: ClaudeAccount[] = [];
let antigravityAccountLabels: Record<string, string> = {};
let residualName = RESIDUAL_DEFAULT;

export function setClaudeAccounts(list: ClaudeAccount[] | undefined): boolean {
  const before = JSON.stringify(claudeAccountLabels);
  claudeAccountList = Array.isArray(list) ? list : [];
  claudeAccountLabels = multiClaude()
    ? Object.fromEntries(claudeAccountList.map((a) => [a.route, a.label]))
    : {};
  return JSON.stringify(claudeAccountLabels) !== before;
}

export function multiClaude(): boolean {
  return claudeAccountList.some((a) => a.route !== 'claude-code');
}

export function getClaudeAccounts(): ClaudeAccount[] {
  return claudeAccountList;
}

export function setAntigravityAccounts(list: ClaudeAccount[] | undefined): boolean {
  const before = JSON.stringify(antigravityAccountLabels);
  antigravityAccountList = Array.isArray(list) ? list : [];
  antigravityAccountLabels = multiAntigravity()
    ? Object.fromEntries(antigravityAccountList.map((a) => [a.route, a.label]))
    : {};
  return JSON.stringify(antigravityAccountLabels) !== before;
}

export function multiAntigravity(): boolean {
  return antigravityAccountList.some((a) => a.route !== 'antigravity');
}

export function getAntigravityAccounts(): ClaudeAccount[] {
  return antigravityAccountList;
}

export function claudeAccountHomeText(acct: ClaudeAccount | undefined): string {
  if (!acct?.homes?.length) return '';
  return acct.homes
    .map((h) =>
      h.kind === 'wsl'
        ? `WSL${h.name ? `(${h.name})` : ''}`
        : h.kind === 'windows'
          ? 'Windows'
          : h.kind === 'zerosub'
            ? `Paseo zerosub${h.name ? `(${h.name})` : ''}`
            : h.kind === 'default'
              ? `기본${h.name ? `(${h.name})` : ''}`
              : h.name || 'Linux'
    )
    .join(' · ');
}

export function setResidualName(name: string | null | undefined): void {
  residualName = typeof name === 'string' && name.trim() ? name.trim() : RESIDUAL_DEFAULT;
}

export function residualText(v: string): string {
  return v === RESIDUAL ? residualName : v;
}

export function familyOf(route: string): string {
  if (typeof route !== 'string') return route;
  if (route.startsWith('claude-code')) return 'claude-code';
  if (route.startsWith('antigravity')) return 'antigravity';
  return route;
}

export function accountLabel(route: string): string | null {
  if (route === 'claude-code:unknown') return '계정 미확인';
  return claudeAccountLabels[route] || antigravityAccountLabels[route] || null;
}

export function serviceFull(route: string): string {
  const fam = familyOf(route);
  const base = ROUTE_NAMES[fam] || route;
  const label = fam === 'claude-code' || fam === 'antigravity' ? accountLabel(route) : null;
  return label ? `${base} · ${label}` : base;
}

export function serviceShort(route: string, label?: string | null): string {
  const fam = familyOf(route);
  const base = SHORT_SERVICE[fam] || route;
  const name = label ?? accountLabel(route);
  return (fam === 'claude-code' || fam === 'antigravity') && name ? `${base}(${name})` : base;
}

export function fmt(v: number | null | undefined): string {
  return Number(v || 0).toLocaleString('ko-KR');
}

export function compact(v: number | null | undefined): string {
  return Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 }).format(v || 0);
}

export function fmtBytes(bytes: number | null | undefined): string {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function amountText(v: number | null | undefined, unit: string): string {
  const n = Number(v);
  if (v == null || !Number.isFinite(n)) return '—';
  const digits =
    unit === 'count' || unit === 'KRW' || unit === 'JPY' || (unit === 'credit' && Math.abs(n) >= 100) ? 0 : 2;
  return n.toLocaleString('ko-KR', { maximumFractionDigits: digits });
}

export function shortId(id: string | null | undefined): string {
  const s = String(id ?? '');
  return s.length > 12 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s;
}

export function when(t: number | null | undefined): string {
  if (!t) return '확인 기록 없음';
  return new Date(t * 1000).toLocaleString('ko-KR', {
    timeZone: 'Asia/Seoul',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function left(s: number | null | undefined): string {
  if (s == null) return '초기화 정보 미제공';
  if (s <= 0) return '초기화 경과 · 재확인 대기';
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  return `${days ? `${days}일 ` : ''}${hours}시간 ${mins}분 남음`;
}

export function soon(s: number | null | undefined): string {
  if (s == null) return '미제공';
  if (s <= 0) return '재확인 대기';
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}분`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분`;
  return `${Math.floor(s / 86400)}일 ${Math.floor((s % 86400) / 3600)}시간`;
}

export function kstToday(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now));
}

export function settlementPrice(subscriptions: { monthly_usd: number | null }[]): number | null {
  if (!subscriptions.length) return null;
  let total = 0;
  for (const row of subscriptions) {
    if (row.monthly_usd == null) return null;
    total += row.monthly_usd;
  }
  return total;
}

export function usd(v: number | null | undefined): string {
  if (v == null) return '—';
  if (v > 0 && v < 0.01) return '<$0.01';
  return '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 });
}

export function percent(v: number | null | undefined): string {
  return v == null ? '—' : `${Number(v).toFixed(1)}%`;
}

/**
 * Even-use comparison of a quota window, as the server computed it for the reading: the
 * text line and where even use would leave the remaining bar. Not a forecast; null when
 * the server gave none (short, stale, unused, blocked or model-only windows).
 */
export function evenUse(
  baseline: { elapsed_percent: number; used_percent: number } | null | undefined
): { text: string; title: string; marker: number } | null {
  if (!baseline) return null;
  const elapsed = Number(baseline.elapsed_percent);
  const used = Number(baseline.used_percent);
  if (!Number.isFinite(elapsed) || !Number.isFinite(used)) return null;
  const marker = Math.max(0, Math.min(100, 100 - elapsed));
  return {
    text: `경과 ${Math.round(elapsed)}% · 사용 ${Math.round(used)}%`,
    title: `확인 시각 기준으로 이 창의 ${elapsed.toFixed(1)}%가 지났고 한도의 ${used.toFixed(1)}%를 썼습니다. 고르게 썼다면 잔여 ${marker.toFixed(1)}%(막대의 눈금)입니다. 예측이 아닙니다.`,
    marker,
  };
}

export function pctChange(v: number | null | undefined): string {
  return v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(0)}%`;
}

export function total(v: Partial<TokenMetrics> | null | undefined): number {
  if (!v) return 0;
  return (
    v.total_tokens ??
    (v.uncached_input || 0) + (v.cached_input || 0) + (v.output || 0) + (v.cache_creation || 0)
  );
}

export function reasoningKnown(v: Partial<TokenMetrics>): boolean {
  return (v.reasoning_observed || 0) > 0 || (v.reasoning || 0) > 0;
}

export function cacheTTLText(v: Partial<TokenMetrics>): string {
  return [
    v.cache_ttl_observed || v.cache_creation_5m ? `5분 ${compact(v.cache_creation_5m)}` : '',
    v.cache_ttl_observed || v.cache_creation_1h ? `1시간 ${compact(v.cache_creation_1h)}` : '',
    v.cache_creation_unknown ? `TTL 미확인 ${compact(v.cache_creation_unknown)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function agyBucket(bucket: string): { family: string; window: string; suffix: string } | null {
  const m = /^(gemini|3p)(?:-([a-z0-9-]+?))?-(5h|weekly)(?:-(\d+))?$/.exec(bucket || '');
  if (!m) return null;
  return {
    family: m[1] === '3p' ? '3rd party' : 'Gemini',
    window: m[3] === '5h' ? '5시간' : '주간',
    suffix: [m[2], m[4]].filter(Boolean).join(' '),
  };
}

export function bucketName(r: Pick<LimitRow, 'route' | 'bucket' | 'display_name'>): string {
  const agy = familyOf(r.route) === 'antigravity' ? agyBucket(r.bucket) : null;
  if (agy) return agy.family + (agy.suffix ? ` ${agy.suffix}` : '');
  const mapped = BUCKET_NAMES[r.bucket];
  if (mapped) return mapped;
  if (r.display_name && r.display_name !== r.bucket) return r.display_name;
  const model = /^seven_day_([a-z0-9]+(?:_[a-z0-9]+)*)$/.exec(r.bucket || '');
  if (model?.[1]) {
    return (
      model[1]
        .split('_')
        .map((w) => (w[0] ? w[0].toUpperCase() + w.slice(1) : ''))
        .join(' ') + ' 주간'
    );
  }
  return r.display_name || r.bucket;
}

export function modelQuota(r: Pick<LimitRow, 'route' | 'bucket' | 'scope'>): boolean {
  return (
    ['model', 'unknown'].includes(r.scope?.role || '') ||
    (r.route === 'codex' && r.bucket.includes(' · ') && r.bucket.split(' · ')[0] !== 'codex') ||
    (familyOf(r.route) === 'claude-code' && r.bucket.startsWith('seven_day_'))
  );
}

export function quotaLabel(r: Pick<LimitRow, 'route' | 'bucket' | 'display_name' | 'account_label'>): string {
  const agy = familyOf(r.route) === 'antigravity' ? agyBucket(r.bucket) : null;
  if (agy) {
    const sv = serviceShort(r.route, r.account_label);
    return `${sv} ${agy.window} ${agy.family}${agy.suffix ? ` ${agy.suffix}` : ''}`;
  }
  const sv = SHORT_SERVICE[familyOf(r.route)] || r.route;
  const bn = bucketName(r);
  return bn.startsWith(sv) ? bn : `${serviceShort(r.route, r.account_label)} ${bn}`;
}

export function quotaValue(r: Pick<LimitRow, 'remaining' | 'blocked_by'>): string {
  return r.blocked_by ? '사용 불가' : percent(r.remaining);
}

export function usable(r: Pick<LimitRow, 'remaining' | 'blocked_by'>): number {
  return r.blocked_by ? 0 : r.remaining ?? 0;
}

export function levelOf(v: number, low = 15): 'ok' | 'mid' | 'low' {
  return v <= low ? 'low' : v <= 50 ? 'mid' : 'ok';
}

export function agyWindows(rows: LimitRow[]): { h5: LimitRow[]; wk: LimitRow[]; other: LimitRow[] } {
  const pick = (win: string) =>
    rows
      .filter((r) => agyBucket(r.bucket)?.window === win)
      .sort(
        (a, b) =>
          Number(agyBucket(a.bucket)?.family !== 'Gemini') - Number(agyBucket(b.bucket)?.family !== 'Gemini')
      );
  return {
    h5: pick('5시간'),
    wk: pick('주간'),
    other: rows.filter((r) => !agyBucket(r.bucket)),
  };
}

export interface AgyFamilyGroup {
  family: string;
  shortName: string;
  rows: LimitRow[];
  tightest: LimitRow | null;
}

export function agyFamilies(rows: LimitRow[]): AgyFamilyGroup[] {
  const winRank = (w: string) => (w === '5시간' ? 0 : w === '주간' ? 1 : 2);
  const buckets = new Map<string, LimitRow[]>();
  const other: LimitRow[] = [];
  for (const r of rows) {
    if (isArchivedRow(r) || modelQuota(r)) continue;
    const info = agyBucket(r.bucket);
    if (!info) {
      other.push(r);
      continue;
    }
    const list = buckets.get(info.family) || [];
    list.push(r);
    buckets.set(info.family, list);
  }
  const order = ['Gemini', '3rd party', ...[...buckets.keys()].filter((k) => k !== 'Gemini' && k !== '3rd party')];
  const groups: AgyFamilyGroup[] = [];
  for (const family of order) {
    const list = buckets.get(family);
    if (!list?.length) continue;
    const sorted = [...list].sort((a, b) => {
      const wa = agyBucket(a.bucket)?.window || '';
      const wb = agyBucket(b.bucket)?.window || '';
      return winRank(wa) - winRank(wb) || a.bucket.localeCompare(b.bucket);
    });
    groups.push({
      family,
      shortName: family === '3rd party' ? '3P' : family,
      rows: sorted,
      tightest: quotaObservation(sorted),
    });
  }
  if (other.length) {
    groups.push({
      family: '기타',
      shortName: '기타',
      rows: other,
      tightest: quotaObservation(other),
    });
  }
  return groups;
}

export function isArchivedRow(row: LimitRow): boolean {
  return Boolean(row.retired || row.previous_account || row.omitted_latest);
}

export function quotaObservation(rows: LimitRow[]): LimitRow | null {
  return availability(rows) ?? availability(rows, 'stale');
}

export function availability(rows: LimitRow[], status: 'fresh' | 'stale' = 'fresh'): LimitRow | null {
  const pickTightest = (list: LimitRow[]) =>
    list.reduce((a, b) => {
      const ua = usable(a);
      const ub = usable(b);
      if (ub !== ua) return ub < ua ? b : a;
      // Tie-breaker: prefer the actually exhausted root bucket over a bucket blocked by it
      if (a.blocked_by && !b.blocked_by) return b;
      return a;
    });
  const common = rows.filter((r) =>
    r.status === status && !modelQuota(r) && !isArchivedRow(r) && r.remaining != null
  );
  return common.length ? pickTightest(common) : null;
}

const PRIOR_NAMES: Record<string, string> = {
  '1h': '직전 1시간',
  today: '어제',
  '7d': '직전 7일',
  '30d': '직전 30일',
};

export function priorChange(
  prior: { mode: string; running: boolean; complete: boolean } | null | undefined,
  period: string,
  current: number | null | undefined,
  previous: number | null | undefined,
  label?: string
): string {
  if (!prior) return '';
  const name =
    (label ||
      (prior.mode === 'week'
        ? '7일 전'
        : prior.mode === 'month'
          ? '28일 전'
          : PRIOR_NAMES[period] || '직전 기간')) + (prior.running ? ' 같은 시점' : '');
  if (!prior.complete) return `${name} 기록 부족`;
  if (previous == null || current == null) return '';
  if (!previous) return `${name} 사용 없음`;
  const ratio = current / previous;
  if (ratio >= 100) return `${name} 대비 100배 이상`;
  if (ratio >= 2) return `${name} 대비 ${ratio.toFixed(1)}배`;
  const d = (ratio - 1) * 100;
  return `${name} 대비 ${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(1)}%`;
}

export function budgetState(
  usage: { tokens?: number; cost?: number | null } | undefined,
  budget: { tokens?: number | null; usd?: number | null }
): { ratio: number; text: string; level: 'ok' | 'mid' | 'low' } {
  const parts: { ratio: number; text: string }[] = [];
  if (budget.tokens) {
    parts.push({
      ratio: (usage?.tokens || 0) / budget.tokens,
      text: `${compact(usage?.tokens || 0)}/${compact(budget.tokens)} 토큰`,
    });
  }
  if (budget.usd) {
    parts.push(
      usage?.cost == null
        ? { ratio: 0, text: '비용 미산정' }
        : { ratio: usage.cost / budget.usd, text: `${usd(usage.cost)}/${usd(budget.usd)}` }
    );
  }
  const ratio = Math.max(0, ...parts.map((p) => p.ratio));
  return {
    ratio,
    text: parts.map((p) => p.text).join(' · '),
    level: ratio >= 1 ? 'low' : ratio >= 0.8 ? 'mid' : 'ok',
  };
}

export function scopeText(scope: string): string {
  const i = scope.indexOf(':');
  if (i < 0) return scope;
  const kind = scope.slice(0, i);
  const value = scope.slice(i + 1);
  const name =
    kind === 'route'
      ? ROUTE_NAMES[value] || value
      : kind === 'account'
        ? accountLabel(value) || value
        : value;
  return `${SCOPE_LABELS[kind] || kind}: ${name}`;
}

export function sourceBase(name: string): string {
  return String(name || '').replace(/:[0-9a-f]{12}$/, '');
}

const CODEX_SOURCE_NAMES: Record<string, string> = {
  'codex-activity': 'Codex 작업 목록',
  'codex-consumption-daily': 'Codex 일별 한도 소비',
  'codex-consumption-threads': 'Codex 작업별 한도 소비',
};

export function sourceName(name: string): string {
  const mapped = CODEX_SOURCE_NAMES[name];
  if (mapped) return mapped;
  const m = /^(.*):([0-9a-f]{12})$/.exec(name || '');
  if (!m?.[1] || !m[2]) return name;
  const isAgy = /antigravity/i.test(m[1]);
  const label = accountLabel((isAgy ? 'antigravity:' : 'claude-code:') + m[2]);
  return label ? `${m[1]} · ${label}` : name;
}

const SOURCE_GROUPS: [string, RegExp][] = [
  ['Claude', /claude/i],
  ['Codex', /codex/i],
  ['Antigravity', /antigravity/i],
  ['Devin', /devin/i],
  ['OpenCode', /opencode/i],
  ['Aside', /aside/i],
  ['운영', /^(수집기|일일 백업|원본 대조|외부 알림|웹 설정|데이터베이스|hook-scripts)$/],
  ['내부 작업', /^(normalization|session-backfill)$/],
];

export function sourceGroup(name: string): string {
  return (SOURCE_GROUPS.find(([, re]) => re.test(name)) || ['기타'])[0];
}

const OPS_SOURCES = new Set(['수집기', '일일 백업', '원본 대조']);

function activeSource(s: SourceRow): boolean {
  const base = sourceBase(s.name);
  return (
    base.endsWith('-records') ||
    base.endsWith('-oauth') ||
    base.startsWith('WSL ') ||
    base.startsWith('Windows ')
  );
}

export function sourceProblems(
  sources: SourceRow[] | undefined,
  now = Date.now() / 1000
): { action: SourceRow[]; retry: SourceRow[]; collectorDown: boolean } {
  const list = sources || [];
  const collector = list.find((s) => s.name === '수집기');
  const collectorDown = !!collector && collector.status !== 'ok';
  const action: SourceRow[] = [];
  const retry: SourceRow[] = [];
  for (const s of list) {
    if (OPS_SOURCES.has(s.name)) {
      if (s.status === 'stale' || s.status === 'error' || (s === collector && collectorDown)) action.push(s);
    } else if (s.status === 'error') {
      (!s.last_success || now - s.last_success >= 1800 ? action : retry).push(s);
    } else if (s.status === 'stale' && activeSource(s)) {
      (collectorDown ? retry : action).push(s);
    }
  }
  return { action, retry, collectorDown };
}

export function groupSlots(group: string, labels: string[]): Record<string, number> {
  if (group === 'provider') return { ...PROVIDER_SLOTS };
  if (group !== 'route' && group !== 'account') return {};
  const out: Record<string, number> = { ...ROUTE_SLOTS };
  const used = new Set(Object.values(out));
  let next = 0;
  const byName = (a: string, b: string) => (accountLabel(a) || a).localeCompare(accountLabel(b) || b) || a.localeCompare(b);
  const extra = (list: string[]) =>
    [...new Set(list)]
      .filter((l) => (familyOf(l) === 'claude-code' || familyOf(l) === 'antigravity') && out[l] == null)
      .sort(byName);
  const known =
    group === 'account'
      ? extra([...claudeAccountList.map((a) => a.route), ...antigravityAccountList.map((a) => a.route)])
      : [];
  for (const label of [...known, ...extra(labels)]) {
    if (out[label] != null) continue;
    while (used.has(next)) next++;
    out[label] = next;
    used.add(next);
  }
  return out;
}

export function niceStep(max: number): number {
  const rough = Math.max(max, 1) / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (mag * m >= rough) return mag * m;
  }
  return mag * 10;
}

export function rankLevels(values: number[]): (v: number) => number {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  return (v: number) => {
    if (!(v > 0)) return 0;
    if (!sorted.length) return 5;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((sorted[mid] ?? 0) <= v) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(1, Math.ceil((lo / sorted.length) * 5));
  };
}

export function weekName(start: string, now = Date.now() / 1000): string {
  const monday = new Date(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(now * 1000)) + 'T00:00:00Z'
  );
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) - 7);
  return start === monday.toISOString().slice(0, 10)
    ? '지난주'
    : `${Number(start.slice(5, 7))}월 ${Number(start.slice(8, 10))}일 주`;
}

export function seriesDisplayLabel(label: string, group: string): string {
  if (label === RESIDUAL) return residualName;
  if (group === 'route') return ROUTE_NAMES[label] || label;
  if (group === 'account') return serviceFull(label);
  if (group === 'agent') return KIND_NAMES[label] || label;
  if (label === 'Unknown' || label === 'Other') return '제작사 미확인';
  return label;
}

export const RESOURCE_STATUS_LABELS: Record<string, string> = {
  fresh: '자동 확인',
  manual: '수동 기록',
  stale: '오래된 값',
  error: '확인 실패',
  unavailable: '미제공',
  conflict: '값 충돌',
  expired: '만료됨',
  ended: '구독 종료',
  previous_account: '이전 계정',
};

export const RESOURCE_SCOPE_LABELS: Record<string, string> = {
  subscription: '구독 추가 사용',
  cloud: '클라우드 전용',
  api: 'API 선불',
  five_hour: '5시간 창',
  weekly: '주간 창',
  model: '특정 모델',
  buckets: '지정 한도 창',
  unknown: '범위 미상',
};

export const ORIGIN_LABELS: Record<string, string> = {
  local: '로컬 기록',
  supplemental: '계정 보완 집계',
  telemetry: '상태줄/텔레메트리',
  aside: 'Aside',
  residual: '계정 합계 차이',
  cloud: '클라우드',
};

export const NOTIFY_LOG_STATUS_LABELS: Record<string, { label: string; cls: string }> = {
  sent: { label: '전송 완료', cls: 'badge-ok' },
  partial: { label: '일부 실패', cls: 'badge-mid' },
  held: { label: '방해 금지 보류', cls: 'badge-neutral' },
  failed: { label: '전송 실패', cls: 'badge-low' },
  expired: { label: '유효 만료', cls: 'badge-neutral' },
};

export function kstDateInput(ts: number | null | undefined): string {
  if (!ts) return '';
  return kstToday(ts * 1000);
}

export function formatDateTimeKst(ts: number | null | undefined): string {
  if (!ts) return '기한 없음';
  const d = new Date(ts * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}.${get('month')}.${get('day')} ${get('hour')}:${get('minute')}`;
}

export function beforeReset(value: number | { avg: number } | null | undefined) {
  return percent(typeof value === 'number' ? value : value?.avg);
}

export function formatHours(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value <= 0) return '0분';
  if (value < 1) return `${Math.max(1, Math.round(value * 60))}분`;
  return `${value.toFixed(1).replace(/\.0$/, '')}시간`;
}

export function secondsToResetOf(row: LimitRow, now = Date.now() / 1000): number | null {
  if (row.resets != null && row.resets > 0) return row.resets - now;
  if (row.seconds_to_reset != null) return row.seconds_to_reset;
  if (row.seconds_left != null) return row.seconds_left;
  return null;
}

function unusedAntigravityWindow(row: LimitRow): boolean {
  return familyOf(row.route) === 'antigravity' && row.remaining === 100 && row.resets === 0 && !row.scope?.reset_unparsed;
}

export function resetCountdownText(row: LimitRow, now = Date.now() / 1000): string {
  const sec = secondsToResetOf(row, now);
  if (sec != null) return left(sec);
  if (row.scope?.reset_unparsed) return '초기화 시각 해석 실패';
  if (unusedAntigravityWindow(row)) {
    return '미사용 (사용 시 초기화 시작)';
  }
  return '초기화 정보 미제공';
}

export function shortResetText(row: LimitRow, now = Date.now() / 1000): string {
  const sec = secondsToResetOf(row, now);
  if (sec != null) return sec <= 0 ? '초기화 경과 · 재확인 대기' : `${soon(sec)} 후 초기화`;
  if (row.scope?.reset_unparsed) return '초기화 시각 해석 실패';
  if (unusedAntigravityWindow(row)) {
    return '미사용';
  }
  return '초기화 미제공';
}

export function hhmmKst(t: number | null | undefined): string {
  if (!t) return '';
  return new Date(t * 1000).toLocaleTimeString('ko-KR', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function blockedByText(row: LimitRow, now = Date.now() / 1000): string | null {
  if (!row.blocked_by) return null;
  if (typeof row.blocked_by === 'string') {
    const bName = bucketName({ route: row.route, bucket: row.blocked_by });
    return `${bName} 소진으로 사용 불가`;
  }
  const bName = bucketName({ route: row.route, bucket: row.blocked_by.bucket });
  const rem =
    row.blocked_by.resets != null
      ? row.blocked_by.resets - now
      : (row.blocked_by.seconds_to_reset ?? null);
  return `${bName} 소진으로 사용 불가${rem != null ? ` · ${soon(rem)} 후 해제` : ''}`;
}

export interface ResourceExpiryInfo {
  expires: number | null;
  soonestGrant: ResourceGrant | null;
  activeGrants: ResourceGrant[];
  expiredGrants: ResourceGrant[];
  hasKnownExpiry: boolean;
  isPartial: boolean;
}

export function resourceSoonestExpiry(res: ResourceRow, now = Date.now() / 1000): ResourceExpiryInfo {
  if (Array.isArray(res.grants) && res.grants.length > 0) {
    const activeGrants = res.grants.filter(
      (g) => (g.amount ?? 0) > 0 && (g.expires == null || g.expires > now)
    );
    const expiredGrants = res.grants.filter((g) => g.expires != null && g.expires <= now);
    const futureExpiring = activeGrants
      .filter((g) => g.expires != null)
      .sort((a, b) => (a.expires ?? Infinity) - (b.expires ?? Infinity));
    const soonestGrant = futureExpiring[0] ?? null;
    const expires =
      soonestGrant?.expires ??
      (expiredGrants.length > 0 && activeGrants.length === 0
        ? Math.max(...expiredGrants.map((g) => g.expires!))
        : null);
    return {
      expires,
      soonestGrant,
      activeGrants,
      expiredGrants,
      hasKnownExpiry: soonestGrant != null || expiredGrants.length > 0,
      isPartial:
        activeGrants.length > 1 ||
        activeGrants.some((g) => g.expires == null) ||
        Boolean(res.expiry_is_partial),
    };
  }
  return {
    expires: res.expires ?? null,
    soonestGrant: null,
    activeGrants: [],
    expiredGrants: [],
    hasKnownExpiry: res.expires != null,
    isPartial: Boolean(res.expiry_is_partial),
  };
}

export interface ExpiringResourceAlert {
  resource: ResourceRow;
  expires: number;
  secondsLeft: number;
  grantAmount: number | null;
}

export function expiringResources(
  items: ResourceRow[] | undefined,
  now = Date.now() / 1000,
  withinSeconds = 86400
): ExpiringResourceAlert[] {
  const alerts: ExpiringResourceAlert[] = [];
  for (const res of items || []) {
    if (res.allowance) continue;
    if (res.active_account === false || res.status === 'previous_account' || res.status === 'ended') continue;
    if (res.effective === false || res.status === 'expired') continue;
    const info = resourceSoonestExpiry(res, now);
    if (info.expires == null) continue;
    const rem = info.expires - now;
    if (rem <= 0 || rem > withinSeconds) continue;
    if (res.kind === 'reset') {
      if (res.grants?.length && info.activeGrants.length === 0) continue;
      if (!res.grants?.length && (res.amount ?? 0) <= 0) continue;
    } else if ((res.amount ?? 0) <= 0) {
      continue;
    }
    alerts.push({
      resource: res,
      expires: info.expires,
      secondsLeft: rem,
      grantAmount: info.soonestGrant?.amount ?? res.amount,
    });
  }
  return alerts.sort((a, b) => a.expires - b.expires);
}

export function partitionResources(
  items: ResourceRow[] | undefined,
  now = Date.now() / 1000
): { primary: ResourceRow[]; reference: ResourceRow[] } {
  const primary: ResourceRow[] = [];
  const reference: ResourceRow[] = [];
  for (const res of items || []) {
    const info = resourceSoonestExpiry(res, now);
    const isZeroReset =
      res.kind === 'reset' &&
      ((res.grants && res.grants.length > 0 && info.activeGrants.length === 0) ||
        (!res.grants?.length && res.amount === 0));
    const isZeroCredit = res.kind !== 'reset' && res.amount === 0;
    const isPastConfirmedExpiry =
      info.expires != null && info.expires <= now && !info.isPartial;
    const isRef =
      Boolean(res.allowance) ||
      res.active_account === false ||
      res.status === 'previous_account' ||
      res.status === 'ended' ||
      res.effective === false ||
      res.status === 'expired' ||
      isPastConfirmedExpiry ||
      isZeroReset ||
      isZeroCredit;
    if (isRef) reference.push(res);
    else primary.push(res);
  }
  const sortKey = (r: ResourceRow) => {
    const exp = resourceSoonestExpiry(r, now).expires;
    return exp != null && exp > now ? exp : Number.MAX_SAFE_INTEGER;
  };
  primary.sort((a, b) => sortKey(a) - sortKey(b) || a.route.localeCompare(b.route) || a.label.localeCompare(b.label));
  return { primary, reference };
}

export function unitLabel(unit: string | null | undefined): string {
  if (!unit || unit === 'minor') return '';
  if (unit === 'count') return '회';
  return unit;
}

export function antigravityStaleHint(
  sources: SourceRow[] | undefined,
  quotaChecked: number | null | undefined
): string | null {
  if (!sources?.length) return null;
  const byName = new Map(sources.map((s) => [s.name, s]));
  const rec = byName.get('antigravity-records');
  const tok = byName.get('antigravity-tokens');
  const app = byName.get('antigravity-app');
  const parts: string[] = [];
  if (rec?.status === 'ok' && rec.checked) {
    parts.push(`사용량 대화 DB는 ${when(rec.checked)}까지 정상 수집 중`);
  }
  if (tok?.checked && (!quotaChecked || tok.checked > quotaChecked)) {
    parts.push(`최근 상태줄 수신(${when(tok.checked)})에 한도 값이 비어 있어 이전 한도를 유지 중`);
  } else if (app?.status === 'unavailable') {
    parts.push('Antigravity 2.34+ 앱은 상태줄 훅 호출 시 한도가 갱신됩니다');
  }
  return parts.length ? parts.join(' · ') : null;
}
