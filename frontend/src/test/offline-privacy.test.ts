import { describe, expect, it, vi } from 'vitest';
import { api, cacheablePath, clearStatisticsCache, getOfflineSince, OFFLINE_PATHS } from '../lib/api';

describe('offline cache privacy invariants', () => {
  it('only allows exact read-only statistics paths into Cache Storage', () => {
    for (const p of OFFLINE_PATHS) {
      expect(cacheablePath(`${p}?period=7d`, 'https://dashboard.test')).toBe(true);
    }
    // Config, auth, notifications, diagnostics, export, and cross-origin MUST NEVER be cached
    const forbidden = [
      '/api/bootstrap',
      '/api/config',
      '/api/config/export',
      '/api/config/notify',
      '/api/notify/log',
      '/api/diagnostics/system',
      '/api/refresh',
      'https://evil.example/api/usage',
    ];
    for (const bad of forbidden) {
      expect(cacheablePath(bad, 'https://dashboard.test')).toBe(false);
    }
  });
});

describe('offline indicators for rendered responses', () => {
  it.each([true, false])('preserves mixed overview and limits responses (cache first: %s)', async (cacheFirst) => {
    const cache = {
      keys: async () => [],
      match: async () => Response.json({ saved: 12345, data: { old: true } }),
      put: async () => {},
    };
    vi.stubGlobal('caches', { open: async () => cache, delete: async () => true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', async (path: string) => {
      const fromCopy = path === '/api/overview';
      if (fromCopy !== cacheFirst) await gate;
      if (fromCopy) throw new Error('offline');
      return Response.json({ live: true });
    });
    try {
      const overview = api<object>('/api/overview');
      const limits = api<object>('/api/limits');
      await (cacheFirst ? overview : limits);
      release();
      const [ov, quota] = await Promise.all([overview, limits]);
      expect(getOfflineSince(ov, quota)).toBe(12345);
      expect(getOfflineSince(quota)).toBe(0);
    } finally {
      release();
      await clearStatisticsCache();
      vi.unstubAllGlobals();
    }
  });
});
