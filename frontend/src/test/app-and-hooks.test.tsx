import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { useTheme } from '../hooks/useTheme';
import { defaultUsageQuery, useUrlState } from '../hooks/useUrlState';
import * as apiMod from '../lib/api';
import {
  makeConfig,
  makeLimits,
  makeOverview,
  makeProviderStatus,
  makeReports,
  makeSystemDiagnostics,
  makeUsage,
} from './fixtures';

vi.mock('../lib/api', () => ({
  api: vi.fn(),
  getOfflineSince: vi.fn(() => 0),
  readMetaRefreshSeconds: vi.fn(() => 60),
  clearStatisticsCache: vi.fn().mockResolvedValue(undefined),
  setCsrfToken: vi.fn(),
}));

function mockApiRouter() {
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
    if (path.startsWith('/api/refresh')) return { ok: true, id: 1, completed_id: 1, status: 'done' };
    return {};
  });
}

describe('useTheme hook', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('initializes, toggles between light and dark, and updates accent', () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.themeMode).toBe('system');
    act(() => {
      result.current.setTheme('dark', 'blue');
    });
    expect(result.current.themeMode).toBe('dark');
    expect(result.current.resolvedTheme).toBe('dark');
    expect(result.current.accent).toBe('blue');

    act(() => {
      result.current.toggleTheme();
    });
    expect(result.current.resolvedTheme).toBe('light');
  });
});

describe('useUrlState hook', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('redirects legacy view parameter to modern ViewId', () => {
    window.history.replaceState(null, '', '/?view=plan');
    const { result } = renderHook(() => useUrlState());
    expect(result.current.view).toBe('quota');
    expect(window.location.search).toContain('view=quota');
  });

  it('parses URL query parameters and updates query cleanly', () => {
    window.history.replaceState(null, '', '/?view=usage&period=30d&granularity=week&group=model&compare=previous&cumulative=1&sub=projects');
    const { result } = renderHook(() => useUrlState());
    expect(result.current.view).toBe('usage');
    expect(result.current.query.period).toBe('30d');
    expect(result.current.query.granularity).toBe('week');
    expect(result.current.query.group).toBe('model');
    expect(result.current.query.cumulative).toBe(true);
    expect(result.current.usageSubTab).toBe('projects');

    act(() => {
      result.current.setQuery(defaultUsageQuery());
    });
    expect(result.current.query.period).toBe(defaultUsageQuery().period);
  });
});

describe('App integration & keyboard shortcuts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('boots into overview view and renders fetched data', async () => {
    mockApiRouter();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    });
    expect(screen.getByText('오늘')).toBeInTheDocument();
  });

  it('switches views via keyboard shortcuts 1-5 and opens settings/shortcuts modals', async () => {
    mockApiRouter();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: '2' });
    await waitFor(() => {
      expect(document.getElementById('view-quota')).not.toBeNull();
    });

    fireEvent.keyDown(window, { key: '3' });
    await waitFor(() => {
      expect(document.getElementById('view-usage')).not.toBeNull();
    });

    fireEvent.keyDown(window, { key: '4' });
    await waitFor(() => {
      expect(screen.getByText(/최근 26주 활동 달력/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: '5' });
    await waitFor(() => {
      expect(screen.getByText(/데이터베이스 상태/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: '?' });
    await waitFor(() => {
      expect(screen.getByText('키보드 단축키')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));

    fireEvent.keyDown(window, { key: ',' });
    await waitFor(() => {
      expect(screen.getByText(/화면 모드 및 강조색/)).toBeInTheDocument();
    });
  });

  it('toggles theme with keyboard shortcut t and triggers manual refresh with r', async () => {
    const apiMock = mockApiRouter();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('실시간 구독 한도 요약')).toBeInTheDocument();
    });

    const before = document.documentElement.dataset.theme;
    fireEvent.keyDown(window, { key: 't' });
    expect(document.documentElement.dataset.theme).not.toBe(before);

    fireEvent.keyDown(window, { key: 'r' });
    await waitFor(() => {
      expect(apiMock.mock.calls.some(([p]) => String(p).startsWith('/api/refresh'))).toBe(true);
    });
  });
});
