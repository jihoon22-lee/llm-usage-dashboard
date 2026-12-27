import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useSessionPage } from '../hooks/useSessionPage';
import { api, getOfflineSince } from '../lib/api';
import { makeUsage } from './fixtures';

vi.mock('../lib/api', () => ({ api: vi.fn(), getOfflineSince: vi.fn() }));
beforeEach(() => vi.resetAllMocks());

it('searches past the preview, retains the scope, and ignores an older page', async () => {
  const usage = { ...makeUsage(), scope: 'project:demo', sessions_total: 192 };
  const top = usage.sessions[0];
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  vi.mocked(api)
    .mockReturnValueOnce(pending)
    .mockResolvedValue({
      matched: 1,
      total: 192,
      page_size: 50,
      page: 1,
      items: [{ ...top, session: 'found' }],
    });
  const { result } = renderHook(() => useSessionPage(usage));
  expect(result.current.pages).toBe(4);
  expect(result.current.rows[0]).toBe(top);
  expect(api).not.toHaveBeenCalled();
  act(() => result.current.update({ page: 2 }));
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  act(() => result.current.update({ q: 'Found', kind: 'sub' }));
  expect(result.current.loading).toBe(true);
  expect(result.current.rows).toHaveLength(0);
  await waitFor(() => expect(result.current.rows[0]?.session).toBe('found'));
  const calls = vi.mocked(api).mock.calls;
  expect(calls[0][2]?.signal?.aborted).toBe(true);
  expect(Object.fromEntries(new URL(calls[1][0], location.origin).searchParams)).toMatchObject({
    page: '1',
    q: 'found',
    scope: 'project:demo',
    start: usage.start,
    end_exclusive: usage.end_exclusive,
    kind: 'sub',
  });
  await act(async () => finish({ matched: 192, page: 2, items: [top] }));
  expect(result.current.rows[0].session).toBe('found');
});

it('makes an offline subset explicit and never posts or searches it over the network', () => {
  vi.mocked(getOfflineSince).mockReturnValue(Date.now());
  const usage = { ...makeUsage(), sessions_total: 200 };
  const { result } = renderHook(() => useSessionPage(usage));
  act(() => result.current.update({ q: 'does-not-exist' }));
  expect(result.current.offline).toBe(true);
  expect(result.current.matched).toBe(0);
  expect(result.current.totalRows).toBe(200);
  expect(api).not.toHaveBeenCalled();
});
