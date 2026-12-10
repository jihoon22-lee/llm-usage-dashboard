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
    const headers = calls[1].init.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBe('token-1');
    expect(calls[1].init.method).toBe('POST');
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
    const retried = calls[calls.length - 1].init.headers as Record<string, string>;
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
});
