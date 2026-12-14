import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexTaskDrawer } from '../components/drawers/CodexTaskDrawer';
import { ManualResourceModal } from '../components/drawers/ManualResourceModal';
import { ProjectDrawer } from '../components/drawers/ProjectDrawer';
import { SessionDrawer } from '../components/drawers/SessionDrawer';
import { ShortcutModal } from '../components/drawers/ShortcutModal';
import { Header } from '../components/Header';
import * as apiMod from '../lib/api';
import {
  makeCodexActivityDetail,
  makeManualResource,
  makeProjectDetail,
  makeSessionDetail,
  NOW_SEC,
} from './fixtures';

vi.mock('../lib/api', () => ({
  api: vi.fn(),
  getOfflineSince: vi.fn(() => 0),
  clearOfflineCache: vi.fn(),
  setCsrfToken: vi.fn(),
}));

describe('Header', () => {
  it('renders nav tabs, badges, offline banner, and dispatches action callbacks', () => {
    const onSelectView = vi.fn();
    const onRefresh = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenShortcuts = vi.fn();
    const onToggleTheme = vi.fn();

    render(
      <Header
        view="overview"
        onSelectView={onSelectView}
        collectedAt={NOW_SEC - 120}
        offlineSince={NOW_SEC - 600}
        refreshing={false}
        onRefresh={onRefresh}
        problemCount={2}
        expiringCount={1}
        onOpenSettings={onOpenSettings}
        onOpenShortcuts={onOpenShortcuts}
        resolvedTheme="light"
        themeMode="system"
        onToggleTheme={onToggleTheme}
      />
    );

    expect(screen.getByText(/오프라인/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /한도/ }));
    expect(onSelectView).toHaveBeenCalledWith('quota');

    fireEvent.click(screen.getByRole('button', { name: /새로고침/ }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /설정/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /단축키/ }));
    expect(onOpenShortcuts).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /다크 모드로 전환/ }));
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
  });
});

describe('Drawers and Modals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('SessionDrawer loads and displays session details, tree, cache hours, and error state', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValueOnce(makeSessionDetail());
    const onClose = vi.fn();

    const { rerender } = render(<SessionDrawer sessionId="sess-abcdef123456" onClose={onClose} />);
    await waitFor(() => {
      expect(screen.getAllByText(/claude-opus-4-6/).length).toBeGreaterThan(0);
    });
    expect(screen.getByText(/claude-sonnet-4-6/)).toBeInTheDocument();

    apiMock.mockRejectedValueOnce(new Error('세션 조회 실패'));
    rerender(<SessionDrawer sessionId="sess-err" onClose={onClose} />);
    await waitFor(() => {
      expect(screen.getByText(/세션 조회 실패/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('ProjectDrawer loads project details, aliases, budget, and allows selecting a session', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValueOnce(makeProjectDetail());
    const onClose = vi.fn();
    const onSelectSession = vi.fn();

    render(<ProjectDrawer projectName="llm-usage-dashboard" onClose={onClose} onSelectSession={onSelectSession} />);
    await waitFor(() => {
      expect(screen.getByText(/병합된 별칭: old-dash/)).toBeInTheDocument();
    });
    expect(screen.getByText(/claude-opus-4-6/)).toBeInTheDocument();
    const sessBtn = screen.getByRole('button', { name: /sess-abc/ });
    fireEvent.click(sessBtn);
    expect(onSelectSession).toHaveBeenCalledWith('sess-abcdef123456');
  });

  it('CodexTaskDrawer loads task runs, PRs, and thread consumption', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValueOnce(makeCodexActivityDetail());
    const onClose = vi.fn();

    render(<CodexTaskDrawer taskKey="task-key-1" onClose={onClose} />);
    await waitFor(() => {
      expect(screen.getByText(/org\/repo#42/)).toBeInTheDocument();
    });
    expect(screen.getAllByText(/gpt-5\.4/).length).toBeGreaterThan(0);
  });

  it('ManualResourceModal validates input, submits create & edit, and toggles advanced fields', async () => {
    const apiMock = vi.mocked(apiMod.api);
    apiMock.mockResolvedValueOnce({ ok: true });
    const onClose = vi.fn();
    const onSaved = vi.fn();

    const { rerender } = render(
      <ManualResourceModal open={true} editing={null} onClose={onClose} onSaved={onSaved} />
    );

    fireEvent.click(screen.getByRole('button', { name: /고급 조건/ }));
    fireEvent.change(screen.getByPlaceholderText(/프로모션 크레딧/), { target: { value: '신규 크레딧' } });
    fireEvent.change(screen.getByPlaceholderText('50'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: /저장/ }));

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        '/api/resources/manual',
        expect.objectContaining({ label: '신규 크레딧', amount: 30 }),
        { method: 'POST' }
      );
      expect(onSaved).toHaveBeenCalledTimes(1);
    });

    apiMock.mockRejectedValueOnce(new Error('저장 실패'));
    rerender(
      <ManualResourceModal open={true} editing={makeManualResource()} onClose={onClose} onSaved={onSaved} />
    );
    fireEvent.click(screen.getByRole('button', { name: /저장/ }));
    await waitFor(() => {
      expect(screen.getByText(/저장 실패/)).toBeInTheDocument();
    });
  });

  it('ShortcutModal displays shortcuts and closes cleanly', () => {
    const onClose = vi.fn();
    render(<ShortcutModal open={true} onClose={onClose} />);
    expect(screen.getByText('키보드 단축키')).toBeInTheDocument();
    expect(screen.getByText('1 ~ 4')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
