'use strict';
// Notifications and an offline copy of the page. Answers only page loads (network
// first, last copy when offline) and content-hashed / versioned assets.
// Data requests are never intercepted here: the React API client stores only
// allowlisted read-only statistics GET responses in its own Cache Storage.
const CACHE = 'llm-usage-v2';
const MAX_CACHED_ASSETS = 32;
const VERSIONED = /^[0-9a-f]{12}$/;
const HASHED_ASSET = /-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?)$/;

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) =>
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('llm-usage-v') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
);

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const response = await fetch(request);
          if (response.ok && url.pathname === '/') await cache.put('/', response.clone());
          return response;
        } catch (error) {
          const copy = await cache.match('/');
          if (copy) return copy;
          throw error;
        }
      })()
    );
  } else if (
    url.pathname.startsWith('/assets/') &&
    (HASHED_ASSET.test(url.pathname) || VERSIONED.test(url.searchParams.get('v') || ''))
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        const response = await fetch(request);
        if (response.ok) {
          await cache.put(request, response.clone());
          const keys = (await cache.keys()).filter((k) => new URL(k.url).pathname.startsWith('/assets/'));
          for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_CACHED_ASSETS))) {
            await cache.delete(stale);
          }
        }
        return response;
      })()
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const url = new URL('/', self.location.origin).href;
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const dashboard = windows.find(
        (client) => new URL(client.url).origin === self.location.origin && new URL(client.url).pathname === '/'
      );
      if (dashboard) await dashboard.focus();
      else await self.clients.openWindow(url);
    })()
  );
});
