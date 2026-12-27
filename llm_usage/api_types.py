"""Typed API response contracts shared between backend routes and the TypeScript frontend."""

from typing import Any, Literal, NotRequired, Required, TypedDict


class SourceRow(TypedDict):
    name: str
    checked: float | None
    status: str
    detail: str
    last_success: NotRequired[float | None]
    record_route: NotRequired[str]
    failure_kind: NotRequired[str]
    retry_at: NotRequired[float | None]
    stale: NotRequired[bool]


class QuotaTrend(TypedDict, total=False):
    window_minutes: Required[int]
    available: Required[bool]
    reason: str
    start: float
    end: float
    observed_minutes: float
    start_remaining: float
    end_remaining: float
    decrease_pp: float
    per_hour: float


class QuotaEvents(TypedDict):
    days: int
    exhausted: int
    last_exhausted: float | None
    recent: list[dict[str, Any]]


class QuotaRow(TypedDict):
    route: str
    bucket: str
    display_name: NotRequired[str | None]
    family: str
    identity_verified: bool
    last_attempt: float | None
    remaining: float | None
    resets: float | None
    reset_kst: str | None
    seconds_to_reset: int | None
    checked: float | None
    source: str | None
    status: str
    stale: bool
    user_ended: bool
    retired: bool
    previous_account: bool
    omitted_latest: bool
    not_applicable: bool
    detail: str
    note: str | None
    scope: dict[str, Any]
    blocked_by: dict[str, Any] | None
    trends: list[QuotaTrend]
    decreases: list[dict[str, Any]]
    history: list[dict[str, Any]]
    history_source: str | None
    window: dict[str, Any] | None
    window_seconds: int | None
    baseline: dict[str, float] | None
    events: QuotaEvents | None
    account_epoch: str | None
    account_label: str | None


class LimitsResponse(TypedDict):
    limits: list[QuotaRow]
    sources: list[SourceRow]
    now: float
    collected_at: float | None
    history_days: int
    claude_accounts: list[dict[str, Any]]
    antigravity_accounts: list[dict[str, Any]]
    resources: dict[str, Any]
    quota_policies: dict[str, Any]
    stale_seconds: int
    retention_days: int
    low_percent: int
    quota_hide_days: int
    unused_percent: int
    unused_hours: int


class RecordHealth(TypedDict):
    status: str
    last_success: float | None
    checked: float | None
    verification: str
    verified_at: float | None


class OverviewPeriod(TypedDict):
    unpriced_tokens: NotRequired[int | None]
    start: str
    end_exclusive: str
    tokens: int
    requests: int
    cost: float | None
    cost_coverage: float | None
    prior: dict[str, Any] | None
    points: list[int | None]


class OverviewResponse(TypedDict):
    records: NotRequired[RecordHealth]
    generated: float
    collected_at: float | None
    today: OverviewPeriod
    week: OverviewPeriod
    recent: dict[str, Any]
    models: list[dict[str, Any]]
    projects: list[dict[str, Any]]
    month: dict[str, Any] | None
    current_month: dict[str, Any] | None
    facts: list[dict[str, Any]]


class UsageTokens(TypedDict):
    uncached_input: int
    cached_input: int
    output: int
    cache_creation: int
    requests: int
    reasoning: NotRequired[int]
    cache_creation_5m: NotRequired[int]
    cache_creation_1h: NotRequired[int]
    cache_creation_unknown: NotRequired[int]
    cache_ttl_observed: NotRequired[int]
    cache_ttl_conflict: NotRequired[int]
    reasoning_observed: NotRequired[int]
    advisor_calls: NotRequired[int]
    total_tokens: NotRequired[int]
    recorded_tokens: NotRequired[int]
    supplemental_tokens: NotRequired[int]
    unclassified_tokens: NotRequired[int]
    residual_tokens: NotRequired[int]
    unpriced: NotRequired[int]
    cost: NotRequired[float | None]


class UsageRow(UsageTokens):
    provider: str
    route: str
    model: str
    est_cost: float | None


class UsageSeriesPoint(TypedDict):
    time: str
    values: dict[str, UsageTokens]
    range_start: NotRequired[str]
    range_end_exclusive: NotRequired[str]
    partial: NotRequired[bool]


class UsageCost(TypedDict):
    period: float | None
    lifetime: float | None
    coverage: float | None
    lifetime_coverage: float | None
    cache_savings: float | None
    cache_estimated_tokens: int
    by_type: dict[str, float] | None


class UnpricedRecords(TypedDict):
    hidden: int
    unknown_model: int
    no_public_price: int
    missing_rate: int


class UsageEvidence(TypedDict):
    recorded_tokens: int
    cached_input: int
    cache_denominator: int
    unpriced_records: UnpricedRecords


class UsageShared(TypedDict):
    period: str
    start: str
    end_exclusive: str
    timezone: Literal['Asia/Seoul']
    granularity: str
    scope: str | None
    labels: list[str]
    series: list[UsageSeriesPoint]
    subscriptions: list[dict[str, Any]]
    reconciliation: NotRequired[dict[str, Any]]
    sources: list[SourceRow]
    collected_at: float | None


class UsageCoreResponse(UsageShared):
    records: NotRequired[RecordHealth]
    evidence: UsageEvidence
    first_record: float | None
    scope_options: dict[str, list[str]]
    rows: list[UsageRow]
    totals: UsageTokens
    lifetime: UsageTokens
    cost: UsageCost
    prior: dict[str, Any] | None
    compare: dict[str, Any] | None
    heatmap: list[dict[str, Any]]
    efforts: list[dict[str, Any]]
    claude_split: list[dict[str, Any]] | None
    antigravity_split: list[dict[str, Any]] | None
    spike: dict[str, Any] | None
    account_gap: dict[str, Any] | None
    unavailable_routes: list[dict[str, Any]]
    unpriced_models: list[str]
    project_budgets: dict[str, Any]
    project_aliases: dict[str, str]
    project_month: dict[str, Any] | None
    residual_label: str
    claude_accounts: list[dict[str, Any]]
    antigravity_accounts: list[dict[str, Any]]
    coverage: str
    token_note: str


class UsageDetails(TypedDict):
    insights: dict[str, Any]
    sessions: list[dict[str, Any]]
    sessions_total: int
    sessionless_requests: int
    projects: list[dict[str, Any]]
    calendar: list[dict[str, Any]]


class UsageInsightsResponse(UsageShared, UsageDetails):
    pass


class UsageResponse(UsageCoreResponse, UsageDetails):
    pass


class UsageProjectsResponse(UsageCoreResponse):
    sessions: list[dict[str, Any]]
    sessions_total: int
    sessionless_requests: int
    projects: list[dict[str, Any]]


class UsageEfficiencyResponse(UsageCoreResponse):
    insights: dict[str, Any]


class UtilizationRow(TypedDict):
    route: str
    label: str | None
    active_days: int | None
    recorded_tokens: int
    supplemental_tokens: int
    period_cost: float | None
    unpriced_tokens: int
    history_before: bool
    period_fee: float | None
    ratio: float | None
    models: list[dict[str, Any]]
    projects: list[dict[str, Any]]
    windows: list[dict[str, Any]]


class UtilizationResponse(TypedDict):
    days: int
    start: float
    end_exclusive: float
    quota_from: float
    collected_at: float | None
    rows: list[UtilizationRow]


class ReportsResponse(TypedDict):
    reports: list[dict[str, Any]]
    this_week: dict[str, Any] | None
    months: list[dict[str, Any]]
    current_month: dict[str, Any] | None


class ProviderStatusComponent(TypedDict):
    name: str
    status: str | None  # None: not provided in the response


class ProviderStatusIncident(TypedDict):
    name: str | None
    status: str | None
    impact: str | None
    updated_at: str | None


class ProviderStatusEntry(TypedDict):
    route: str
    provider: str
    page: str
    state: Literal['normal', 'degraded', 'outage', 'maintenance', 'unknown']
    checked: float | None
    last_success: float | None
    error: str | None
    indicator: str | None
    description: str | None
    components: list[ProviderStatusComponent]
    other: list[ProviderStatusComponent]
    incidents: list[ProviderStatusIncident] | None  # None: the page has no incidents key


class ProviderStatusPayload(TypedDict):
    enabled: bool
    now: float
    stale_after: int
    providers: list[ProviderStatusEntry]


class RefreshFollowUp(TypedDict):
    request_id: int
    status: Literal['pending', 'completed', 'partial', 'failed', 'interrupted']
    started: float
    finished: float | None


class CollectionStatusResponse(TypedDict):
    follow_up: RefreshFollowUp | None
    collector: dict[str, Any]
    backup: dict[str, Any]
    verify: dict[str, Any]
    telemetry: dict[str, Any]
    requested: float
    completed: float
    request_id: int
    completed_id: int
    provider_status: ProviderStatusPayload


class SessionTreeNode(TypedDict):
    kind: str
    route: str
    model: str
    requests: int
    advisor_calls: int
    tokens: int
    output: int
    reasoning: int
    cache_share: float | None
    children: list['SessionTreeNode']


class SessionCacheHour(TypedDict):
    hour: int
    requests: int
    tokens: int
    uncached_input: int
    cached_input: int
    cache_creation: int
    output: int
    cache_share: float | None
    avg_context: int | None


class SessionEffortRow(TypedDict):
    route: str
    model: str
    effort: str | None
    speed: str | None
    requests: int
    tokens: int
    output: int
    reasoning: int
    cost: float | None


class SimulatorResponse(TypedDict):
    period: str
    start: str
    end_exclusive: str
    elapsed_days: float
    total_tokens: int
    priced_tokens: int
    coverage: float | None
    baseline_api_period: float | None
    simulated_api_period: float | None
    baseline_api_monthly: float | None
    simulated_api_monthly: float | None
    savings_period: float | None
    savings_monthly: float | None
    savings_pct: float | None
    subscription_monthly: float | None
    subscription_period: float | None
    baseline_vs_subscription: dict[str, Any]
    simulated_vs_subscription: dict[str, Any]
    ended_routes_excluded: list[str]
    by_route: list[dict[str, Any]]
    breakdown: list[dict[str, Any]]
    unpriced_targets: list[str]
    unpriced_target_percent: float | None


class DatabaseDiagnostics(TypedDict):
    bytes: int
    wal_bytes: int
    schema_version: int
    table_counts: dict[str, int]


class UsageCalendarResponse(TypedDict):
    period: str
    start: str
    end_exclusive: str
    timezone: Literal['Asia/Seoul']
    granularity: str
    scope: str | None
    calendar: list[dict[str, Any]]
    collected_at: float | None


class SessionPage(TypedDict):
    items: list[dict[str, Any]]
    matched: int
    total: int
    page: int
    page_size: int
    collected_at: float | None


class SessionDetailResponse(TypedDict):
    session: str
    project: NotRequired[str | None]
    kind: NotRequired[str | None]
    first_ts: NotRequired[float]
    last_ts: NotRequired[float]
    requests: NotRequired[int]
    totals: NotRequired[dict[str, Any]]
    cache_share: NotRequired[float | None]
    cost: NotRequired[float | None]
    models: list[dict[str, Any]]
    hours: list[dict[str, Any]]
    cache_hours: NotRequired[list[SessionCacheHour]]
    efforts: NotRequired[list[SessionEffortRow]]
    tree: NotRequired[list[SessionTreeNode]]
    unallocated_intervals: NotRequired[list[dict[str, Any]]]


class ProjectDetailResponse(TypedDict):
    project: str
    aliases: NotRequired[list[str]]
    days: int
    start: str
    unallocated_intervals: NotRequired[list[dict[str, Any]]]
    models: list[dict[str, Any]]
    daily: list[dict[str, Any]]
    sessions: list[dict[str, Any]]
    month: dict[str, Any]


class ConfigResponse(TypedDict):
    subscription_routes: list[str]
    subscription_prices: dict[str, float]
    subscription_price_history: dict[str, list[dict[str, Any]]]
    ended_subscriptions: dict[str, dict[str, Any]]
    claude_accounts: list[dict[str, Any]]
    claude_account_names: dict[str, str]
    antigravity_accounts: NotRequired[list[dict[str, Any]]]
    antigravity_account_names: NotRequired[dict[str, str]]
    notify: dict[str, Any]
    residual_label: str | None
    project_budgets: dict[str, dict[str, Any]]
    project_aliases: dict[str, str]
    raw_projects: list[str]
    model_usage_30d: dict[str, int]
    thresholds: dict[str, int]
    pricing: dict[str, Any]
    refresh_seconds: int
    value_alert_usd: float | None
    upcoming: dict[str, Any]
    today: str
    pricing_origins: dict[str, str]
    pricing_builtin: list[str]
    models: list[dict[str, Any]]


class CodexActivityResponse(TypedDict):
    account_key: str | None
    account_status: str
    sources: list[SourceRow]
    coverage: dict[str, Any]
    now: float
    items: list[dict[str, Any]]
    total: int
    pr_count: int
    page: int
    page_size: int
    unknown_dates: int
    period: str
    start: str | None
    end_exclusive: str | None
    timezone: str


class CodexConsumptionResponse(TypedDict):
    account_key: str | None
    account_status: str
    sources: list[SourceRow]
    coverage: dict[str, Any]
    now: float
    days: list[dict[str, Any]]
    requested_days: int
    units: str
    date_basis: str
    start: str
    end: str
    missing_days: int
    plan: NotRequired[dict[str, Any]]


class SystemDiagnosticsResponse(TypedDict):
    database: DatabaseDiagnostics
    backups: dict[str, Any]
    hooks: dict[str, Any]
    refresh: dict[str, Any]
    available_targets: list[str]
