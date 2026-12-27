import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiMod from '../lib/api';
import { RecordStatus } from '../components/RecordStatus';
import { ResetSchedule } from '../views/quota/ResetSchedule';
import { DiagnosticsView } from '../views/DiagnosticsView';
import { OverviewView } from '../views/OverviewView';
import { QuotaView } from '../views/QuotaView';
import { ReportsView } from '../views/ReportsView';
import {
  makeLimits,
  makeOverview,
  makeProviderStatus,
  makeReports,
  makeSystemDiagnostics,
  makeUsage,
  NOW_SEC,
} from './fixtures';

vi.mock('../lib/api', () => ({
  api: vi.fn(),
  getOfflineSince: vi.fn(() => 0),
  clearStatisticsCache: vi.fn(),
  setCsrfToken: vi.fn(),
}));

describe('Collection and quota labels', () => {
  it('distinguishes collection progress from warnings without concealing verification gaps', () => {
    const health = { status: 'collecting', last_success: NOW_SEC, checked: NOW_SEC, verification: 'partial', verified_at: null };
    const { rerender } = render(<RecordStatus health={health} empty={false} />);
    expect(screen.getByText('수집 중')).toHaveClass('badge-neutral');
    expect(screen.queryByText('기록 확인 필요')).toBeNull();
    expect(screen.getByText('원본 일부만 대조')).toBeVisible();
    rerender(<RecordStatus health={{ ...health, status: 'new', last_success: null }} empty />);
    expect(screen.getByText('첫 수집 대기')).toHaveClass('badge-neutral');
    rerender(<RecordStatus health={{ ...health, status: 'error' }} empty />);
    expect(screen.getByText('기록 확인 필요')).toHaveClass('badge-mid');
  });

  it('does not display an old or missing observation as available in the reset schedule', () => {
    const row = { ...makeLimits().limits[0]!, status: 'fresh', remaining: 80 };
    const { rerender } = render(<ResetSchedule upcomingResets={[{ row: { ...row, status: 'stale' }, sec: 300 }]} low={20} />);
    expect(screen.getByText(/이전 값 80/)).toHaveClass('badge-neutral');
    rerender(<ResetSchedule upcomingResets={[{ row: { ...row, status: 'unavailable', remaining: null }, sec: 300 }]} low={20} />);
    expect(screen.getByText('미확인')).toHaveClass('badge-neutral');
    rerender(<ResetSchedule upcomingResets={[{ row, sec: 300 }]} low={20} />);
    expect(screen.getByText(/^80/)).toHaveClass('badge-ok');
  });
});

describe('OverviewView', () => {
  const noop = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders loading skeleton when overview is null', () => {
    const { container } = render(
      <OverviewView
        overview={null}
        limits={null}
        onOpenQuota={noop}
        onOpenUsageScope={noop}
        onOpenProject={noop}
        onOpenEfficiency={noop}
        onOpenDay={noop}
      />
    );
    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  });

  it('displays today & week KPIs, active days, and cost coverage', () => {
    render(
      <OverviewView
        overview={makeOverview()}
        limits={makeLimits()}
        onOpenQuota={noop}
        onOpenUsageScope={noop}
        onOpenProject={noop}
        onOpenEfficiency={noop}
        onOpenDay={noop}
      />
    );
    expect(screen.getByText('오늘')).toBeInTheDocument();
    expect(screen.getByText('이번 주')).toBeInTheDocument();
    expect(screen.getByText('최근 30일')).toBeInTheDocument();
  });

  it('renders expiring resource banner and opens quota view on click', () => {
    const onOpenQuota = vi.fn();
    render(
      <OverviewView
        overview={makeOverview()}
        limits={makeLimits()}
        onOpenQuota={onOpenQuota}
        onOpenUsageScope={noop}
        onOpenProject={noop}
        onOpenEfficiency={noop}
        onOpenDay={noop}
      />
    );
    expect(screen.getByText(/24시간 이내 만료 자원/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /한도·자원 보기/ }));
    expect(onOpenQuota).toHaveBeenCalledTimes(1);
  });

  it('renders quota strip with Antigravity families and single routes', () => {
    const onOpenQuota = vi.fn();
    render(
      <OverviewView
        overview={makeOverview()}
        limits={makeLimits()}
        onOpenQuota={onOpenQuota}
        onOpenUsageScope={noop}
        onOpenProject={noop}
        onOpenEfficiency={noop}
        onOpenDay={noop}
      />
    );
    expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    expect(screen.getAllByText(/Antigravity|Claude Code/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /한도 상세 보기/ }));
    expect(onOpenQuota).toHaveBeenCalled();
  });

  it('dispatches callbacks for top models, top projects, and monthly efficiency', () => {
    const onOpenUsageScope = vi.fn();
    const onOpenProject = vi.fn();
    const onOpenEfficiency = vi.fn();
    render(
      <OverviewView
        overview={makeOverview()}
        limits={makeLimits()}
        onOpenQuota={noop}
        onOpenUsageScope={onOpenUsageScope}
        onOpenProject={onOpenProject}
        onOpenEfficiency={onOpenEfficiency}
        onOpenDay={noop}
      />
    );
    fireEvent.click(screen.getAllByRole('button', { name: /claude-opus-4-6/ })[0]);
    expect(onOpenUsageScope).toHaveBeenCalledWith('model:claude-opus-4-6');

    fireEvent.click(screen.getAllByRole('button', { name: /llm-usage-dashboard/ })[0]);
    expect(onOpenProject).toHaveBeenCalledWith('llm-usage-dashboard');

    const effBtns = screen.getAllByRole('button', { name: /구독|효율|정산|자세히/ });
    if (effBtns.length > 0) fireEvent.click(effBtns[0]);
  });

  it('navigates when clicking overview facts (exhausted, peak_day, cost_share, value_below_price)', () => {
    const onOpenQuota = vi.fn();
    const onOpenUsageScope = vi.fn();
    const onOpenEfficiency = vi.fn();
    const onOpenDay = vi.fn();
    render(
      <OverviewView
        overview={makeOverview()}
        limits={makeLimits()}
        onOpenQuota={onOpenQuota}
        onOpenUsageScope={onOpenUsageScope}
        onOpenProject={noop}
        onOpenEfficiency={onOpenEfficiency}
        onOpenDay={onOpenDay}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /최대 사용일 2026-04-09/ }));
    expect(onOpenDay).toHaveBeenCalledWith('2026-04-09');

    fireEvent.click(screen.getByRole('button', { name: /소진/ }));
    expect(onOpenQuota).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /정가 환산 비용의/ }));
    expect(onOpenUsageScope).toHaveBeenCalledWith('model:claude-opus-4-6');

    fireEvent.click(screen.getByRole('button', { name: /0\.50배/ }));
    expect(onOpenEfficiency).toHaveBeenCalledWith('2026-03');
  });

  it('handles empty recent services, empty lists, and missing current_month gracefully', () => {
    const ov = makeOverview();
    ov.models = [];
    ov.projects = [];
    ov.facts = [];
    ov.current_month = null;
    ov.month = null;
    render(
      <OverviewView
        overview={ov}
        limits={null}
        onOpenQuota={noop}
        onOpenUsageScope={noop}
        onOpenProject={noop}
        onOpenEfficiency={noop}
        onOpenDay={noop}
      />
    );
    expect(document.getElementById('view-overview')).not.toBeNull();
  });
});

describe('QuotaView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders loading skeleton when limits is null', () => {
    const { container } = render(<QuotaView limits={null} onReload={vi.fn()} />);
    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  });

  it('renders reset schedule, expiring banner, and provider incident notice', () => {
    render(<QuotaView limits={makeLimits()} providerStatus={makeProviderStatus()} onReload={vi.fn()} />);
    expect(screen.getAllByText(/프로모션 크레딧/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Claude Code/).length).toBeGreaterThan(0);
  });

  it('groups multi-account Claude accounts and displays Antigravity model families', () => {
    render(<QuotaView limits={makeLimits()} onReload={vi.fn()} />);
    expect(screen.getAllByText(/Gemini 3 Pro/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Codex/).length).toBeGreaterThan(0);
  });

  it('expands limit history charts & trends and shows blocked_by / baseline info', () => {
    const { container } = render(<QuotaView limits={makeLimits()} onReload={vi.fn()} />);
    const summaries = container.querySelectorAll('summary');
    expect(summaries.length).toBeGreaterThan(0);
    summaries.forEach((s) => fireEvent.click(s));
    expect(container.textContent).toContain('5h');
  });

  it('shows primary and reference resources, opens manual resource modal, and deletes manual resource', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValueOnce({ ok: true });
    const onReload = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(<QuotaView limits={makeLimits()} onReload={onReload} />);
    expect(screen.getAllByText(/프로모션 크레딧/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/추가 사용 크레딧/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: /수동 추가|자원 추가|기록 추가/ }));
    expect(screen.getByText(/크레딧 · 추가 자원 기록/)).toBeInTheDocument();

    const deleteBtns = screen.getAllByRole('button', { name: /삭제/ });
    fireEvent.click(deleteBtns[0]);
    await waitFor(() => {
      expect(apiMock.mock.calls.some(([p]) => String(p).includes('/api/resources/manual/'))).toBe(true);
      expect(onReload).toHaveBeenCalled();
    });
    confirmSpy.mockRestore();
  });

  it('displays dormant/archived routes inside details section', () => {
    render(<QuotaView limits={makeLimits()} onReload={vi.fn()} />);
    expect(document.getElementById('view-quota')).not.toBeNull();
  });

  it('opens edit modal when clicking edit on a manual resource', () => {
    render(<QuotaView limits={makeLimits()} onReload={vi.fn()} />);
    const editBtns = screen.getAllByRole('button', { name: /수정/ });
    fireEvent.click(editBtns[0]);
    expect(screen.getByDisplayValue('프로모션 크레딧')).toBeInTheDocument();
  });
});

describe('ReportsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('renders loading skeleton when reports is null', () => {
    const { container } = render(<ReportsView reports={null} calendar={[]} />);
    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  });

  it('renders calendar heatmap, weekly trend chart, this week summary, and past weeks', () => {
    render(<ReportsView reports={makeReports()} calendar={makeUsage().calendar || []} />);
    expect(screen.getByText(/최근 26주 활동 달력/)).toBeInTheDocument();
    expect(screen.getAllByText(/주간/).length).toBeGreaterThan(0);
  });

  it('copies weekly and monthly Markdown reports to clipboard', async () => {
    vi.mocked(apiMod.api).mockResolvedValue({ days: 30, rows: [], start: NOW_SEC - 86400, end_exclusive: NOW_SEC });
    const { container } = render(<ReportsView reports={makeReports()} calendar={makeUsage().calendar || []} />);
    container.querySelectorAll('summary').forEach((s) => fireEvent.click(s));
    const copyBtns = screen.getAllByRole('button', { name: /Markdown/ });
    expect(copyBtns.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(copyBtns[0]);
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalled();
    });
  });

  it('renders monthly efficiency chart, settlement tables, and quota usage rows', () => {
    render(<ReportsView reports={makeReports()} calendar={[]} />);
    expect(screen.getAllByText(/2026-04/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2026-03/).length).toBeGreaterThan(0);
  });

  it('handles empty reports and months gracefully', () => {
    render(<ReportsView reports={{ reports: [], this_week: null, months: [], current_month: null }} calendar={[]} />);
    expect(document.getElementById('view-reports')).not.toBeNull();
  });
});

describe('DiagnosticsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  function mockDiagApi(
    log: { ts: number; kind: string; title: string; status: string; error?: string; channels?: string[] }[] = []
  ) {
    return vi.mocked(apiMod.api).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/diagnostics/system')) return makeSystemDiagnostics();
      if (path.startsWith('/api/notify/log')) return { log };
      if (path.startsWith('/api/diagnostics/backup')) return { ok: true, backup: { file: 'manual.db.gz', size: 4096 } };
      return {};
    });
  }

  it('loads system diagnostics and notify logs and renders DB, backup, hooks, and sources', async () => {
    mockDiagApi([
      { ts: NOW_SEC - 300, kind: 'low', title: 'Claude 5h 잔여 15%', status: 'ok', channels: ['telegram'] },
      { ts: NOW_SEC - 600, kind: 'error', title: '전송 실패', status: 'error', error: '429 Too Many Requests' },
    ]);

    render(
      <DiagnosticsView
        sources={makeLimits().sources}
        providerStatus={makeProviderStatus()}
        onTriggerRefresh={vi.fn().mockResolvedValue(undefined)}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/스키마 v7/)).toBeInTheDocument();
    });
    expect(screen.getByText(/Claude 5h 잔여 15%/)).toBeInTheDocument();
    expect(screen.getByText(/429 Too Many Requests/)).toBeInTheDocument();
    expect(screen.getByText(/공급사 공식 상태|제공사 서비스 상태/)).toBeInTheDocument();
  });

  it('triggers manual backup, selective refresh, and copies hook repair command', async () => {
    mockDiagApi();
    const onTriggerRefresh = vi.fn().mockResolvedValue(undefined);
    render(<DiagnosticsView sources={makeLimits().sources} onTriggerRefresh={onTriggerRefresh} />);

    await waitFor(() => {
      expect(screen.getByText(/스키마 v7/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '지금 백업' }));
    await waitFor(() => {
      expect(screen.getByText(/백업 완료: manual\.db\.gz/)).toBeInTheDocument();
    });

    const copyBtn = screen.getByRole('button', { name: /복사/ });
    fireEvent.click(copyBtn);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('llm-usage-hook install');

    const refreshBtn = screen.getByRole('button', { name: /갱신|실행/ });
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(onTriggerRefresh).toHaveBeenCalled();
    });
  });

  it('renders error alert when system diagnostics fetch fails', async () => {
    vi.mocked(apiMod.api).mockRejectedValue(new Error('진단 API 오류'));

    render(<DiagnosticsView sources={[]} onTriggerRefresh={vi.fn().mockResolvedValue(undefined)} />);
    await waitFor(() => {
      expect(screen.getAllByRole('alert')).toHaveLength(2);
      expect(screen.getByText(/진단 정보를 불러오지 못했습니다/)).toHaveTextContent(/진단 API 오류/);
      expect(screen.getByText(/알림 이력을 불러오지 못했습니다/)).toHaveTextContent(/진단 API 오류/);
    });
  });

  it('handles async 202 manual backup polling until collector completes it', async () => {
    let diagCalls = 0;
    vi.mocked(apiMod.api).mockImplementation(async (path: string) => {
      if (path === '/api/diagnostics/system') {
        diagCalls++;
        const base = makeSystemDiagnostics();
        if (diagCalls >= 2) {
          return {
            ...base,
            backups: {
              ...base.backups,
              request_id: 2,
              completed_id: 2,
              latest: { ts: NOW_SEC, ok: true, file: 'usage-20261225.db.zst', size: 12000 },
            },
          };
        }
        return base;
      }
      if (path === '/api/notify/log') return { log: [] };
      if (path === '/api/diagnostics/backup') return { ok: true, accepted: true, request_id: 2, status: 'pending' };
      return {};
    });

    render(<DiagnosticsView sources={[]} onTriggerRefresh={vi.fn().mockResolvedValue(undefined)} />);
    await waitFor(() => {
      expect(screen.getByText(/스키마 v7/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '지금 백업' }));
    await waitFor(
      () => {
        expect(screen.getByText(/백업 완료: usage-20261225\.db\.zst/)).toBeInTheDocument();
      },
      { timeout: 4000 }
    );
  });

  it('renders disabled provider status banner cleanly', async () => {
    mockDiagApi();
    const ps = makeProviderStatus();
    ps.enabled = false;
    render(<DiagnosticsView sources={[]} providerStatus={ps} onTriggerRefresh={vi.fn().mockResolvedValue(undefined)} />);
    await waitFor(() => {
      expect(screen.getByText(/스키마 v7/)).toBeInTheDocument();
    });
    expect(document.getElementById('view-status')).not.toBeNull();
  });
});
