import { describe, expect, it } from 'vitest';
import { cacheablePath, OFFLINE_PATHS } from '../lib/api';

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
