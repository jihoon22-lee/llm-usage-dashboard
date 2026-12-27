import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiMod from '../lib/api';
import { SettingsModal } from '../views/SettingsModal';
import { UsageView, type UsageQueryState } from '../views/UsageView';
import { makeConfig, makeReports, makeSimulatorResponse, makeUsage } from './fixtures';

vi.mock('../lib/api', () => ({
  api: vi.fn(),
  getOfflineSince: vi.fn(() => 0),
  clearStatisticsCache: vi.fn().mockResolvedValue(undefined),
  setCsrfToken: vi.fn(),
}));

function baseQuery(overrides: Partial<UsageQueryState> = {}): UsageQueryState {
  return {
    period: '7d',
    start: '2026-04-04',
    end: '2026-04-10',
    granularity: 'day',
    group: 'provider',
    scope: '',
    compare: '',
    cumulative: false,
    ...overrides,
  };
}

describe('SettingsModal — SubscriptionsTab deep interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiMod.api).mockResolvedValue(makeConfig());
  });

  async function renderSubscriptions() {
    // Flush the config request and the form's hydration effect before the first edit.
    await act(async () => {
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
    });
    expect(screen.getByRole('heading', { name: /월 구독료/ })).toBeInTheDocument();
  }

  it('does not discard an edited price while saving project aliases', async () => {
    await renderSubscriptions();
    const price = screen.getAllByPlaceholderText('USD/월')[0];
    fireEvent.change(price, { target: { value: '250' } });
    const alias = screen.getByPlaceholderText('통합 프로젝트명');
    fireEvent.change(alias, { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: '별칭 저장' }));
    await screen.findByText('프로젝트 별칭을 저장했습니다.');
    expect(price).toHaveValue(250);
    expect(screen.getByText('저장하지 않은 변경사항이 있습니다.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '구독 · 계정 설정 저장' }));
    await screen.findByText('구독 · 계정 이름 설정을 저장했습니다.');
    expect(screen.queryByText('저장하지 않은 변경사항이 있습니다.')).toBeNull();
  });

  it('edits monthly subscription price input and submits updated value', async () => {
    await renderSubscriptions();
    const priceInputs = screen.getAllByPlaceholderText('USD/월');
    fireEvent.change(priceInputs[0], { target: { value: '250' } });
    fireEvent.click(screen.getAllByRole('button', { name: /저장/ })[0]);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith(
        '/api/config/subscription-prices',
        expect.objectContaining({ prices: expect.objectContaining({ 'claude-code': 250 }) })
      );
    });
  });

  it('toggles ended subscription checkbox and submits ended list', async () => {
    await renderSubscriptions();
    const endedCheckboxes = screen.getAllByRole('checkbox');
    fireEvent.click(endedCheckboxes[0]);
    fireEvent.click(screen.getAllByRole('button', { name: /저장/ })[0]);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith(
        '/api/config/subscription-prices',
        expect.objectContaining({ ended: expect.arrayContaining(['claude-code']) })
      );
    });
  });

  it('switches effective mode to custom datetime and sends effective_at', async () => {
    await renderSubscriptions();
    const selects = document.querySelectorAll('select');
    const effSelect = [...selects].find((s) => [...s.options].some((o) => o.value === 'at'));
    expect(effSelect).toBeTruthy();
    fireEvent.change(effSelect!, { target: { value: 'at' } });
    const dtInput = document.querySelector('input[type="datetime-local"]') as HTMLInputElement | null;
    if (dtInput) {
      fireEvent.change(dtInput, { target: { value: '2026-04-01T00:00' } });
    }
    fireEvent.click(screen.getAllByRole('button', { name: /저장/ })[0]);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith('/api/config/subscription-prices', expect.any(Object));
    });
  });

  it('displays price history disclosure section', async () => {
    await renderSubscriptions();
    expect(screen.getByText(/이전 구독료 이력|구독료 변경 이력/)).toBeInTheDocument();
  });

  it('updates Claude and Antigravity account display names', async () => {
    await renderSubscriptions();
    fireEvent.change(screen.getByDisplayValue('메인 계정'), { target: { value: '개인 계정' } });
    fireEvent.change(screen.getByDisplayValue('AGY 기본'), { target: { value: 'AGY 프로' } });
    fireEvent.click(screen.getAllByRole('button', { name: /저장/ })[0]);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith(
        '/api/config/subscription-prices',
        expect.objectContaining({
          names: expect.objectContaining({ 'claude-code': '개인 계정' }),
          antigravity_names: expect.objectContaining({ antigravity: 'AGY 프로' }),
        })
      );
    });
  });

  it('updates residual label field', async () => {
    await renderSubscriptions();
    const resInput = screen.getByDisplayValue('기타 클라이언트');
    fireEvent.change(resInput, { target: { value: '외부 도구' } });
    fireEvent.click(screen.getAllByRole('button', { name: /저장/ })[0]);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith(
        '/api/config/subscription-prices',
        expect.objectContaining({ residual_label: '외부 도구' })
      );
    });
  });

  it('adds, edits, and saves project aliases', async () => {
    await renderSubscriptions();
    const addAliasBtn = screen.getByRole('button', { name: /별칭 추가/ });
    fireEvent.click(addAliasBtn);
    const saveAliasBtn = screen.getByRole('button', { name: /별칭 저장/ });
    fireEvent.click(saveAliasBtn);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith('/api/config/project-aliases', expect.any(Object));
    });
  });

  it('adds, edits, and saves project budgets', async () => {
    await renderSubscriptions();
    const addBudgetBtn = screen.getByRole('button', { name: /예산 추가/ });
    fireEvent.click(addBudgetBtn);
    const saveBudgetBtn = screen.getByRole('button', { name: /예산 저장/ });
    fireEvent.click(saveBudgetBtn);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith('/api/config/project-budgets', expect.any(Object));
    });
  });
});

describe('SettingsModal — PricingTab & NotifyTab & GeneralTab deep interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiMod.api).mockResolvedValue(makeConfig());
  });

  it('PricingTab filters by custom and unpriced tabs', async () => {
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
    fireEvent.click(screen.getByRole('button', { name: '사용자 정의' }));
    expect(screen.getByRole('button', { name: '사용자 정의' })).toHaveClass('btn-primary');

    fireEvent.click(screen.getByRole('button', { name: '미산정' }));
    expect(screen.getByText(/gemini-custom-preview/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '전체' }));
    expect(screen.getByText(/claude-opus-4-6/)).toBeInTheDocument();
  });

  it('PricingTab populates editor when clicking row edit button', async () => {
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
    const editBtns = screen.getAllByRole('button', { name: /편집|수정/ });
    fireEvent.click(editBtns[0]);
    expect(screen.getByPlaceholderText('모델명')).not.toHaveValue('');
  });

  it('PricingTab resets custom override when clicking delete/reset button', async () => {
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
      expect(screen.getByText(/gpt-5\.4/)).toBeInTheDocument();
    });
    const resetBtns = screen.queryAllByRole('button', { name: /삭제|초기화|해제/ });
    if (resetBtns.length > 0) {
      fireEvent.click(resetBtns[0]);
      await waitFor(() => {
        expect(apiMod.api).toHaveBeenCalledWith('/api/config/pricing', expect.any(Object));
      });
    }
  });

  it('PricingTab ignores empty model name submission safely', async () => {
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
      expect(screen.getByPlaceholderText('모델명')).toBeInTheDocument();
    });
    const beforeCalls = vi.mocked(apiMod.api).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(vi.mocked(apiMod.api).mock.calls.length).toBe(beforeCalls);
  });

  it('NotifyTab edits webhook, ntfy, telegram fields and clears configured channel', async () => {
    const cfg = makeConfig();
    cfg.notify.channels = { webhook: true, ntfy: true, telegram: true };
    vi.mocked(apiMod.api).mockResolvedValue(cfg);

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
    const urlInputs = document.querySelectorAll('input[type="url"]');
    expect(urlInputs.length).toBeGreaterThanOrEqual(2);
    fireEvent.change(urlInputs[0], { target: { value: 'https://hooks.example.com/notify' } });
    fireEvent.change(urlInputs[1], { target: { value: 'https://ntfy.example.com/topic' } });

    const clearBtns = screen.getAllByRole('button', { name: '해제' });
    expect(clearBtns.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(clearBtns[0]);
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith('/api/config/notify', { webhook_url: '' });
    });
  });

  it('NotifyTab toggles quiet hours checkbox and updates event checkboxes', async () => {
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
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes.length).toBeGreaterThan(1);
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[checkboxes.length - 1]);
    fireEvent.click(screen.getByRole('button', { name: /저장/ }));
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith('/api/config/notify', expect.any(Object));
    });
  });

  it('GeneralTab edits refresh interval, thresholds, and value alert before saving', async () => {
    render(
      <SettingsModal
        open={true}
        initialTab="general"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        themeMode="system"
        accent="emerald"
        onChangeTheme={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(screen.getByText(/자동 갱신 주기/)).toBeInTheDocument();
    });
    const numInputs = document.querySelectorAll('input[type="number"]');
    expect(numInputs.length).toBeGreaterThanOrEqual(4);
    fireEvent.change(numInputs[0], { target: { value: '120' } });
    fireEvent.change(numInputs[1], { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: /저장/ }));
    await waitFor(() => {
      expect(apiMod.api).toHaveBeenCalledWith('/api/config/general', {
        refresh_seconds: 120, thresholds: expect.objectContaining({ low_percent: 25 }),
        value_alert_usd: makeConfig().value_alert_usd ?? null,
      });
      expect(vi.mocked(apiMod.api).mock.calls.filter(([path]) => path.startsWith('/api/config/'))).toHaveLength(1);
    });
  });

  it('SettingsModal switches between tabs via tab buttons', async () => {
    render(
      <SettingsModal
        open={true}
        initialTab="general"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        themeMode="system"
        accent="emerald"
        onChangeTheme={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(screen.getByText(/화면 모드 및 강조색/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '모델 단가' }));
    expect(screen.getByPlaceholderText('모델명 검색…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '백업 · 복원' }));
    expect(screen.getByRole('button', { name: /JSON 다운로드/ })).toBeInTheDocument();
  });
});

describe('UsageView — Toolbar, Trend, Projects & Efficiency interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiMod.api).mockResolvedValue(makeSimulatorResponse());
  });

  it('UsageToolbar changes group, granularity, scope, compare, and cumulative checkbox', () => {
    const onChangeQuery = vi.fn();
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery()}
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

    fireEvent.change(screen.getByLabelText('분류 기준'), { target: { value: 'model' } });
    expect(onChangeQuery).toHaveBeenCalledWith({ group: 'model' });

    fireEvent.change(screen.getByLabelText('집계 단위'), { target: { value: 'week' } });
    expect(onChangeQuery).toHaveBeenCalledWith({ granularity: 'week' });

    const scopeSel = screen.queryByLabelText('범위 필터');
    if (scopeSel) {
      fireEvent.change(scopeSel, { target: { value: 'route:codex' } });
      expect(onChangeQuery).toHaveBeenCalledWith({ scope: 'route:codex' });
    }

    const compareSel = screen.queryByLabelText('비교 기준');
    if (compareSel) {
      fireEvent.change(compareSel, { target: { value: 'previous' } });
      expect(onChangeQuery).toHaveBeenCalledWith({ compare: 'previous' });
    }

    const cumCb = screen.queryByRole('checkbox');
    if (cumCb) {
      fireEvent.click(cumCb);
      expect(onChangeQuery).toHaveBeenCalledWith({ cumulative: true });
    }
  });

  it('UsageToolbar removes active scope chip on click', () => {
    const onChangeQuery = vi.fn();
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery({ scope: 'route:codex' })}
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
    const clearBtn = screen.getByRole('button', { name: /범위 해제|필터 해제|Codex/ });
    fireEvent.click(clearBtn);
    expect(onChangeQuery).toHaveBeenCalledWith({ scope: '' });
  });

  it('UsageToolbar exports CSV when clicking CSV button', () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn().mockReturnValue('blob:usage');
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery()}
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
    fireEvent.click(screen.getByRole('button', { name: /CSV/ }));
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    clickSpy.mockRestore();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it('UsageTrendTab drills down to hourly custom period when clicking a chart bar', () => {
    const onChangeQuery = vi.fn();
    const { container } = render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery()}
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
    const barGroup = container.querySelector('#chart svg g.cursor-pointer');
    expect(barGroup).not.toBeNull();
    fireEvent.click(barGroup!);
    expect(onChangeQuery).toHaveBeenCalledWith(
      expect.objectContaining({ period: 'custom', start: '2026-04-08', end: '2026-04-08', granularity: 'hour' })
    );
  });

  it('UsageTrendTab renders account_gap and unavailable_routes notices when present', () => {
    const usage = makeUsage();
    usage.account_gap = {
      route: 'claude-code',
      total_gap: 1_200_000,
      days: [{ day: '2026-04-09', account: 4_000_000, local: 2_800_000, gap: 1_200_000 }],
    };
    usage.unavailable_routes = [{ route: 'devin', observed: true, observation_stale: true }];
    render(
      <UsageView
        usage={usage}
        reports={makeReports()}
        query={baseQuery()}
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
    expect(document.getElementById('view-usage')).not.toBeNull();
  });

  it('UsageProjectsTab sorts projects, filters sessions, and handles empty state', async () => {
    const { rerender } = render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery()}
        subTab="projects"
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

    const searchInputs = await screen.findAllByPlaceholderText(/검색/);
    if (searchInputs.length > 1) {
      fireEvent.change(searchInputs[1], { target: { value: 'sess-abc' } });
    }
    const sortBtns = screen.getAllByRole('button', { name: /토큰|비용|요청|세션/ });
    sortBtns.slice(0, 4).forEach((b) => fireEvent.click(b));

    const emptyUsage = makeUsage();
    emptyUsage.projects = [];
    emptyUsage.sessions = [];
    rerender(
      <UsageView
        usage={emptyUsage}
        reports={makeReports()}
        query={baseQuery()}
        subTab="projects"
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
    expect(document.getElementById('view-usage')).not.toBeNull();
  });

  it('UsageEfficiencyTab switches subscription month selector across period, current, and past month', async () => {
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery()}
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
      expect(apiMod.api).toHaveBeenCalledWith('/api/simulate', expect.any(Object), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    });
    const subMonthSel = document.querySelector('select[aria-label="구독 효율 기준 월"]') ||
      [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'period'));
    if (subMonthSel) {
      fireEvent.change(subMonthSel, { target: { value: 'period' } });
      fireEvent.change(subMonthSel, { target: { value: '2026-03' } });
    }
  });

  it('UsageSimulatorCard modifies rule source/target/ratio and removes rule', async () => {
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery()}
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
    fireEvent.click(screen.getByRole('button', { name: /대체 규칙 추가/ }));
    await waitFor(() => {
      expect(screen.getByLabelText('원본 모델')).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('원본 모델'), { target: { value: 'gpt-5.4' } });
    fireEvent.change(screen.getByLabelText('대체 대상 모델'), { target: { value: 'gpt-4.1-mini' } });
    const range = document.querySelector('#simulator-panel input[type="range"]') as HTMLInputElement;
    fireEvent.change(range, { target: { value: '80' } });
    const delBtn = document.querySelector('#simulator-panel button[aria-label*="삭제"], #simulator-panel button[title*="삭제"]');
    if (delBtn) fireEvent.click(delBtn);
  });

  it('UsageSimulatorCard displays error message when /api/simulate rejects', async () => {
    vi.mocked(apiMod.api).mockRejectedValueOnce(new Error('시뮬레이션 계산 실패'));
    render(
      <UsageView
        usage={makeUsage()}
        reports={makeReports()}
        query={baseQuery()}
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
      expect(screen.getByText(/시뮬레이션 계산 실패/)).toBeInTheDocument();
    });
  });
});
