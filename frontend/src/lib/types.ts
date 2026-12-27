export interface TokenMetrics {
  uncached_input: number;
  cached_input: number;
  output: number;
  cache_creation: number;
  reasoning?: number;
  cache_creation_5m?: number;
  cache_creation_1h?: number;
  cache_creation_unknown?: number;
  cache_ttl_observed?: number;
  cache_ttl_conflict?: number;
  reasoning_observed?: number;
  advisor_calls?: number;
  total_tokens?: number;
  recorded_tokens?: number;
  supplemental_tokens?: number;
  unclassified_tokens?: number;
  residual_tokens?: number;
  requests?: number;
  cost?: number | null;
  unpriced?: number;
}

export interface SourceRow {
  name: string;
  checked: number | null;
  status: string;
  detail: string;
  last_success?: number | null;
  record_route?: string;
  failure_kind?: string;
  retry_at?: number | null;
  stale?: boolean;
}

export type ProviderState = 'normal' | 'degraded' | 'outage' | 'maintenance' | 'unknown';

/** A status page component; status null means it was not in the response. */
export interface ProviderComponent {
  name: string;
  status: string | null;
}

export interface ProviderIncident {
  name: string | null;
  status: string | null;
  impact: string | null;
  updated_at: string | null;
}

export interface ProviderStatusEntry {
  route: string;
  provider: string;
  page: string;
  state: ProviderState;
  checked: number | null;
  last_success: number | null;
  error: string | null;
  indicator: string | null;
  description: string | null;
  components: ProviderComponent[];
  other: ProviderComponent[];
  /** null: the page publishes no incidents list (not the same as none). */
  incidents: ProviderIncident[] | null;
}

/** `/api/collection`'s provider_status: the stored result of the collector's last check. */
export interface ProviderStatusPayload {
  enabled: boolean;
  now: number;
  stale_after: number;
  providers: ProviderStatusEntry[];
}

export interface RefreshFollowUp {
  request_id: number;
  status: 'pending' | 'completed' | 'partial' | 'failed' | 'interrupted';
  started: number;
  finished: number | null;
}

export interface CollectionStatusResponse {
  follow_up: RefreshFollowUp | null;
  collector: Record<string, unknown>;
  backup: Record<string, unknown>;
  verify: Record<string, unknown>;
  telemetry: Record<string, unknown>;
  requested: number;
  completed: number;
  request_id: number;
  completed_id: number;
  provider_status: ProviderStatusPayload;
}

export interface ClaudeAccount {
  route: string;
  label: string;
  homes?: { kind: string; name?: string }[];
  ended?: boolean;
}

export interface LimitTrend {
  window_minutes: number;
  available: boolean;
  reason?: string;
  start?: number;
  end?: number;
  observed_minutes?: number;
  start_remaining?: number;
  end_remaining?: number;
  decrease_pp?: number;
  per_hour?: number;
}

export interface LimitHistoryPoint {
  checked: number;
  remaining: number | null;
  resets: number | null;
  break_before?: boolean;
  break_reason?: string | null;
}

export interface LimitDecreaseRow {
  time: number;
  decrease_pp: number | null;
  observed_minutes: number;
  intervals: number;
}

export interface LimitBlockedBy {
  bucket: string;
  resets?: number | null;
  seconds_to_reset?: number | null;
}

export interface LimitWindowSummary {
  start?: number | null;
  end?: number | null;
  tokens?: number;
  requests?: number;
  complete?: boolean;
}

/** Share of the window passed and of the quota used at the reading (windows longer than a day). */
export interface LimitBaseline {
  elapsed_percent: number;
  used_percent: number;
}

export interface LimitEventRow {
  kind?: string;
  ts?: number;
  resets?: number | null;
  remaining?: number | null;
}

export interface QuotaEvents {
  days: number;
  exhausted: number;
  last_exhausted: number | null;
  recent: LimitEventRow[];
}

export interface LimitRow {
  route: string;
  bucket: string;
  remaining: number | null;
  resets: number | null;
  reset_kst?: string | null;
  checked: number | null;
  source?: string | null;
  family?: string;
  account_epoch?: string | null;
  last_attempt?: number | null;
  user_ended?: boolean;
  stale?: boolean;
  not_applicable?: boolean;
  window_seconds?: number | null;
  detail?: string;
  status: string;
  seconds_to_reset?: number | null;
  seconds_left?: number | null;
  display_name?: string | null;
  account_label?: string | null;
  blocked_by?: string | LimitBlockedBy | null;
  note?: string | null;
  retired?: boolean;
  previous_account?: boolean;
  omitted_latest?: boolean;
  identity_verified?: boolean;
  scope?: {
    role?: string;
    group?: string;
    label?: string;
    identity_unverified?: boolean;
    locked?: boolean;
    reset_unparsed?: boolean;
    /** Antigravity: the provider says this window is not being applied now. */
    provider_disabled?: boolean;
  };
  window?: LimitWindowSummary | null;
  baseline?: LimitBaseline | null;
  events?: QuotaEvents | null;
  history?: LimitHistoryPoint[];
  history_source?: string | null;
  trends?: LimitTrend[];
  decreases?: LimitDecreaseRow[];
}

export interface ResourceGrant {
  id: string;
  amount: number;
  expires?: number | null;
  starts?: number | null;
  scope?: string | null;
  targets?: string[] | null;
  usable?: boolean | null;
  requires_limit?: boolean | null;
  paused?: boolean | null;
  status?: string | null;
}

export interface ResourceUsageConditions {
  enabled?: boolean | null;
  spend_remaining?: number | null;
  spend_unlimited?: boolean | null;
  checked?: number | null;
  ttl?: number | null;
}

export interface ResourceRow {
  id: string;
  route: string;
  kind: 'usage_credit' | 'api_credit' | 'reset' | string;
  origin?: 'manual' | 'auto' | string;
  label: string;
  unit: string;
  amount: number | null;
  reported_total?: number | null;
  scope?: string | null;
  model?: string | null;
  expires?: number | null;
  expiry_known?: boolean;
  expiry_is_partial?: boolean;
  grants?: ResourceGrant[];
  details_known?: boolean;
  cooldown_until?: number | null;
  allowance?: boolean;
  limit?: number | null;
  spent?: number | null;
  period_reset?: number | null;
  rate_per_hour?: number | null;
  usage_conditions?: ResourceUsageConditions | null;
  observation?: string | null;
  check_url?: string | null;
  active_account?: boolean;
  duplicate_of?: string | null;
  effective?: boolean;
  conflicts_with_auto?: boolean;
  checked?: number | null;
  revision?: number;
  status?: string;
  enabled?: boolean | null;
  spend_remaining?: number | null;
  spend_unlimited?: boolean | null;
  auto_reload?: boolean | null;
  linked_id?: string | null;
}

export interface LimitsResponse {
  limits: LimitRow[];
  resources: { accounts?: unknown[]; items?: ResourceRow[] } | ResourceRow[];
  sources: SourceRow[];
  claude_accounts: ClaudeAccount[];
  antigravity_accounts: ClaudeAccount[];
  quota_policies: Record<string, unknown>;
  history_days: number;
  retention_days: number;
  low_percent: number;
  quota_hide_days: number;
  stale_seconds: number;
  unused_percent: number;
  unused_hours: number;
  now: number;
  collected_at: number | null;
}

export interface RecordHealth {
  status: string;
  last_success: number | null;
  checked: number | null;
  verification: string;
  verified_at: number | null;
}

export interface OverviewPeriod {
  unpriced_tokens?: number | null;
  start: string;
  end_exclusive: string;
  tokens: number;
  requests: number;
  cost: number | null;
  cost_coverage: number | null;
  prior: {
    mode: string;
    running: boolean;
    complete: boolean;
    current_tokens: number;
    tokens: number;
    cost: number | null;
  } | null;
  points: (number | null)[];
}

export interface OverviewRanked {
  name: string;
  route?: string;
  tokens: number;
  share: number | null;
  cost: number | null;
  cost_share: number | null;
}

export interface OverviewFact {
  kind: string;
  week?: string;
  day?: string;
  route?: string;
  bucket?: string;
  display_name?: string;
  account_label?: string;
  label?: string;
  model?: string;
  count?: number;
  streak?: number;
  hours?: number;
  change_pct?: number;
  tokens?: number;
  ratio?: number;
  cost?: number;
  cost_share?: number;
  token_share?: number;
  start_hour?: number;
  end_hour?: number;
  share?: number;
  monthly_usd?: number;
  collected?: boolean;
  month?: string;
  value?: number;
}

export interface OverviewMonthSummary {
  month: string;
  start?: string;
  end?: string;
  days_elapsed?: number;
  days_in_month?: number;
  partial: boolean;
  price: number | null;
  value: number | null;
  ratio: number | null;
  subscriptions: {
    route: string;
    label?: string | null;
    monthly_usd: number | null;
    list_usd?: number | null;
    value: number | null;
    ratio: number | null;
    tokens: number | null;
    price_segments?: { start: number; end: number; monthly_usd: number; cost: number }[];
  }[];
}

export interface OverviewResponse {
  records?: RecordHealth;
  generated: number;
  collected_at: number | null;
  today: OverviewPeriod;
  week: OverviewPeriod;
  recent: {
    cost_coverage?: number | null;
    unpriced_tokens?: number | null;
    start: string;
    end_exclusive: string;
    days: string[];
    tokens: number;
    unallocated_tokens: number;
    active_days: number;
    cost: number | null;
    services: { route: string; tokens: number; values: number[] }[];
  };
  models: OverviewRanked[];
  projects: OverviewRanked[];
  month: OverviewMonthSummary | null;
  current_month: OverviewMonthSummary | null;
  facts: OverviewFact[];
}

export interface UsageRow extends TokenMetrics {
  provider: string;
  route: string;
  model: string;
  requests: number;
  est_cost: number | null;
}

export interface UsageSeriesPoint {
  time: string;
  values: Record<string, TokenMetrics>;
  range_start?: string;
  range_end_exclusive?: string;
  partial?: boolean;
}

export interface SessionPage {
  items: UsageSessionRow[];
  matched: number;
  total: number;
  page: number;
  page_size: number;
  collected_at: number | null;
}

export interface UsageSessionRow extends TokenMetrics {
  session: string;
  route: string;
  project: string | null;
  kind: string | null;
  first_ts: number;
  last_ts: number;
  requests: number;
  cost: number | null;
  accounts?: string[];
}

export interface UsageProjectRow extends TokenMetrics {
  project: string;
  sessions: number;
  last_ts: number;
  requests: number;
  cost: number | null;
}

export interface UsageEffortRow {
  route: string;
  model: string;
  effort: string | null;
  requests: number;
  tokens: number;
  output: number;
  reasoning: number;
  reasoning_observed: number;
  cost: number | null;
}

export interface UsageSubscriptionRow {
  route: string;
  monthly_usd: number | null;
  period_cost: number | null;
  period_tokens: number | null;
  monthly_equiv: number | null;
  effective_usd: number | null;
}

export interface UsageAccountSplit {
  account: string;
  tokens: number;
  requests: number;
  cost: number | null;
}

export interface UnpricedRecords {
  hidden: number;
  unknown_model: number;
  no_public_price: number;
  missing_rate: number;
}

export interface UsageEvidence {
  recorded_tokens: number;
  cached_input: number;
  cache_denominator: number;
  unpriced_records: UnpricedRecords;
}

export interface UsageChange {
  label: string;
  current: number;
  previous: number;
  delta: number;
}

export interface UsageResponse {
  records?: RecordHealth;
  evidence: UsageEvidence;
  timezone: 'Asia/Seoul';
  first_record: number | null;
  claude_split: UsageAccountSplit[] | null;
  antigravity_split: UsageAccountSplit[] | null;
  spike: { hour_start: number; tokens: number; baseline: number; ratio: number; current: boolean } | null;
  period: string;
  start: string;
  end_exclusive: string;
  granularity: string;
  labels: string[];
  series: UsageSeriesPoint[];
  rows: UsageRow[];
  totals: TokenMetrics & { requests: number };
  lifetime: TokenMetrics & { requests: number };
  cost: {
    period: number | null;
    lifetime: number | null;
    coverage: number | null;
    lifetime_coverage: number | null;
    cache_savings: number | null;
    cache_estimated_tokens: number;
    by_type: Record<string, number> | null;
  };
  prior: (TokenMetrics & {
    mode: string;
    running: boolean;
    complete: boolean;
    current_tokens: number;
    cost: number | null;
  }) | null;
  compare: {
    mode: string;
    label: string;
    start: string;
    end_exclusive: string;
    series: { time: string; compared_time: string; values: Record<string, TokenMetrics> }[];
    unallocated_tokens?: number;
    elapsed: (TokenMetrics & { start: string; end_exclusive: string }) | null;
  } | null;
  heatmap: { dow: number; hour: number; tokens: number; requests: number; cost: number | null }[];
  efforts: UsageEffortRow[];
  subscriptions: UsageSubscriptionRow[];
  reconciliation?: {
    recorded_tokens?: number;
    supplemental_tokens?: number;
    residual_tokens?: number;
    unallocated_tokens?: number;
    unallocated_intervals?: { tokens: number }[];
    overlapping_intervals?: { tokens: number }[];
    conflicts?: { reason: string }[];
    origin_tokens?: Record<string, number>;
    sources?: string[];
  };
  account_gap: { route: string; total_gap: number; days: { day: string; account: number; local: number; gap: number }[] } | null;
  unavailable_routes: { route: string; observed?: boolean; observation_stale?: boolean }[];
  sources: SourceRow[];
  collected_at: number | null;
  unpriced_models: string[];
  project_budgets: Record<string, { tokens?: number | null; usd?: number | null }>;
  project_aliases: Record<string, string>;
  project_month: { month: string; projects: Record<string, { tokens: number; cost: number | null; priced_share: number | null }> } | null;
  residual_label: string;
  claude_accounts: ClaudeAccount[];
  antigravity_accounts: ClaudeAccount[];
  scope: string | null;
  scope_options: Record<string, string[]>;
  insights: {
    quality: Record<string, unknown>;
    cache: { rate: number | null; rows: { provider: string; route: string; model: string; rate: number | null }[]; series: { time: string; label: string; rate: number | null }[] };
    comparison: {
      status: string;
      reason: string;
      current?: number;
      previous?: number;
      delta?: number;
      percent?: number | null;
      projects?: UsageChange[];
      agents?: UsageChange[];
      cache_rate?: number | null;
      previous_cache_rate?: number | null;
      contributions?: { provider: string; route: string; model: string; current: number; previous: number; delta: number }[];
    };
    month?: { total: number; projected: number | null; days_elapsed: number; days_in_month: number; alert_usd?: number | null } | null;
  };
  sessions: UsageSessionRow[];
  sessions_total: number;
  sessionless_requests: number;
  projects: UsageProjectRow[];
  calendar: { day: string; tokens: number; requests: number; cost: number | null }[];
  coverage: string;
  token_note: string;
}

type UsageDetailKeys = 'insights' | 'sessions' | 'sessions_total' | 'sessionless_requests' | 'projects' | 'calendar';
export type UsageCoreResponse = Omit<UsageResponse, UsageDetailKeys>;
export type UsageProjectsResponse = UsageCoreResponse & Pick<UsageResponse, 'sessions' | 'sessions_total' | 'sessionless_requests' | 'projects'>;
export type UsageEfficiencyResponse = UsageCoreResponse & Pick<UsageResponse, 'insights'>;
export type DashboardUsage = UsageCoreResponse & Partial<Pick<UsageResponse, UsageDetailKeys>>;

export interface UsageCalendarResponse {
  period: string;
  start: string;
  end_exclusive: string;
  timezone: 'Asia/Seoul';
  granularity: string;
  scope: string | null;
  calendar: { day: string; tokens: number; requests: number; cost: number | null }[];
  collected_at: number | null;
}
export type UsageInsightsResponse = Pick<UsageResponse, UsageDetailKeys |
  'period' | 'start' | 'end_exclusive' | 'timezone' | 'granularity' | 'scope' | 'labels' | 'series' |
  'subscriptions' | 'reconciliation' | 'sources' | 'collected_at'>;

export interface SessionTreeNode {
  kind: string;
  route: string;
  model: string;
  requests: number;
  advisor_calls: number;
  tokens: number;
  output: number;
  reasoning: number;
  cache_share: number | null;
  children: SessionTreeNode[];
}

export interface SessionCacheHour {
  hour: number;
  requests: number;
  tokens: number;
  uncached_input: number;
  cached_input: number;
  cache_creation: number;
  output: number;
  cache_share: number | null;
  avg_context: number | null;
}

export interface SessionDetailResponse {
  session: string;
  project?: string | null;
  kind?: string | null;
  first_ts?: number;
  last_ts?: number;
  requests?: number;
  totals?: TokenMetrics;
  cache_share?: number | null;
  cost?: number | null;
  models: (TokenMetrics & { route: string; model: string; requests: number; cost: number | null })[];
  hours: { hour: number; requests: number; tokens: number }[];
  cache_hours?: SessionCacheHour[];
  efforts?: {
    route: string;
    model: string;
    effort: string | null;
    speed: string | null;
    requests: number;
    tokens: number;
    output: number;
    reasoning: number;
    cost: number | null;
  }[];
  tree?: SessionTreeNode[];
  unallocated_intervals?: { start: number; end: number; tokens: number }[];
}

export interface ProjectDetailResponse {
  project: string;
  aliases?: string[];
  days: number;
  start: string;
  unallocated_intervals?: { start: number; end: number; tokens: number }[];
  models: { route: string; model: string; tokens: number; requests: number; cost: number | null }[];
  daily: { day: string; tokens: number; requests: number }[];
  sessions: { session: string; route: string; tokens: number; requests: number; first_ts: number; last_ts: number }[];
  month: {
    month: string;
    days_elapsed: number;
    days_in_month: number;
    tokens: number;
    cost: number | null;
    projected_tokens: number | null;
    projected_cost: number | null;
    budget_ratio?: number | null;
    projected_budget_ratio?: number | null;
    budget?: { tokens?: number | null; usd?: number | null };
  };
}

export interface UtilizationRow {
  route: string;
  label: string | null;
  active_days: number | null;
  recorded_tokens: number;
  supplemental_tokens: number;
  period_cost: number | null;
  unpriced_tokens: number;
  history_before: boolean;
  period_fee: number | null;
  ratio: number | null;
  models: { name: string; tokens: number }[];
  projects: { name: string; tokens: number }[];
  windows: ReportQuotaUseRow[];
}

export interface UtilizationResponse {
  days: number;
  start: number;
  end_exclusive: number;
  quota_from: number;
  collected_at: number | null;
  rows: UtilizationRow[];
}

export interface ReportsResponse {
  reports: WeeklyReport[];
  this_week: WeeklyReport | null;
  months: MonthlyReport[];
  current_month: OverviewMonthSummary | null;
}

export interface ReportQuotaUseRow {
  route: string;
  bucket: string;
  observed_hours?: number;
  zero_hours?: number;
  resets_observed?: number;
  before_reset?: number | { avg: number; min: number; max: number } | null;
  exhausted?: number;
  streak?: number;
  display_name?: string;
  account_label?: string;
}

export interface ReportAccountRow {
  account: string;
  label?: string;
  tokens: number;
  requests?: number;
  cost?: number | null;
}

export interface WeeklyReport {
  week?: string;
  start: string;
  end: string;
  built?: number;
  generated?: number;
  tokens?: number;
  requests?: number;
  cost?: number | null;
  cache_share?: number | null;
  change_pct?: number | null;
  totals?: { tokens?: number; requests?: number; cost?: number | null; cache_share?: number | null };
  prior?: (TokenMetrics & {
    mode: string;
    label?: string;
    start?: string;
    current_end?: string;
    end_exclusive?: string;
    running: boolean;
    complete: boolean;
    current_tokens?: number;
    tokens?: number;
    cost?: number | null;
  }) | null;
  routes?: { route: string; tokens: number; change_pct?: number | null; cost?: number | null }[];
  models?: { model: string; route?: string; tokens: number; cost?: number | null }[];
  projects?: { project: string; tokens: number; cost?: number | null }[];
  accounts?: ReportAccountRow[] | null;
  residual?: { tokens: number; account_tokens: number; days: number } | null;
  exhausted?: { route: string; bucket: string; count: number; display_name?: string; account_label?: string }[];
  quota_use?: ReportQuotaUseRow[] | null;
  quota_from?: number | null;
  facts?: OverviewFact[];
}

export interface MonthlyReport {
  month: string;
  partial?: boolean;
  totals?: { tokens?: number; requests?: number; cost?: number | null };
  subscriptions?: {
    route: string;
    label?: string | null;
    monthly_usd: number | null;
    list_usd?: number | null;
    value: number | null;
    ratio: number | null;
    tokens: number | null;
    price_segments?: { start: number; end: number; monthly_usd: number; cost: number }[];
  }[];
  models?: { model: string; route?: string; tokens: number; cost?: number | null }[];
  projects?: { project: string; tokens: number; cost?: number | null }[];
  accounts?: ReportAccountRow[] | null;
  quota_use?: ReportQuotaUseRow[] | null;
  quota_from?: number | null;
}

export interface NotifyLogEntry {
  ts: number;
  kind: string;
  title: string;
  status: string;
  error?: string;
  channels?: string[];
}

export interface ConfigResponse {
  subscription_routes: string[];
  subscription_prices: Record<string, number>;
  subscription_price_history: Record<string, { until: number; usd: number }[]>;
  ended_subscriptions: Record<string, { since?: number | null }>;
  claude_accounts: ClaudeAccount[];
  claude_account_names: Record<string, string>;
  antigravity_accounts?: ClaudeAccount[];
  antigravity_account_names?: Record<string, string>;
  notify: {
    channels: Record<string, boolean | null>;
    events: Record<string, boolean>;
    quiet: [number, number] | null;
  };
  residual_label: string | null;
  project_budgets: Record<string, { tokens?: number | null; usd?: number | null }>;
  project_aliases: Record<string, string>;
  raw_projects: string[];
  model_usage_30d: Record<string, number>;
  thresholds: Record<string, number>;
  pricing: Record<string, unknown>;
  refresh_seconds: number;
  value_alert_usd: number | null;
  upcoming: Record<string, unknown>;
  today: string;
  pricing_origins: Record<string, string>;
  pricing_builtin: string[];
  models: { model: string; provider: string; rate: Record<string, number> | null; key: string | null }[];
}

export interface SystemDiagnosticsResponse {
  database: {
    bytes: number;
    wal_bytes: number;
    schema_version: number;
    table_counts: Record<string, number>;
  };
  backups: {
    count: number;
    total_bytes: number;
    latest: { ts?: number; ok?: boolean; file?: string; size?: number; error?: string };
    files: { name: string; bytes: number; mtime: number }[];
    manual_backup_at: number;
    request_id?: number;
    completed_id?: number;
  };
  hooks: {
    status: string;
    detail: string;
    checked: number | null;
    repair_needed: boolean;
    repair_command: string;
  };
  refresh: {
    requested: number;
    completed: number;
    request_id: number;
    completed_id: number;
    pending_targets: string[] | null;
    follow_up: RefreshFollowUp | null;
  };
  available_targets: string[];
}

export interface SimulatorResponse {
  period: string;
  start: string;
  end_exclusive: string;
  elapsed_days: number;
  total_tokens: number;
  priced_tokens: number;
  coverage: number | null;
  baseline_api_period: number | null;
  simulated_api_period: number | null;
  baseline_api_monthly: number | null;
  simulated_api_monthly: number | null;
  savings_period: number | null;
  savings_monthly: number | null;
  savings_pct: number | null;
  subscription_monthly: number | null;
  subscription_period: number | null;
  baseline_vs_subscription: {
    api_monthly: number | null;
    subscription_monthly: number | null;
    delta_monthly: number | null;
    ratio: number | null;
    verdict: 'subscription_cheaper' | 'api_cheaper' | 'equal' | 'insufficient_data';
  };
  simulated_vs_subscription: {
    api_monthly: number | null;
    subscription_monthly: number | null;
    delta_monthly: number | null;
    ratio: number | null;
    verdict: 'subscription_cheaper' | 'api_cheaper' | 'equal' | 'insufficient_data';
  };
  ended_routes_excluded: string[];
  by_route: {
    route: string;
    ended?: boolean;
    tokens: number;
    subscription_monthly: number | null;
    baseline_api_period: number | null;
    simulated_api_period: number | null;
    baseline_api_monthly: number | null;
    simulated_api_monthly: number | null;
  }[];
  breakdown: {
    from_model: string;
    to_model: string;
    ratio: number;
    shifted_tokens: number;
    baseline_cost: number | null;
    simulated_cost: number | null;
    delta_cost: number | null;
    target_priced: boolean;
  }[];
  unpriced_targets: string[];
  unpriced_target_percent: number | null;
}

export interface CodexThreadConsumption {
  thread_id: string;
  status: string;
  checked: number | null;
  payload: Record<string, unknown> | null;
  previous?: Record<string, unknown> | null;
  stale: boolean;
}

export interface CodexActivityPr {
  url: string;
  repo?: string | null;
  number?: number | null;
  state?: string | null;
  title?: string | null;
}

export interface CodexActivityRun {
  turn_id: string;
  thread_id: string | null;
  model: string | null;
  status: string | null;
  created: number | null;
  parent_thread: string | null;
}

export interface CodexActivityTask {
  id: string;
  task_id: string;
  kind: string;
  created: number | null;
  updated: number | null;
  status: string;
  checked: number | null;
  url: string | null;
  detail_status: string | null;
  detail_error: string | null;
  detail_checked: number | null;
  prs: CodexActivityPr[];
  models: string[];
  run_count: number;
  thread_count: number;
  consumption_status: string;
  consumption: CodexThreadConsumption | null;
  runs?: CodexActivityRun[];
  threads?: CodexThreadConsumption[];
}

export interface CodexActivityCoverage {
  complete?: boolean | null;
  checked?: number | null;
  completed_at?: number | null;
  oldest?: number | null;
  pages?: number | null;
  error?: string | null;
  continuing?: boolean;
}

export interface CodexActivityResponse {
  account_key: string | null;
  account_status: string;
  sources: SourceRow[];
  coverage: Record<string, CodexActivityCoverage>;
  now: number;
  items: CodexActivityTask[];
  total: number;
  pr_count: number;
  page: number;
  page_size: number;
  unknown_dates: number;
  period: string;
  start: string | null;
  end_exclusive: string | null;
  timezone: string;
}

export interface CodexActivityDetailResponse {
  account_key: string | null;
  account_status: string;
  sources: SourceRow[];
  coverage: Record<string, CodexActivityCoverage>;
  now: number;
  task: CodexActivityTask;
}

export interface CodexConsumptionDay {
  day: string;
  units: string;
  attribution: {
    thread_source: string;
    turn_trigger: string;
    model: string;
    surface: string;
    value: string;
  }[];
  models: { model: string; speed: string; value: string }[];
  surfaces: { surface: string; value: string }[];
  totals: { attribution: string | null; models: string | null; surfaces: string | null };
  mismatch: boolean;
  invalid_rows: number;
  checked: number;
}

export interface CodexConsumptionPlan {
  checked?: number | null;
  data_as_of?: number | null;
  coverage_start?: number | null;
  coverage_complete?: boolean | null;
  approximate?: boolean | null;
  periods?: {
    starts_at: number | null;
    ends_at: number | null;
    plan_type: string | null;
    window_minutes: number | null;
    accounting_complete: boolean | null;
  }[];
}

export interface CodexConsumptionResponse {
  account_key: string | null;
  account_status: string;
  sources: SourceRow[];
  coverage: Record<string, CodexActivityCoverage>;
  now: number;
  days: CodexConsumptionDay[];
  requested_days: number;
  units: string;
  date_basis: string;
  start: string;
  end: string;
  missing_days: number;
  plan?: CodexConsumptionPlan;
}
