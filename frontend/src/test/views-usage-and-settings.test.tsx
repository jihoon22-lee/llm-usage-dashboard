import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiMod from '../lib/api';
import { SettingsModal } from '../views/SettingsModal';
import { UsageView, type UsageQueryState } from '../views/UsageView';
import {
  makeCodexActivity,
  makeCodexConsumption,
  makeConfig,
  makeReports,
  makeSimulatorResponse,
  makeUsage,
} from './fixtures';

vi.mock('../lib/api', () => ({
  api: vi.fn(),
  getOfflineSince: vi.fn(() => 0),
  clearStatisticsCache: vi.fn().mockResolvedValue(undefined),
  setCsrfToken: vi.fn(),
}));

function defaultQuery(overrides: Partial<UsageQueryState> = {}): UsageQueryState {
  return {
    period: '7d',
    start: '2026-04-04',
    end: '2026-04-10',
    granularity: 'day',
    group: 'provider',
    scope: '',
    compare: 'previous',
    cumulative: false,
    ...overrides,
  };
}

describe('UsageView — Toolbar, Trend, Projects, Efficiency, Simulator, Codex', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('renders loading skeleton when usage is null', () => {
    const { container } = render(
      <UsageView
        usage={null}
        reports={null}
        query={defaultQuery()}
        subTab="trend"
        loading={true}
        onChangeQuery={vi.fn()}
        onResetQuery={vi.fn()}
        onChangeSubTab={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenCodexTask={vi.fn()}
        onOpenPricingSettings={vi.fn()}
      />
    );
    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  });

  it('renders toolbar controls, switches period/granularity/group/compare/cumulative, and opens pricing banner', () => {
    const onChangeQuery = vi.fn();
    const onResetQuery = vi.fn();
    const onChangeSubTab = vi.fn();
    const onOpenPricingSettings = vi.fn();

    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={defaultQuery({ scope: 'provider:anthropic' })}
        subTab="trend"
        loading={false}
        onChangeQuery={onChangeQuery}
        onResetQuery={onResetQuery}
        onChangeSubTab={onChangeSubTab}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenCodexTask={vi.fn()}
        onOpenPricingSettings={onOpenPricingSettings}
      />
    );

    expect(screen.getByText(/미등록 모델/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /단가 설정/ }));
    expect(onOpenPricingSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '30일' }));
    expect(onChangeQuery).toHaveBeenCalledWith(expect.objectContaining({ period: '30d' }));

    fireEvent.click(screen.getByRole('button', { name: /초기화/ }));
    expect(onResetQuery).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: /프로젝트/ }));
    expect(onChangeSubTab).toHaveBeenCalledWith('projects');
  });

  it('renders custom date inputs when period is custom', () => {
    const onChangeQuery = vi.fn();
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={defaultQuery({ period: 'custom' })}
        subTab="trend"
        loading={false}
        onChangeQuery={onChangeQuery}
        onResetQuery={vi.fn()}
        onChangeSubTab={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenCodexTask={vi.fn()}
        onOpenPricingSettings={vi.fn()}
      />
    );
    const dateInputs = document.querySelectorAll('input[type="date"]');
    expect(dateInputs.length).toBe(2);
    fireEvent.change(dateInputs[0], { target: { value: '2026-04-01' } });
    expect(onChangeQuery).toHaveBeenCalledWith({ start: '2026-04-01' });
  });

  it('renders UsageTrendTab KPIs, switches metric & chartType, toggles compact numbers, and sorts table', () => {
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={defaultQuery()}
        subTab="trend"
        loading={false}
        onChangeQuery={vi.fn()}
        onResetQuery={vi.fn()}
        onChangeSubTab={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenCodexTask={vi.fn()}
        onOpenPricingSettings={vi.fn()}
      />
    );

    expect(screen.getAllByText(/정가 환산 비용/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/캐시 절감/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getAllByRole('button', { name: '비용' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: '요청' })[0]);
    fireEvent.click(screen.getByRole('button', { name: '막대' }));
    fireEvent.click(screen.getByRole('button', { name: '선' }));
    fireEvent.click(screen.getByRole('button', { name: /축약 숫자|전체 숫자/ }));

    const costHeaders = screen.getAllByRole('button', { name: /비용/ });
    fireEvent.click(costHeaders[costHeaders.length - 1]);
    fireEvent.click(costHeaders[costHeaders.length - 1]);
  });

  it('renders UsageProjectsTab with search filter, budget bars, project click, and session click', async () => {
    const onOpenProject = vi.fn();
    const onOpenSession = vi.fn();
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={defaultQuery()}
        subTab="projects"
        loading={false}
        onChangeQuery={vi.fn()}
        onResetQuery={vi.fn()}
        onChangeSubTab={vi.fn()}
        onOpenSession={onOpenSession}
        onOpenProject={onOpenProject}
        onOpenCodexTask={vi.fn()}
        onOpenPricingSettings={vi.fn()}
      />
    );

    const searchInputs = await screen.findAllByPlaceholderText(/검색/);
    expect(screen.getAllByText(/프로젝트/).length).toBeGreaterThan(0);
    fireEvent.change(searchInputs[0], { target: { value: 'llm-usage' } });
    expect(screen.getAllByText(/llm-usage-dashboard/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getAllByRole('button', { name: /llm-usage-dashboard/ })[0]);
    expect(onOpenProject).toHaveBeenCalledWith('llm-usage-dashboard');

    fireEvent.click(screen.getByRole('button', { name: /sess-abc/ }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-abcdef123456');
  });

  it('renders UsageEfficiencyTab with cache trend, reasoning efforts, subscriptions, and simulator', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValue(makeSimulatorResponse());

    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={defaultQuery()}
        subTab="efficiency"
        initialSubMonth="2026-04"
        loading={false}
        onChangeQuery={vi.fn()}
        onResetQuery={vi.fn()}
        onChangeSubTab={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenCodexTask={vi.fn()}
        onOpenPricingSettings={vi.fn()}
      />
    );

    expect(await screen.findByText(/캐시 적중률 추이/)).toBeInTheDocument();
    expect(screen.getAllByText(/추론 강도/).length).toBeGreaterThan(0);
    expect(screen.getByText(/비용 · 구독 시뮬레이터/)).toBeInTheDocument();

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/simulate', expect.any(Object), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    });

    fireEvent.click(screen.getByRole('button', { name: /대체 규칙 추가/ }));
    await waitFor(() => {
      expect(screen.getByLabelText('원본 모델')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /시뮬레이션 실행/ }));
    expect((await screen.findAllByText(/월 환산 API/)).length).toBeGreaterThan(0);
  });

  it('handles simulator error and unpriced target warning cleanly', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValueOnce(
      makeSimulatorResponse({ unpriced_targets: ['unknown-model'], unpriced_target_percent: 15 })
    );

    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={defaultQuery()}
        subTab="efficiency"
        loading={false}
        onChangeQuery={vi.fn()}
        onResetQuery={vi.fn()}
        onChangeSubTab={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenCodexTask={vi.fn()}
        onOpenPricingSettings={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/unknown-model/)).toBeInTheDocument();
    });
  });

  it('renders UsageCodexTab with activity tasks, consumption breakdown, and task click', async () => {
    vi.mocked(apiMod.api).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/codex/activity')) return makeCodexActivity();
      if (path.startsWith('/api/codex/consumption')) return makeCodexConsumption();
      return {};
    });
    const onOpenCodexTask = vi.fn();

    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={defaultQuery()}
        subTab="codex"
        loading={false}
        onChangeQuery={vi.fn()}
        onResetQuery={vi.fn()}
        onChangeSubTab={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenCodexTask={onOpenCodexTask}
        onOpenPricingSettings={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/Codex 한도 소비 분석/)).toBeInTheDocument();
      expect(screen.getByText(/org\/repo#42/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /최근 30일/ }));
    const detailBtn = screen.getAllByRole('button', { name: /상세|task_abc/ })[0];
    fireEvent.click(detailBtn);
    expect(onOpenCodexTask).toHaveBeenCalledWith('task-key-1');
  });
});

describe('SettingsModal — All 5 Tabs & Error Handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows error banner and retries when /api/config fails', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockRejectedValueOnce(new Error('설정 로드 오류')).mockResolvedValueOnce(makeConfig());

    render(
      <SettingsModal
        open={true}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        themeMode="system"
        accent="emerald"
        onChangeTheme={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/설정 로드 오류/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '설정 다시 불러오기' }));
    await waitFor(() => {
      expect(screen.getByText(/화면 모드 및 강조색/)).toBeInTheDocument();
    });
  });

  it('GeneralTab changes theme/accent and saves refresh, thresholds, and value alert', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValue(makeConfig());
    const onChangeTheme = vi.fn();
    const onSaved = vi.fn();

    render(
      <SettingsModal
        open={true}
        initialTab="general"
        onClose={vi.fn()}
        onSaved={onSaved}
        themeMode="light"
        accent="emerald"
        onChangeTheme={onChangeTheme}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/화면 모드 및 강조색/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '다크' }));
    expect(onChangeTheme).toHaveBeenCalledWith('dark', 'emerald');

    fireEvent.click(screen.getByRole('button', { name: 'Blue' }));
    expect(onChangeTheme).toHaveBeenCalledWith('light', 'blue');

    fireEvent.click(screen.getByRole('button', { name: /저장/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const cfg = makeConfig();
    expect(apiMock).toHaveBeenCalledWith('/api/config/general', {
      refresh_seconds: cfg.refresh_seconds, thresholds: cfg.thresholds, value_alert_usd: cfg.value_alert_usd ?? null,
    });
    expect(apiMock.mock.calls.filter(([url]) => url.startsWith('/api/config/'))).toHaveLength(1);
  });

  it('SubscriptionsTab renders prices, accounts, aliases, and project budgets and saves', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValue(makeConfig());

    render(
      <SettingsModal
        open={true}
        initialTab="subscriptions"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        themeMode="light"
        accent="emerald"
        onChangeTheme={vi.fn()}
      />
    );

    expect(await screen.findByRole('heading', { name: /월 구독료/ })).toBeInTheDocument();
    expect(screen.getByText(/이번 달 정산에 포함되고 다음 달부터 제외/)).toBeInTheDocument();
    expect(screen.getByDisplayValue('메인 계정')).toBeInTheDocument();

    const saveBtns = screen.getAllByRole('button', { name: /저장/ });
    fireEvent.click(saveBtns[0]);
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/config/subscription-prices', expect.any(Object));
    });
  });

  it('PricingTab filters models, validates new model form, and saves custom rate', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValue(makeConfig());

    render(
      <SettingsModal
        open={true}
        initialTab="pricing"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        themeMode="light"
        accent="emerald"
        onChangeTheme={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/claude-opus-4-6/)).toBeInTheDocument();
    });
    expect(screen.getByText(/gemini-custom-preview/)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/모델명 검색/), { target: { value: 'opus' } });
    expect(screen.getByText(/claude-opus-4-6/)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('모델명'), { target: { value: 'my-test-model' } });
    fireEvent.change(screen.getByPlaceholderText('입력'), { target: { value: '1.5' } });
    fireEvent.change(screen.getByPlaceholderText('출력'), { target: { value: '6.0' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/config/pricing', expect.any(Object));
    });
  });

  it('NotifyTab toggles events, sets quiet hours, saves, and triggers test notification', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValue(makeConfig());

    render(
      <SettingsModal
        open={true}
        initialTab="notify"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        themeMode="light"
        accent="emerald"
        onChangeTheme={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/Webhook URL/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /저장/ }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/config/notify', expect.any(Object));
    });

    fireEvent.click(screen.getByRole('button', { name: /테스트/ }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/notify/test', {});
    });
  });

  it('BackupTab exports JSON, imports JSON, and clears offline statistics cache', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock
      .mockResolvedValueOnce(makeConfig())
      .mockResolvedValueOnce({ format: 'llm-usage-config-v1' })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(makeConfig());

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn().mockReturnValue('blob:cfg');
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(
      <SettingsModal
        open={true}
        initialTab="backup"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        themeMode="light"
        accent="emerald"
        onChangeTheme={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /JSON 다운로드/ })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /JSON 다운로드/ }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/config/export');
    });

    const textarea = document.getElementById('import-config-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '{"format":"llm-usage-config-v1"}' } });
    fireEvent.click(screen.getByRole('button', { name: /JSON 적용/ }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/config/import', { format: 'llm-usage-config-v1' });
    });

    fireEvent.click(screen.getByRole('button', { name: '캐시 비우기' }));
    await waitFor(() => {
      expect(apiMod.clearStatisticsCache).toHaveBeenCalledTimes(1);
    });

    clickSpy.mockRestore();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });
});
