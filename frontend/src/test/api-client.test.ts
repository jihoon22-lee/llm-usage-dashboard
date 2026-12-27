import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { path: string; init: RequestInit };

// The client keeps its CSRF token in module state: each test starts from a fresh module.
async function freshClient() {
  vi.resetModules();
  return import('../lib/api');
}

function json(status: number, body: unknown) {
  return Promise.resolve(Response.json(body, { status }));
}

describe('API client', () => {
  let calls: Call[];

  beforeEach(() => {
    calls = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('bootstraps a CSRF token before the first write and sends it', async () => {
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
      calls.push({ path, init });
      return path === '/api/bootstrap' ? json(200, { csrf: 'token-1' }) : json(200, { saved: true });
    });
    const { api } = await freshClient();
    await expect(api('/api/config/thresholds', { low_percent: 10 })).resolves.toEqual({ saved: true });
    expect(calls.map((c) => c.path)).toEqual(['/api/bootstrap', '/api/config/thresholds']);
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBe('token-1');
    expect(calls[1]!.init.method).toBe('POST');
  });

  it('renews an expired CSRF token once and then reports a second refusal', async () => {
    let token = 0;
    let writes = 0;
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
      calls.push({ path, init });
      if (path === '/api/bootstrap') return json(200, { csrf: `token-${++token}` });
      writes++;
      return writes === 1 ? json(403, { error: 'expired' }) : json(200, { saved: true });
    });
    const { api } = await freshClient();
    await expect(api('/api/refresh', {})).resolves.toEqual({ saved: true });
    const retried = calls[calls.length - 1]!.init.headers as Record<string, string>;
    expect(retried['X-CSRF-Token']).toBe('token-2');

    vi.stubGlobal('fetch', (path: string) => (path === '/api/bootstrap' ? json(200, { csrf: 'token-3' }) : json(403, { error: '거부' })));
    await expect(api('/api/refresh', {})).rejects.toMatchObject({ message: '거부', status: 403 });
  });

  it('gives up on a request that outlives its timeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const { api } = await freshClient();
    const request = api('/api/limits', undefined, { timeout: 1000 });
    const outcome = expect(request).rejects.toThrow('서버 응답 시간이 초과되었습니다');
    await vi.advanceTimersByTimeAsync(1001);
    await outcome;
  });

  it('says that the outcome of a failed write is unknown', async () => {
    vi.stubGlobal('fetch', (path: string) =>
      path === '/api/bootstrap' ? json(200, { csrf: 't' }) : Promise.reject(new TypeError('Failed to fetch')),
    );
    const { api } = await freshClient();
    await expect(api('/api/config/notify', { events: {} })).rejects.toThrow('서버 처리 결과는 확인하지 못했습니다');
  });

  it('passes a server error message through with its status', async () => {
    vi.stubGlobal('fetch', () => json(400, { error: '기간 또는 집계 단위를 확인하세요.' }));
    const { api } = await freshClient();
    await expect(api('/api/usage?period=bad')).rejects.toMatchObject({
      message: '기간 또는 집계 단위를 확인하세요.',
      status: 400,
    });
  });

  it('uses the oldest saved timestamp and purges legacy paths when opening offline statistics', async () => {
    const keys = ['/api/config', '/api/usage', '/api/collection'].map(path => new Request(new URL(path, location.origin)));
    const cache = {
      keys: async () => keys,
      delete: vi.fn().mockResolvedValue(true),
      match: async (path: string) => {
        if (path === '/api/usage') return undefined;
        return Response.json({ saved: path === '/api/limits' ? 100 : 200, data: { path } });
      },
    };
    vi.stubGlobal('caches', { open: async () => cache, delete: async () => true });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    const { api, clearStatisticsCache, getOfflineSince } = await freshClient();
    const overview = await api<object>('/api/overview');
    const limits = await api<object>('/api/limits');
    expect(getOfflineSince(overview, null, limits)).toBe(100);
    expect(cache.delete.mock.calls.map(([key]) => key.url)).toEqual([keys[0]!.url, keys[2]!.url]);
    await expect(api('/api/usage')).rejects.toThrow('네트워크');
    await expect(api('/api/collection')).rejects.toThrow('네트워크');
    await clearStatisticsCache();
  });

  it('renders fresh results without waiting for disk and writes each path in response order', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const copies: number[] = [];
    const put = vi.fn(async (_path: string, response: Response) => {
      const { data } = await response.json();
      if (data.tokens === 1) await gate;
      copies.push(data.tokens);
    });
    const cache = { keys: async () => [], put };
    let tokens = 0;
    vi.stubGlobal('caches', { open: async () => cache, delete: async () => true });
    vi.stubGlobal('fetch', () => json(200, { tokens: ++tokens }));
    const { api } = await freshClient();
    try {
      await expect(api('/api/overview')).resolves.toEqual({ tokens: 1 });
      await expect(api('/api/overview')).resolves.toEqual({ tokens: 2 });
      await expect(api('/api/limits?summary=1')).resolves.toEqual({ tokens: 3 });
      await vi.waitFor(() => expect(copies).toEqual([3]));
      expect(put).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(copies).toEqual([3, 1, 2]));
  });

  it('does not save a request that was still fetching when statistics were cleared', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cache = { keys: async () => [], put: vi.fn() };
    vi.stubGlobal('caches', { open: async () => cache, delete: async () => true });
    vi.stubGlobal('fetch', async () => { await gate; return json(200, { tokens: 12 }); });
    const { api, clearStatisticsCache } = await freshClient();
    const request = api('/api/overview');
    await clearStatisticsCache();
    release();
    await expect(request).resolves.toEqual({ tokens: 12 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('clearing storage during a network response prevents repopulation from a pending cache open', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cache = { keys: async () => [], put: vi.fn() };
    const stores = { open: async () => { await gate; return cache; }, delete: vi.fn().mockResolvedValue(true) };
    vi.stubGlobal('caches', stores);
    vi.stubGlobal('fetch', () => json(200, { tokens: 12 }));
    const { api, clearStatisticsCache } = await freshClient();
    const request = api('/api/limits');
    await new Promise(resolve => setTimeout(resolve, 0));
    const clear = clearStatisticsCache();
    release();
    await clear;
    await expect(request).resolves.toEqual({ tokens: 12 });
    expect(cache.put).not.toHaveBeenCalled();
    expect(stores.delete).toHaveBeenCalledOnce();
  });

  it('does not replace a cancelled offline read with cache data and handles blocked storage', async () => {
    const cancel = new AbortController();
    const cache = { keys: async () => [], match: async () => {
      cancel.abort();
      return Response.json({ saved: 123, data: { old: true } });
    } };
    const open = vi.fn().mockRejectedValueOnce(new Error('disabled')).mockResolvedValue(cache);
    vi.stubGlobal('caches', { open, delete: async () => true });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    const { api, clearStatisticsCache } = await freshClient();
    await expect(api('/api/overview', undefined, { signal: cancel.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(open).toHaveBeenCalledTimes(2);
    await clearStatisticsCache();
  });

  it('handles a method-only write and never dispatches a cancelled request', async () => {
    const fetch = vi.fn((path: string) => json(200, path === '/api/bootstrap' ? { csrf: 'fixture' } : {}));
    vi.stubGlobal('fetch', fetch);
    const { api } = await freshClient();
    const cancel = new AbortController();
    cancel.abort();
    await expect(api('/api/config', undefined, { signal: cancel.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
    await api('/api/refresh', undefined, { method: 'POST' });
    expect(fetch).toHaveBeenCalledWith('/api/refresh', expect.objectContaining({ body: '{}', method: 'POST' }));
    await expect(api('/api/collection', undefined, { deadline: Date.now() - 1 })).rejects.toThrow('시간이 초과');
  });

  it.each(['29', '3601', 'invalid', '30', '3600'])('bounds the refresh interval in metadata (%s)', async value => {
    const meta = document.createElement('meta');
    meta.name = 'llm-refresh';
    meta.content = value;
    document.head.appendChild(meta);
    try {
      const { readMetaRefreshSeconds } = await freshClient();
      expect(readMetaRefreshSeconds()).toBe(['30', '3600'].includes(value) ? Number(value) : 300);
    } finally {
      meta.remove();
    }
  });
});
