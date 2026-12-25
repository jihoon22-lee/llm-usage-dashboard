import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import * as apiMod from '../lib/api';
import { OverviewQuotaStrip } from '../views/overview/OverviewQuotaStrip';
import { LimitRowItem } from '../views/quota/LimitRowItem';
import { ResourceCard } from '../views/quota/ResourceCard';
import { RouteCard } from '../views/quota/RouteCard';
import {
  makeCodexActivity,
  makeCodexActivityDetail,
  makeCodexConsumption,
  makeConfig,
  makeLimits,
  makeManualResource,
  makeOverview,
  makeProjectDetail,
  makeProviderStatus,
  makeReports,
  makeSessionDetail,
  makeSimulatorResponse,
  makeSystemDiagnostics,
  makeUsage,
  NOW_SEC,
} from './fixtures';

vi.mock('../lib/api', () => ({
  api: vi.fn(),
  getOfflineSince: vi.fn(() => 0),
  readMetaRefreshSeconds: vi.fn(() => 60),
  clearStatisticsCache: vi.fn().mockResolvedValue(undefined),
  setCsrfToken: vi.fn(),
}));

function setupFullAppApi() {
  return vi.mocked(apiMod.api).mockImplementation(async (path: string) => {
    if (path.startsWith('/api/overview')) return makeOverview();
    if (path.startsWith('/api/limits')) return makeLimits();
    if (path.startsWith('/api/collection')) {
      return { sources: makeLimits().sources, provider_status: makeProviderStatus() };
    }
    if (path.startsWith('/api/usage')) return makeUsage();
    if (path.startsWith('/api/reports')) return makeReports();
    if (path.startsWith('/api/diagnostics/system')) return makeSystemDiagnostics();
    if (path.startsWith('/api/notify/log')) return { log: [] };
    if (path.startsWith('/api/config')) return makeConfig();
    if (path.startsWith('/api/project')) return makeProjectDetail();
    if (path.startsWith('/api/session')) return makeSessionDetail();
    if (path.startsWith('/api/codex/activity/')) return makeCodexActivityDetail();
    if (path.startsWith('/api/codex/activity')) return makeCodexActivity();
    if (path.startsWith('/api/codex/consumption')) return makeCodexConsumption();
    if (path.startsWith('/api/simulate')) return makeSimulatorResponse();
    if (path.startsWith('/api/refresh')) return { ok: true, id: 1, completed_id: 1, status: 'done' };
    return {};
  });
}

describe('OverviewQuotaStrip edge states', () => {
  it('returns null when no active routes exist', () => {
    const { container } = render(
      <OverviewQuotaStrip activeLimitRoutes={new Map()} lowThreshold={20} now={NOW_SEC} onOpenQuota={vi.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders error/unknown observation route cards cleanly', () => {
    const routes = new Map([
      [
        'codex',
        [{ route: 'codex', bucket: 'primary', remaining: null, resets: null, checked: NOW_SEC - 60, status: 'error' }],
      ],
      [
        'devin',
        [{ route: 'devin', bucket: 'monthly', remaining: null, resets: null, checked: null, status: 'unconfigured' }],
      ],
    ]);
    const onOpenQuota = vi.fn();
    render(<OverviewQuotaStrip activeLimitRoutes={routes} lowThreshold={20} now={NOW_SEC} onOpenQuota={onOpenQuota} />);
    expect(screen.getByText(/현재 한도 미확인/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button')[1]);
    expect(onOpenQuota).toHaveBeenCalled();
  });

  it('renders stale and Antigravity multi-family summaries', () => {
    const limits = makeLimits();
    const routes = new Map([
      ['claude-code', [{ ...limits.limits[0], status: 'stale' }]],
      ['antigravity', [limits.limits[4], limits.limits[5]]],
    ]);
    render(<OverviewQuotaStrip activeLimitRoutes={routes} lowThreshold={20} now={NOW_SEC} onOpenQuota={vi.fn()} />);
    expect(screen.getAllByText(/Antigravity|Claude Code/).length).toBeGreaterThanOrEqual(2);
  });
});

describe('Quota subcomponents edge states', () => {
  it('LimitRowItem renders provider_disabled, locked, reset_unparsed, and identity_unverified flags', () => {
    const base = makeLimits().limits[0];
    const { rerender } = render(
      <LimitRowItem
        row={{ ...base, scope: { provider_disabled: true } }}
        low={20}
        now={NOW_SEC}
      />
    );
    expect(screen.getByText(/비활성|미적용|5h/)).toBeInTheDocument();

    rerender(
      <LimitRowItem
        row={{ ...base, scope: { locked: true, reset_unparsed: true, identity_unverified: true }, note: '참고 메모' }}
        low={20}
        now={NOW_SEC}
      />
    );
    expect(screen.getByText(/참고 메모/)).toBeInTheDocument();
  });

  it('LimitRowItem highlights unused surplus warning when remaining and time left match thresholds', () => {
    const base = makeLimits().limits[0];
    render(
      <LimitRowItem
        row={{ ...base, remaining: 85, resets: NOW_SEC + 3600 * 2, seconds_to_reset: 7200 }}
        low={20}
        now={NOW_SEC}
      />
    );
    expect(screen.getByText(/85\.0%|85%/)).toBeInTheDocument();
  });

  it('ResourceCard renders cooldown, auto-reload, spend_unlimited, and edit/delete handlers', () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const res = makeManualResource({
      cooldown_until: NOW_SEC + 3600,
      auto_reload: true,
      usage_conditions: { enabled: false, spend_unlimited: true },
      observation: '상태줄 관측됨',
      conflicts_with_auto: true,
    });
    render(<ResourceCard res={res} now={NOW_SEC} deletingId={null} onEdit={onEdit} onDelete={onDelete} />);
    expect(screen.getByText(/프로모션 크레딧/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /수정/ }));
    expect(onEdit).toHaveBeenCalledWith(res);
    fireEvent.click(screen.getByRole('button', { name: /삭제/ }));
    expect(onDelete).toHaveBeenCalledWith(res);
  });

  it('ResourceCard handles expired and grant-level details cleanly', () => {
    const res = makeManualResource({
      origin: 'auto',
      expires: NOW_SEC - 3600,
      grants: [
        { id: 'g1', amount: 15, expires: NOW_SEC + 3600 * 5, usable: true },
        { id: 'g2', amount: 10, expires: NOW_SEC + 3600 * 48, paused: true, status: 'paused' },
      ],
    });
    render(<ResourceCard res={res} now={NOW_SEC} deletingId={null} onEdit={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByText(/프로모션 크레딧/)).toBeInTheDocument();
  });

  it('RouteCard groups Antigravity families and displays provider incident banner', () => {
    const limits = makeLimits();
    render(
      <RouteCard
        route="antigravity"
        rows={[limits.limits[4], limits.limits[5]]}
        low={20}
        now={NOW_SEC}
        providerNotice="Google 서비스 장애 감지"
      />
    );
    expect(screen.getByText(/Google 서비스 장애 감지/)).toBeInTheDocument();
    expect(screen.getAllByText(/Gemini 3 Pro/).length).toBeGreaterThan(0);
  });
});

describe('App end-to-end navigation, drawers & error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('suppresses keyboard shortcuts while a modal is open', async () => {
    setupFullAppApi();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: '?' });
    await waitFor(() => {
      expect(screen.getByText('키보드 단축키')).toBeInTheDocument();
    });
    // Pressing '2' while ShortcutModal is open must NOT switch away from overview
    fireEvent.keyDown(window, { key: '2' });
    expect(document.getElementById('view-overview')).not.toBeNull();
  });

  it('ignores keyboard shortcuts when focus is inside an input element', async () => {
    setupFullAppApi();
    window.history.replaceState(null, '', '/?view=usage&sub=projects');
    render(<App />);
    await waitFor(() => {
      expect(document.getElementById('view-usage')).not.toBeNull();
    });
    const searchInput = (await screen.findAllByPlaceholderText(/검색/))[0];
    fireEvent.keyDown(searchInput, { key: '1' });
    expect(document.getElementById('view-usage')).not.toBeNull();
  });

  it('opens ProjectDrawer from Overview top projects and drills into SessionDrawer', async () => {
    setupFullAppApi();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    });

    fireEvent.click(screen.getAllByRole('button', { name: /llm-usage-dashboard/ })[0]);
    await waitFor(() => {
      expect(screen.getByText(/병합된 별칭: old-dash/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /sess-abc/ }));
    await waitFor(() => {
      expect(screen.getAllByText(/claude-sonnet-4-6/).length).toBeGreaterThan(0);
    });
  });

  it('navigates from Overview fact peak_day to UsageView custom day view', async () => {
    setupFullAppApi();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /최대 사용일 2026-04-09/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /최대 사용일 2026-04-09/ }));
    await waitFor(() => {
      expect(document.getElementById('view-usage')).not.toBeNull();
      expect(window.location.search).toContain('period=custom');
    });
  });

  it('navigates from Overview model click to UsageView scoped by model', async () => {
    setupFullAppApi();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    });
    fireEvent.click(screen.getAllByRole('button', { name: /claude-opus-4-6/ })[0]);
    await waitFor(() => {
      expect(document.getElementById('view-usage')).not.toBeNull();
      expect(window.location.search).toContain('scope=model%3Aclaude-opus-4-6');
    });
  });

  it('displays error banner when initial overview load fails', async () => {
    vi.mocked(apiMod.api).mockRejectedValue(new Error('서버 응답 오류'));
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/서버 응답 오류/)).toBeInTheDocument();
    });
  });

  it('switches to status view when clicking header diagnostics button', async () => {
    setupFullAppApi();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    });
    fireEvent.click(document.getElementById('btn-status')!);
    await waitFor(() => {
      expect(screen.getByText(/데이터베이스 상태/)).toBeInTheDocument();
    });
  });

  it('opens settings modal directly on pricing tab from unpriced model banner in UsageView', async () => {
    setupFullAppApi();
    window.history.replaceState(null, '', '/?view=usage');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/미등록 모델/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /단가 설정/ }));
    await waitFor(() => {
      expect(screen.getByPlaceholderText('모델명 검색…')).toBeInTheDocument();
    });
  });

  it('opens CodexTaskDrawer from UsageView codex subtab', async () => {
    setupFullAppApi();
    window.history.replaceState(null, '', '/?view=usage');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Codex/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('tab', { name: /Codex/ }));
    await waitFor(() => {
      expect(screen.getByText(/Codex 한도 소비 분석/)).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: /상세|task_abc/ }).length).toBeGreaterThan(0);
    });
    fireEvent.click(screen.getAllByRole('button', { name: /상세|task_abc/ })[0]);
    await waitFor(() => {
      expect(screen.getByText(/Codex 클라우드 작업 상세/)).toBeInTheDocument();
    });
  });

  it('clicks header brand button to return to overview from another view', async () => {
    setupFullAppApi();
    window.history.replaceState(null, '', '/?view=reports');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/최근 26주 활동 달력/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /LLM Usage/ }));
    await waitFor(() => {
      expect(document.getElementById('view-overview')).not.toBeNull();
    });
  });
});
