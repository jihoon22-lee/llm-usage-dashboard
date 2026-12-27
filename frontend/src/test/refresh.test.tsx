import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardData } from '../hooks/useDashboardData';
import { defaultUsageQuery } from '../hooks/useUrlState';
import { waitForRefresh } from '../lib/refresh';
import { SystemOpsCards } from '../views/diagnostics/SystemOpsCards';
import { makeLimits, makeOverview, makeSystemDiagnostics } from './fixtures';

function reply(data: unknown, status = 200) {
  return Promise.resolve(Response.json(data, { status }));
}

function followUp(status: string, request = 8) {
  return { completed_id: request, follow_up: { request_id: request, status, started: 42, finished: status === 'pending' ? null : 43 } };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('collection status polling', () => {
  it('ignores old and invalid IDs, notifies once and recovers after a brief disconnect', async () => {
    const fast = vi.fn();
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('offline'))
      .mockImplementationOnce(() => reply({}, 503))
      .mockImplementationOnce(() => reply({ completed_id: '8' }))
      .mockImplementationOnce(() => reply(followUp('completed', 7)))
      .mockImplementationOnce(() => reply(followUp('pending')))
      .mockImplementationOnce(() => reply(followUp('pending')))
      .mockImplementationOnce(() => reply(followUp('partial')));
    vi.stubGlobal('fetch', fetch);
    const result = waitForRefresh(8, new AbortController().signal, fast);
    await vi.advanceTimersByTimeAsync(4800);
    expect(fast).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3600);
    expect(await result).toContain('일부 원본 확인 필요');
    expect(fast).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(fetch.mock.calls.every(([path, init]) => path === '/api/collection' && init.method === 'GET')).toBe(true);
  });

  it.each([
    [followUp('completed'), '후속 조회 종료'],
    [followUp('failed'), '후속 조회 실패'],
    [followUp('interrupted'), '후속 조회 중단'],
    [followUp('unknown'), '후속 상태 미확인'],
    [followUp('failed', 9), '기본 갱신 요청을 처리'],
    [{ completed_id: 8 }, '기본 갱신 요청을 처리'],
  ])('does not attribute other provider outcomes to this request, case %#', async (state, label) => {
    vi.stubGlobal('fetch', () => reply(state));
    const result = waitForRefresh(8, new AbortController().signal, vi.fn());
    await vi.advanceTimersByTimeAsync(1200);
    expect(await result).toContain(label);
  });

  it('stops on a client refusal without submitting another request', async () => {
    const fetch = vi.fn(() => reply({}, 403));
    vi.stubGlobal('fetch', fetch);
    const result = waitForRefresh(8, new AbortController().signal, vi.fn());
    await vi.advanceTimersByTimeAsync(1200);
    expect(await result).toContain('완료 여부를 확인하지 못했습니다');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('times out the body at 10s and caps all requests together at 90s from acceptance', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
      signals.push(init.signal!);
      return Promise.resolve({ ok: true, json: () => new Promise(() => {}) });
    });
    const result = waitForRefresh(8, new AbortController().signal, vi.fn());
    const done = vi.fn();
    void result.then(done);
    await vi.advanceTimersByTimeAsync(11_199);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(78_799);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toContain('완료 여부를 확인하지 못했습니다');
    expect(signals.length).toBeGreaterThan(1);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the fast acknowledgement when a later poll reaches the absolute deadline', async () => {
    const fast = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(() => reply(followUp('pending')))
      .mockImplementation(() => new Promise(() => {})));
    const result = waitForRefresh(8, new AbortController().signal, fast);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await result).toContain('기본 갱신은 처리');
    expect(fast).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels the interval and any in-flight request immediately on unmount', async () => {
    const fetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetch);
    for (const delay of [1, 1300]) {
      const controller = new AbortController();
      const result = waitForRefresh(8, controller.signal, vi.fn());
      await vi.advanceTimersByTimeAsync(delay);
      controller.abort();
      await result;
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('dashboard refresh lifecycle', () => {
  function dashboard(accept: () => Promise<Response>, poll = () => reply(followUp('completed'))) {
    const fetch = vi.fn((path: string, _init: RequestInit) => {
      switch (path) {
        case '/api/limits':
        case '/api/limits?summary=1':
        case '/api/limits?history=0': return reply(makeLimits());
        case '/api/overview': return reply(makeOverview());
        case '/api/bootstrap': return reply({ csrf: 'fixture', refresh_seconds: 45 });
        case '/api/collection': return poll();
        case '/api/refresh': return accept();
        default: throw new Error(path);
      }
    });
    vi.stubGlobal('fetch', fetch);
    return { ...renderHook(() => useDashboardData('overview', defaultUsageQuery())), fetch };
  }

  const tick = async (ms = 0) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  };

  it('reloads at the fast acknowledgement and at completion and clears the final notice', async () => {
    const poll = vi.fn().mockImplementationOnce(() => reply(followUp('pending')))
      .mockImplementationOnce(() => reply(followUp('interrupted')));
    const { result, fetch } = dashboard(() => reply({ accepted: true, request_id: 8 }), poll);
    await tick();
    act(() => { void result.current.handleManualRefresh(['codex']); });
    await tick();
    expect(result.current.state.notice).toContain('갱신 요청을 접수');
    expect(result.current.state.loads).toBe(1);
    await tick(1200);
    expect(result.current.state).toMatchObject({ loads: 2, refreshing: true });
    expect(result.current.state.notice).toContain('후속 조회 중');
    await tick(1200);
    expect(result.current.state).toMatchObject({ loads: 3, refreshing: false });
    expect(result.current.state.notice).toContain('후속 조회 중단');
    expect(fetch.mock.calls.filter(([p]) => p === '/api/refresh').map(([, init]) => init.body))
      .toEqual([JSON.stringify({ targets: ['codex'] })]);
    await tick(4000);
    expect(result.current.state.notice).toBe('');
    act(() => result.current.syncRefreshSeconds());
    await tick();
    expect(result.current.state.refreshSeconds).toBe(45);
    await tick(45_000);
    expect(result.current.state.loads).toBe(4);
  });

  it('allows a second target to be submitted but only the latest waiter can announce results', async () => {
    let id = 6;
    const { result, fetch } = dashboard(() => reply({ accepted: true, request_id: ++id }));
    await tick();
    act(() => { void result.current.handleManualRefresh(['codex']); });
    await tick(600);
    act(() => { void result.current.handleManualRefresh(['local']); });
    await tick(1200);
    expect(result.current.state.notice).toContain('후속 조회 종료');
    expect(result.current.state.loads).toBe(2);
    expect(fetch.mock.calls.filter(([p]) => p === '/api/refresh')).toHaveLength(2);
    expect(fetch.mock.calls.filter(([p]) => p === '/api/collection')).toHaveLength(1);
  });

  it('reports bad acknowledgements and POST errors without polling or retrying the POST', async () => {
    const accept = vi.fn().mockImplementationOnce(() => reply({}))
      .mockImplementationOnce(() => reply({ error: '거절됨' }, 400));
    const { result, fetch } = dashboard(accept);
    await tick();
    await act(() => result.current.handleManualRefresh());
    expect(result.current.state.notice).toContain('요청 ID');
    await act(() => result.current.handleManualRefresh());
    expect(result.current.state).toMatchObject({ refreshing: false, notice: '', error: '거절됨' });
    expect(accept).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.some(([p]) => p === '/api/collection')).toBe(false);
  });

  it('shows both the pending request and the previous interrupted follow-up in diagnostics', async () => {
    const sysInfo = makeSystemDiagnostics();
    const onTriggerRefresh = vi.fn().mockResolvedValue(undefined);
    sysInfo.refresh = { ...sysInfo.refresh, request_id: 9, completed_id: 8,
      follow_up: { request_id: 8, status: 'interrupted', started: 42, finished: 45 } };
    render(<SystemOpsCards sysInfo={sysInfo} onReloadSystem={vi.fn()} onTriggerRefresh={onTriggerRefresh} />);
    expect(screen.getByText(/#9 · 기본 처리 대기/)).toBeVisible();
    expect(screen.getByText(/#8 · 후속 조회 중단/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('갱신 대상 선택'), { target: { value: 'codex' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '실행' })); });
    expect(onTriggerRefresh).toHaveBeenCalledWith(['codex']);
  });
});
