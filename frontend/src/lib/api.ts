/**
 * Typed API client with CSRF auto-recovery, AbortController timeouts, and
 * privacy-preserving offline Cache Storage (statistics GET paths only).
 */

export const OFFLINE_CACHE = 'llm-usage-data-v1';
export const OFFLINE_KEEP = 40;
// Exact paths only: configuration, authentication, and notification endpoints
// NEVER enter Cache Storage, including query-string variants and future APIs.
export const OFFLINE_PATHS = new Set([
  '/api/usage',
  '/api/overview',
  '/api/limits',
  '/api/reports',
  '/api/session',
  '/api/project',
]);

let csrfToken = '';
const savedAt = new WeakMap<object, number>();
let offlineCacheReady: Promise<Cache> | null = null;
let offlineCacheEpoch = 0;
const writes = new Map<string, Promise<void>>();

/** The oldest cached response still rendered by this view, in milliseconds. */
export function getOfflineSince(...responses: (object | null | undefined)[]): number {
  let oldest = 0;
  for (const response of responses) {
    const saved = response && savedAt.get(response);
    if (saved && (!oldest || saved < oldest)) oldest = saved;
  }
  return oldest;
}

export function cacheablePath(path: string, origin = typeof location !== 'undefined' ? location.origin : 'https://localhost'): boolean {
  try {
    const url = new URL(path, origin);
    return url.origin === origin && OFFLINE_PATHS.has(url.pathname);
  } catch {
    return false;
  }
}

async function statisticsCache(): Promise<Cache> {
  if (!offlineCacheReady) {
    offlineCacheReady = (async () => {
      const cache = await caches.open(OFFLINE_CACHE);
      for (const key of await cache.keys()) {
        if (!cacheablePath(key.url)) await cache.delete(key);
      }
      return cache;
    })().catch((error) => {
      offlineCacheReady = null;
      throw error;
    });
  }
  return offlineCacheReady;
}

// Disk access must not delay live statistics. Serialize writes to the same URL
// so a slow first copy cannot replace a more recent response.
function queueCopy(path: string, data: unknown, epoch: number) {
  if (typeof caches === 'undefined' || epoch !== offlineCacheEpoch) return;
  const saved = Date.now();
  const previous = writes.get(path) ?? Promise.resolve();
  const current = previous.then(() => keepCopy(path, data, saved, epoch));
  writes.set(path, current);
  void current.finally(() => {
    if (writes.get(path) === current) writes.delete(path);
  });
}

async function keepCopy(path: string, data: unknown, saved: number, epoch: number): Promise<void> {
  if (epoch !== offlineCacheEpoch) return;
  try {
    const cache = await statisticsCache();
    if (!cacheablePath(path) || epoch !== offlineCacheEpoch) return;
    await cache.put(
      path,
      new Response(JSON.stringify({ saved, data }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
    if (epoch !== offlineCacheEpoch) return;
    const keys = await cache.keys();
    for (const key of keys.slice(0, Math.max(0, keys.length - OFFLINE_KEEP))) {
      await cache.delete(key);
    }
  } catch {
    // Ignore storage quota or private-mode cache errors.
  }
}

async function lastCopy<T>(path: string): Promise<{ saved: number; data: T } | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await statisticsCache();
    if (!cacheablePath(path)) return null;
    const hit = await cache.match(path);
    return hit ? ((await hit.json()) as { saved: number; data: T }) : null;
  } catch {
    return null;
  }
}

export async function clearStatisticsCache(): Promise<void> {
  offlineCacheEpoch++;
  writes.clear();
  if (offlineCacheReady) await offlineCacheReady.catch(() => {});
  if (typeof caches !== 'undefined') {
    await caches.delete(OFFLINE_CACHE);
  }
  offlineCacheReady = null;
}

// Purge any legacy non-statistics entries on startup.
if (typeof caches !== 'undefined') {
  void statisticsCache().catch(() => {});
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  signal?: AbortSignal | undefined;
  timeout?: number | undefined;
  deadline?: number | undefined;
}

export interface ApiError extends Error {
  status?: number;
}

export async function api<T>(
  path: string,
  body?: unknown,
  options: ApiOptions = {},
  retried = false
): Promise<T> {
  const deadline = options.deadline ?? Date.now() + (options.timeout ?? 30000);
  const external = options.signal;
  const epoch = offlineCacheEpoch;
  if (external?.aborted) throw external.reason;

  const isWrite = body !== undefined || (options.method && options.method !== 'GET');
  if (isWrite && !csrfToken) {
    const boot = await api<{ csrf: string; refresh_seconds?: number }>('/api/bootstrap', undefined, {
      signal: external,
      deadline,
    });
    if (external?.aborted) throw external.reason;
    csrfToken = boot.csrf;
  }

  const controller = new AbortController();
  const headers: Record<string, string> = { Accept: 'application/json' };
  const fetchInit: RequestInit = { headers, signal: controller.signal, method: options.method || (isWrite ? 'POST' : 'GET') };
  if (isWrite) {
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = csrfToken;
    fetchInit.body = JSON.stringify(body ?? {});
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  const forwardAbort = () => controller.abort(external?.reason);
  external?.addEventListener('abort', forwardAbort, { once: true });

  let response: Response;
  let data: unknown;
  try {
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', abortListener, { once: true });
      const triggerTimeout = () => controller.abort(new DOMException('응답 시간 초과', 'TimeoutError'));
      if (deadline <= Date.now()) triggerTimeout();
      else timer = setTimeout(triggerTimeout, deadline - Date.now());
    });
    [response, data] = await Promise.race([
      (async (): Promise<[Response, unknown]> => {
        const res = await fetch(path, fetchInit);
        const parsed = await res.json().catch(() => {
          if (controller.signal.aborted) throw controller.signal.reason;
          return null;
        });
        return [res, parsed];
      })(),
      aborted,
    ]);
  } catch (error) {
    if (external?.aborted) throw external.reason;
    const copy = !isWrite && cacheablePath(path) ? await lastCopy<T>(path) : null;
    if (external?.aborted) throw external.reason;
    if (!copy) {
      const errObj = error as { name?: string };
      const msg =
        errObj?.name === 'TimeoutError'
          ? '서버 응답 시간이 초과되었습니다. 다시 불러오세요.'
          : '서버에 연결할 수 없습니다. 네트워크·Tailscale 연결을 확인하세요.';
      throw new Error(
        msg + (isWrite ? ' 서버 처리 결과는 확인하지 못했습니다. 저장·수집 상태를 확인한 뒤 다시 시도하세요.' : ''),
        { cause: error }
      );
    }
    if (copy.data && typeof copy.data === 'object') savedAt.set(copy.data, copy.saved);
    return copy.data;
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener('abort', forwardAbort);
    if (abortListener) controller.signal.removeEventListener('abort', abortListener);
  }

  if (response.ok && !isWrite && cacheablePath(path)) {
    if (external?.aborted) throw external.reason;
    queueCopy(path, data, epoch);
  }
  if (response.status === 403 && isWrite && !retried) {
    csrfToken = '';
    const boot = await api<{ csrf: string }>('/api/bootstrap', undefined, { signal: external, deadline });
    if (external?.aborted) throw external.reason;
    csrfToken = boot.csrf;
    return api<T>(path, body, { ...options, deadline }, true);
  }
  if (!response.ok) {
    const errPayload = data as { error?: string } | null;
    const err: ApiError = new Error(errPayload?.error || `서버 응답 오류 (HTTP ${response.status})`);
    err.status = response.status;
    throw err;
  }
  return data as T;
}

export function readMetaRefreshSeconds(): number {
  if (typeof document === 'undefined') return 300;
  const meta = document.querySelector('meta[name="llm-refresh"]');
  const val = Number(meta?.getAttribute('content') || 300);
  return Number.isFinite(val) && val >= 30 && val <= 3600 ? val : 300;
}
